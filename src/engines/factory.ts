import { computeRmsInt16, concatInt16, encodeWavFromInt16 } from '../audio/pcm';
import { pipelineBaseUrl, pipelineKey, trimBaseUrl } from '../shared/endpoints';
import type { AppSettings } from '../shared/types';
import { errorMessage } from '../shared/util';
import { GeminiLiveEngine } from './gemini-live';
import { lowLatencyChatOptions, OpenAIPipelineEngine } from './openai-pipeline';
import { OpenAIRealtimeEngine } from './openai-realtime';
import { OpenRouterAudioEngine, requestOpenRouter } from './openrouter-audio';
import type { TranslationEngine, TranslationEngineCallbacks } from './types';

export function createTranslationEngine(
  settings: AppSettings,
  callbacks: TranslationEngineCallbacks
): TranslationEngine {
  const { translation } = settings;
  switch (settings.engine) {
    case 'gemini-live':
      return new GeminiLiveEngine(settings.geminiLive, translation, callbacks);
    case 'openai-realtime':
      return new OpenAIRealtimeEngine(settings.openaiRealtime, translation, callbacks);
    case 'openrouter-audio':
      return new OpenRouterAudioEngine(settings.openrouterAudio, translation, callbacks);
    case 'openai-pipeline':
      return new OpenAIPipelineEngine(settings.openaiPipeline, translation, callbacks);
  }
}

interface ProbeResult {
  ok: boolean;
  detail: string;
  preview?: Blob;
}

/**
 * Lightweight connectivity check executed from the Options page.
 */
export async function testEngineConnection(
  settings: AppSettings
): Promise<ProbeResult & { latencyMs: number }> {
  const missingKey = {
    'gemini-live': !settings.geminiLive.apiKey.trim() && '请先填写 Gemini API Key',
    'openai-realtime': !settings.openaiRealtime.apiKey.trim() && '请先填写 OpenAI Realtime API Key',
    'openrouter-audio': !settings.openrouterAudio.apiKey.trim() && '请先填写 OpenRouter API Key（sk-or-v1-...）',
    'openai-pipeline': !pipelineKey(settings.openaiPipeline, 'llm') && '请先填写 API Key',
  }[settings.engine];
  if (missingKey) return { ok: false, detail: missingKey, latencyMs: 0 };

  const startedAt = performance.now();
  const probe = settings.engine === 'openrouter-audio' ? probeOpenRouter
    : settings.engine === 'openai-pipeline' ? probePipeline : probeLive;
  const result = await probe(settings);
  return { ...result, latencyMs: Math.round(performance.now() - startedAt) };
}

// Runs the handshake of the real engine, so a passing test means dubbing can connect.
async function probeLive(settings: AppSettings): Promise<ProbeResult> {
  const noop = () => {};
  const engine = createTranslationEngine(settings, {
    onPhaseChange: noop, onPcmAudioOut: noop, onEncodedAudioOut: noop, onBrowserTtsOut: noop,
    onTranscriptUpdate: noop, onLatency: noop, onSegmentCompleted: noop,
  });
  try {
    await engine.start();
    const { geminiLive, openaiRealtime: rt } = settings;
    const detail = settings.engine === 'gemini-live'
      ? `Gemini Live 握手成功（模型：${geminiLive.model}）`
      : `OpenAI Realtime (${rt.protocol.toUpperCase()}) 握手成功（模型：${rt.model}）`;
    return { ok: true, detail };
  } catch (err) {
    return { ok: false, detail: errorMessage(err) };
  } finally {
    await engine.stop();
  }
}

async function probeOpenRouter(settings: AppSettings): Promise<ProbeResult> {
  const cfg = settings.openrouterAudio;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  const { signal } = controller;
  try {
    const sample = await fetch(chrome.runtime.getURL('probe.wav'), { signal });
    if (!sample.ok) throw new Error('无法读取内置测试样音，请重新加载扩展');
    const frames: Int16Array[] = [];
    const { text, encodedAudio, audioType } = await requestOpenRouter(
      cfg,
      { ...settings.translation, sourceLanguage: 'en', targetLanguage: 'zh-CN', glossary: '' },
      await sample.arrayBuffer(), [], (run) => run(signal),
      async (pcm) => { frames.push(pcm); }
    );
    signal.throwIfAborted();
    let preview: Blob | undefined;
    let detail: string;
    if (cfg.outputMode === 'native-audio') {
      const samples = concatInt16(frames);
      if (samples.length < 2400 || computeRmsInt16(samples) < 0.0001) {
        throw new Error('返回的测试音频过短或音量过低，请检查模型和输出模式');
      }
      preview = new Blob([encodeWavFromInt16(samples, 24000)], { type: 'audio/wav' });
      detail = `收到并解码了 ${(samples.length / 24000).toFixed(2)} 秒测试配音，可点击下方播放键试听`;
    } else if (!text) {
      throw new Error('未返回测试译文，请检查模型是否支持音频输入');
    } else if (encodedAudio) {
      const decoder = new OfflineAudioContext(1, 1, 24000);
      const decoded = await decoder.decodeAudioData(encodedAudio.slice(0));
      if (!decoded.getChannelData(0).some((s) => s !== 0)) throw new Error('TTS 返回静音');
      preview = new Blob([encodedAudio], { type: audioType });
      detail = '音频翻译和 TTS 解码成功';
    } else {
      detail = '音频翻译成功，浏览器朗读请在视频中验证';
    }
    signal.throwIfAborted();
    return { ok: true, detail: `OpenRouter · ${detail}${text ? ' · ' + text : ''}`, preview };
  } catch (err) {
    const reason = signal.aborted ? '测试超时（15 秒）' : errorMessage(err);
    return { ok: false, detail: `OpenRouter 测试失败：${reason}` };
  } finally {
    clearTimeout(timer);
  }
}

// Verifies only that the LLM chat/completions endpoint responds.
async function probePipeline({ openaiPipeline: p }: AppSettings): Promise<ProbeResult> {
  const model = p.llmModel.trim();
  try {
    const res = await fetch(`${trimBaseUrl(pipelineBaseUrl(p, 'llm'))}/chat/completions`, {
      signal: AbortSignal.timeout(15000),
      method: 'POST',
      headers: {
        Authorization: `Bearer ${pipelineKey(p, 'llm')}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model,
        ...lowLatencyChatOptions(model),
        messages: [
          { role: 'user', content: 'Translate "Hello world" to Chinese. Output only the translation.' },
        ],
      }),
    });
    if (!res.ok) {
      const text = (await res.text()).slice(0, 200);
      return { ok: false, detail: `LLM 接口返回 HTTP ${res.status}: ${text}` };
    }
    const json = (await res.json()) as { choices?: Array<{ message?: { content?: string } }> };
    const reply = json.choices?.[0]?.message?.content?.trim();
    if (!reply) return { ok: false, detail: '翻译模型未返回译文' };
    return { ok: true, detail: `仅验证翻译模型，未测试 ASR 和 TTS（${p.llmModel} → "${reply}"）` };
  } catch (err) {
    return { ok: false, detail: `请求异常：${errorMessage(err)}` };
  }
}
