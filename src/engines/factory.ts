import { pipelineKey } from '../shared/endpoints';
import type { AppSettings } from '../shared/types';
import {
  buildGeminiLiveWebSocketUrl,
  buildGeminiSetupPayload,
  GeminiLiveEngine,
} from './gemini-live';
import { lowLatencyChatOptions, OpenAIPipelineEngine } from './openai-pipeline';
import {
  buildOpenAIRealtimeSessionUpdate,
  buildOpenAIRealtimeWsUrl,
  normalizeOpenAIHttpBase,
  OpenAIRealtimeEngine,
} from './openai-realtime';
import { computeRmsInt16, concatInt16, encodeWavFromInt16 } from '../audio/pcm';
import { OpenRouterAudioEngine, requestOpenRouter } from './openrouter-audio';
import type { TranslationEngine, TranslationEngineCallbacks } from './types';

export function createTranslationEngine(
  settings: AppSettings,
  callbacks: TranslationEngineCallbacks
): TranslationEngine {
  switch (settings.engine) {
    case 'gemini-live':
      return new GeminiLiveEngine(
        settings.geminiLive,
        settings.translation,
        callbacks
      );
    case 'openai-realtime':
      return new OpenAIRealtimeEngine(
        settings.openaiRealtime,
        settings.translation,
        callbacks
      );
    case 'openrouter-audio':
      return new OpenRouterAudioEngine(
        settings.openrouterAudio,
        settings.translation,
        callbacks
      );
    case 'openai-pipeline':
      return new OpenAIPipelineEngine(
        settings.openaiPipeline,
        settings.translation,
        callbacks
      );
  }
}

export interface ConnectionTestResult {
  ok: boolean;
  detail: string;
  latencyMs: number;
  preview?: Blob;
}

/**
 * Lightweight connectivity check executed from the Options page.
 */
export async function testEngineConnection(
  settings: AppSettings
): Promise<ConnectionTestResult> {
  const startedAt = performance.now();

  if (settings.engine === 'gemini-live') {
    const { apiKey, baseUrl, model } = settings.geminiLive;
    if (!apiKey.trim()) {
      return { ok: false, detail: '请先填写 Gemini API Key', latencyMs: 0 };
    }
    const wsUrl = buildGeminiLiveWebSocketUrl(baseUrl, apiKey);
    return new Promise((resolve) => {
      const ws = new WebSocket(wsUrl);
      let done = false;
      const timer = window.setTimeout(() => {
        if (!done) {
          done = true;
          ws.close();
          resolve({
            ok: false,
            detail: '连接超时（10s），请检查代理或 Base URL',
            latencyMs: Math.round(performance.now() - startedAt),
          });
        }
      }, 10000);

      ws.onopen = () => {
        ws.send(
          JSON.stringify(
            buildGeminiSetupPayload(settings.geminiLive, settings.translation)
          )
        );
      };

      ws.onmessage = async (ev) => {
        if (done) return;
        const raw =
          typeof ev.data === 'string'
            ? ev.data
            : ev.data instanceof Blob
              ? await ev.data.text()
              : new TextDecoder().decode(ev.data as ArrayBuffer);
        try {
          const parsed = JSON.parse(raw) as { setupComplete?: unknown };
          if (parsed.setupComplete) {
            done = true;
            clearTimeout(timer);
            ws.close(1000, 'Test completed');
            resolve({
              ok: true,
              detail: `Gemini Live 握手成功（模型：${model}）`,
              latencyMs: Math.round(performance.now() - startedAt),
            });
          }
        } catch {
          // ignore
        }
      };

      ws.onerror = () => {
        if (!done) {
          done = true;
          clearTimeout(timer);
          resolve({
            ok: false,
            detail: 'WebSocket 连接出错，请检查网络、代理或 API Key',
            latencyMs: Math.round(performance.now() - startedAt),
          });
        }
      };

      ws.onclose = (ev) => {
        if (!done) {
          done = true;
          clearTimeout(timer);
          resolve({
            ok: false,
            detail: `连接被关闭（${ev.code}${ev.reason ? `: ${ev.reason}` : ''}）`,
            latencyMs: Math.round(performance.now() - startedAt),
          });
        }
      };
    });
  }

  if (settings.engine === 'openai-realtime') {
    const cfg = settings.openaiRealtime;
    if (!cfg.apiKey.trim()) {
      return { ok: false, detail: '请先填写 OpenAI Realtime API Key', latencyMs: 0 };
    }
    const wsUrl = buildOpenAIRealtimeWsUrl(cfg.baseUrl, cfg.model);
    let token = cfg.apiKey.trim();

    if (cfg.authMode === 'ephemeral') {
      const httpBase = normalizeOpenAIHttpBase(cfg.baseUrl);
      try {
        const epPath =
          cfg.protocol === 'beta' ? '/realtime/sessions' : '/realtime/client_secrets';
        const res = await fetch(`${httpBase}${epPath}`, {
          signal: AbortSignal.timeout(10000),
          method: 'POST',
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json',
            ...(cfg.protocol === 'beta' ? { 'OpenAI-Beta': 'realtime=v1' } : {}),
          },
          body: JSON.stringify(
            cfg.protocol === 'beta'
              ? { model: cfg.model.trim(), voice: cfg.voice }
              : { session: { type: 'realtime', model: cfg.model.trim() } }
          ),
        });
        if (res.ok) {
          const j = (await res.json()) as {
            value?: string;
            client_secret?: { value?: string };
          };
          token = j.value ?? j.client_secret?.value ?? token;
        }
      } catch {
        // Fallback to direct key check
      }
    }

    const protocols =
      cfg.protocol === 'beta'
        ? ['realtime', `openai-insecure-api-key.${token}`, 'openai-beta.realtime-v1']
        : ['realtime', `openai-insecure-api-key.${token}`];

    return new Promise((resolve) => {
      const ws = new WebSocket(wsUrl, protocols);
      let done = false;
      const timer = window.setTimeout(() => {
        if (!done) {
          done = true;
          ws.close();
          resolve({
            ok: false,
            detail: '连接超时（10s），请检查网络或代理',
            latencyMs: Math.round(performance.now() - startedAt),
          });
        }
      }, 10000);

      ws.onopen = () => {
        ws.send(
          JSON.stringify(
            buildOpenAIRealtimeSessionUpdate(cfg, settings.translation)
          )
        );
      };

      ws.onmessage = (ev) => {
        if (done) return;
        try {
          const parsed = JSON.parse(String(ev.data)) as {
            type?: string;
            error?: { message?: string };
          };
          if (parsed.type === 'session.updated') {
            done = true;
            clearTimeout(timer);
            ws.close(1000, 'Test OK');
            resolve({
              ok: true,
              detail: `OpenAI Realtime (${cfg.protocol.toUpperCase()}) 握手成功（模型：${cfg.model}）`,
              latencyMs: Math.round(performance.now() - startedAt),
            });
          } else if (parsed.type === 'error') {
            done = true;
            clearTimeout(timer);
            ws.close();
            resolve({
              ok: false,
              detail: parsed.error?.message || 'OpenAI Realtime 返回错误',
              latencyMs: Math.round(performance.now() - startedAt),
            });
          }
        } catch {
          // ignore
        }
      };

      ws.onerror = () => {
        if (!done) {
          done = true;
          clearTimeout(timer);
          resolve({
            ok: false,
            detail: 'OpenAI Realtime WebSocket 连接失败',
            latencyMs: Math.round(performance.now() - startedAt),
          });
        }
      };

      ws.onclose = (ev) => {
        if (!done) {
          done = true;
          clearTimeout(timer);
          resolve({
            ok: false,
            detail: `连接关闭（${ev.code}${ev.reason ? `: ${ev.reason}` : ''}）`,
            latencyMs: Math.round(performance.now() - startedAt),
          });
        }
      };
    });
  }

  if (settings.engine === 'openrouter-audio') {
    const cfg = settings.openrouterAudio;
    if (!cfg.apiKey.trim()) {
      return { ok: false, detail: '请先填写 OpenRouter API Key（sk-or-v1-...）', latencyMs: 0 };
    }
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
        await sample.arrayBuffer(), [], signal,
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
      return {
        ok: true, detail: `OpenRouter · ${detail}${text ? ' · ' + text : ''}`, preview,
        latencyMs: Math.round(performance.now() - startedAt),
      };
    } catch (err) {
      const reason = signal.aborted ? '测试超时（15 秒）' : err instanceof Error ? err.message : String(err);
      return {
        ok: false, detail: `OpenRouter 测试失败：${reason}`,
        latencyMs: Math.round(performance.now() - startedAt),
      };
    } finally {
      clearTimeout(timer);
    }
  }

  // OpenAI-compatible pipeline test: verify LLM chat/completions endpoint responds
  const p = settings.openaiPipeline;
  const llmBase = (p.llmBaseUrl || p.baseUrl).trim().replace(/\/+$/, '');
  const llmKey = pipelineKey(p, 'llm');
  if (!llmKey) {
    return { ok: false, detail: '请先填写 API Key', latencyMs: 0 };
  }

  try {
    const res = await fetch(`${llmBase}/chat/completions`, {
      signal: AbortSignal.timeout(15000),
      method: 'POST',
      headers: {
        Authorization: `Bearer ${llmKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: p.llmModel.trim(),
        ...lowLatencyChatOptions(p.llmModel.trim()),
        messages: [
          { role: 'user', content: 'Translate "Hello world" to Chinese. Output only the translation.' },
        ],
      }),
    });
    const latencyMs = Math.round(performance.now() - startedAt);
    if (!res.ok) {
      const text = (await res.text()).slice(0, 200);
      return {
        ok: false,
        detail: `LLM 接口返回 HTTP ${res.status}: ${text}`,
        latencyMs,
      };
    }
    const json = (await res.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
    };
    const reply = json.choices?.[0]?.message?.content?.trim();
    if (!reply) return { ok: false, detail: '翻译模型未返回译文', latencyMs };
    return {
      ok: true,
      detail: `仅验证翻译模型，未测试 ASR 和 TTS（${p.llmModel} → "${reply}"）`,
      latencyMs,
    };
  } catch (err) {
    return {
      ok: false,
      detail: `请求异常：${err instanceof Error ? err.message : String(err)}`,
      latencyMs: Math.round(performance.now() - startedAt),
    };
  }
}
