import {
  base64ToBytes,
  bytesToBase64,
  encodeWavFromInt16,
  normalizePcm16ForSpeech,
} from '../audio/pcm';
import { SegmentedEngine, type SegmentTask } from './segmented';
import {
  buildSimultaneousInterpreterPrompt,
  getTargetLanguageName,
} from '../shared/prompts';
import type { OpenRouterAudioConfig, TranslationConfig } from '../shared/types';
import type { TranslationEngineCallbacks } from './types';

const MAX_RECENT_TRANSLATIONS = 4;
const OPENROUTER_PCM_OUTPUT_RATE = 24000;

export interface OpenRouterStreamChunk {
  choices?: Array<{
    error?: { message?: string };
    finish_reason?: string;
    delta?: {
      content?: string | null;
      audio?: {
        data?: string;
        transcript?: string;
      };
    };
  }>;
  error?: { message?: string };
}

export function buildOpenRouterAudioRequestBody(
  config: OpenRouterAudioConfig,
  translation: TranslationConfig,
  base64Wav: string,
  recentTranslations: string[]
): Record<string, unknown> {
  const targetName = getTargetLanguageName(translation.targetLanguage);
  const systemPrompt = buildSimultaneousInterpreterPrompt(translation);

  const systemContent =
    recentTranslations.length > 0
      ? `${systemPrompt}\n\nRecent translated output (for continuity only — do NOT repeat this text):\n${recentTranslations.join('\n')}`
      : systemPrompt;

  const messages: Array<Record<string, unknown>> = [
    { role: 'system', content: systemContent },
  ];

  messages.push({
    role: 'user',
    content: [
      {
        type: 'text',
        text: `Translate the spoken speech in this audio clip directly into ${targetName}. Output only the translation; if there is only music, noise, or silence, output nothing.`,
      },
      {
        type: 'input_audio',
        input_audio: {
          data: base64Wav,
          format: 'wav',
        },
      },
    ],
  });

  if (config.outputMode === 'native-audio') {
    return {
      model: config.model.trim(),
      modalities: ['text', 'audio'],
      audio: {
        voice: config.voice || 'coral',
        format: 'pcm16',
      },
      stream: true,
      messages,
    };
  }

  return {
    model: config.model.trim(),
    temperature: 0.25,
    messages,
  };
}

/**
 * Decodes a base64 PCM16 fragment while preserving odd-byte alignment across SSE chunks.
 */
export function decodeStreamingPcm16Fragment(
  base64: string,
  carryByte: number | null
): { pcm: Int16Array; nextCarryByte: number | null } {
  const decoded = base64ToBytes(base64);
  if (decoded.length === 0) {
    return { pcm: new Int16Array(0), nextCarryByte: carryByte };
  }

  let combined: Uint8Array;
  if (carryByte !== null) {
    combined = new Uint8Array(decoded.length + 1);
    combined[0] = carryByte;
    combined.set(decoded, 1);
  } else {
    combined = decoded;
  }

  const hasTrailingOdd = combined.length % 2 === 1;
  const evenLength = hasTrailingOdd ? combined.length - 1 : combined.length;
  const nextCarryByte = hasTrailingOdd ? (combined[evenLength] ?? null) : null;

  if (evenLength === 0) {
    return { pcm: new Int16Array(0), nextCarryByte };
  }

  const aligned = new Uint8Array(evenLength);
  aligned.set(combined.subarray(0, evenLength));
  return {
    pcm: new Int16Array(aligned.buffer),
    nextCarryByte,
  };
}

interface AudioResponse {
  text: string;
  encodedAudio?: ArrayBuffer;
  audioType?: string;
}

export async function readOpenRouterStream(
  res: Response,
  signal: AbortSignal,
  onFrame: (pcm: Int16Array, transcript: string) => Promise<void>
): Promise<string> {
  if (!res.body) throw new Error('未收到音频流');
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let carry: number | null = null;
  let hasAudio = false;
  let transcript = '';
  let complete = false;
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener('abort', cancel, { once: true });
  try {
    while (!complete) {
      signal.throwIfAborted();
      const { value, done } = await reader.read();
      signal.throwIfAborted();
      buffer += decoder.decode(value, { stream: !done });
      const lines = buffer.split(/\r?\n/);
      buffer = done ? '' : lines.pop() ?? '';
      for (const line of lines) {
        const raw = line.trim();
        if (!raw || raw.startsWith(':')) continue;
        // Some gateways return a JSON error with HTTP 200 instead of SSE.
        const data = raw.startsWith('data:') ? raw.slice(5).trim()
          : raw.startsWith('{') ? raw : '';
        if (!data) continue;
        if (data === '[DONE]') {
          complete = true;
          break;
        }
        let chunk: OpenRouterStreamChunk;
        try {
          chunk = JSON.parse(data) as OpenRouterStreamChunk;
        } catch {
          throw new Error('无法解析 OpenRouter 音频流');
        }
        const choice = chunk.choices?.[0];
        const err = chunk.error ?? choice?.error;
        if (err || choice?.finish_reason === 'error') {
          throw new Error(err?.message || '上游音频流异常终止');
        }
        const delta = choice?.delta;
        if (!delta) continue;
        const piece = delta.audio?.transcript ?? delta.content ?? '';
        transcript += piece;
        if (!delta.audio?.data) continue;
        const frame = decodeStreamingPcm16Fragment(delta.audio.data, carry);
        carry = frame.nextCarryByte;
        if (!frame.pcm.length) continue;
        hasAudio ||= frame.pcm.some((sample) => sample !== 0);
        if (hasAudio) await onFrame(frame.pcm, transcript);
        signal.throwIfAborted();
      }
      if (done) break;
    }
  } finally {
    signal.removeEventListener('abort', cancel);
    cancel();
    reader.releaseLock();
  }
  if (carry !== null) throw new Error('PCM16 音频数据不完整');
  if (!hasAudio) throw new Error('未收到有效的 PCM16 配音，请检查模型输出模式或原声是否需要翻译');
  return transcript;
}

// The options probe and live engine use the same input format, HTTP and audio decoder.
export async function requestOpenRouter(
  config: OpenRouterAudioConfig,
  translation: TranslationConfig,
  wav: ArrayBuffer,
  recent: string[],
  signal: AbortSignal,
  onFrame: (pcm: Int16Array, transcript: string) => Promise<void>
): Promise<AudioResponse> {
  const base = config.baseUrl.trim().replace(/\/+$/, '');
  async function post(path: string, payload: Record<string, unknown>) {
    signal.throwIfAborted();
    const res = await fetch(base + path, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${config.apiKey.trim()}`,
        'Content-Type': 'application/json',
        'HTTP-Referer': 'https://voxbridge.extension.local',
        'X-Title': 'VoxBridge Live Dubbing',
      },
      body: JSON.stringify(payload),
      signal,
    });
    signal.throwIfAborted();
    if (!res.ok) {
      const reason = (await res.text().catch(() => res.statusText)).slice(0, 240);
      throw new Error(`HTTP ${res.status}: ${reason}`);
    }
    return res;
  }
  const body = buildOpenRouterAudioRequestBody(
    config, translation, bytesToBase64(new Uint8Array(wav)), recent
  );
  const res = await post('/chat/completions', body);
  if (config.outputMode === 'native-audio') {
    return { text: await readOpenRouterStream(res, signal, onFrame) };
  }
  const json = (await res.json()) as {
    choices?: Array<{ message?: { content?: string } }>;
    error?: { message?: string };
  };
  if (json.error) throw new Error(json.error.message || '模型请求失败');
  const text = json.choices?.[0]?.message?.content?.trim() ?? '';
  if (!text || config.outputMode !== 'text-api-tts') return { text };
  const ttsModel = config.ttsModel.trim();
  // OpenRouter rejects mp3 for Gemini TTS and rejects wav for every other model.
  const wavOutput = /^google\/gemini-.*tts/.test(ttsModel);
  const speech = await post('/audio/speech', {
    model: ttsModel,
    voice: config.voice,
    input: text,
    response_format: wavOutput ? 'wav' : 'mp3',
  });
  return {
    text,
    encodedAudio: await speech.arrayBuffer(),
    audioType: wavOutput ? 'audio/wav' : 'audio/mpeg',
  };
}

export class OpenRouterAudioEngine extends SegmentedEngine {
  private recentTranslations: string[] = [];

  constructor(
    private readonly config: OpenRouterAudioConfig,
    private readonly translation: TranslationConfig,
    callbacks: TranslationEngineCallbacks
  ) {
    super(config, callbacks, 'OpenRouter', 12000);
  }

  protected clearContext(): void {
    this.recentTranslations = [];
  }

  protected async processSegment(task: SegmentTask): Promise<void> {
    const { segment, signal } = task;
    const wav = encodeWavFromInt16(normalizePcm16ForSpeech(segment.pcm), segment.sampleRate);
    this.callbacks.onStatusDetail?.(
      `已捕获 ${(segment.durationMs / 1000).toFixed(1)}s，正在请求 ${this.config.model}…`
    );
    let sentText = 0;
    let started = false;
    const { text, encodedAudio } = await requestOpenRouter(
      this.config, this.translation, wav, this.recentTranslations, signal,
      async (pcm, transcript) => {
        const readyAt = performance.now();
        if (!started) await task.turn;
        signal.throwIfAborted();
        const delay = this.callbacks.onPcmAudioOut(pcm, OPENROUTER_PCM_OUTPUT_RATE);
        if (!started) {
          started = true;
          this.reportLatency(task, readyAt, delay ?? 0);
          this.callbacks.onPhaseChange('running', null);
          this.callbacks.onStatusDetail?.('正在播放同传配音…');
        }
        if (transcript.length > sentText) {
          this.callbacks.onTranscriptUpdate({ role: 'translated', delta: transcript.slice(sentText) });
          sentText = transcript.length;
        }
      }
    );
    signal.throwIfAborted();
    if (this.config.outputMode !== 'native-audio') {
      if (!text) {
        this.callbacks.onStatusDetail?.('');
        return;
      }
      await this.playSpeech(task, text, this.translation.targetLanguage, encodedAudio);
      signal.throwIfAborted();
    }
    this.callbacks.onTranscriptUpdate({
      role: 'translated', delta: text.slice(sentText), isFinal: true,
    });
    if (text.trim()) {
      this.recentTranslations.push(text.trim());
      if (this.recentTranslations.length > MAX_RECENT_TRANSLATIONS) this.recentTranslations.shift();
    }
    this.callbacks.onPhaseChange('running', null);
    this.callbacks.onSegmentCompleted();
  }
}
