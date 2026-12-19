import { base64ToInt16, int16ToBase64 } from '../audio/pcm';
import { buildLiveTranslatePrompt, buildSimultaneousInterpreterPrompt } from '../shared/prompts';
import type { GeminiLiveConfig, TranslationConfig } from '../shared/types';
import type { TranslationEngine, TranslationEngineCallbacks } from './types';

const MAX_RECONNECT_ATTEMPTS = 5;
const TRANSLATE_IDLE_MS = 1500;
const MAX_SOURCE_DRAFT = 400;
const SENTENCE_END = /[.!?…。！？]["'”’」』）)]*\s*$/;

// These models stream continuously and take the target language as a setting.
// Other Live models are conversational and need the interpreter prompt.
function isTranslateModel(model: string): boolean {
  return model.includes('live-translate');
}

function liveLanguageCode(code: string): string {
  return { 'zh-CN': 'zh-Hans', 'zh-TW': 'zh-Hant' }[code] ?? code;
}

export function buildGeminiLiveWebSocketUrl(
  baseUrl: string,
  apiKey: string
): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, '');
  const wsBase = trimmed
    .replace(/^https:\/\//i, 'wss://')
    .replace(/^http:\/\//i, 'ws://');

  const keyParam = `key=${encodeURIComponent(apiKey.trim())}`;

  if (wsBase.includes('BidiGenerateContent')) {
    const sep = wsBase.includes('?') ? '&' : '?';
    return wsBase.includes('key=') ? wsBase : `${wsBase}${sep}${keyParam}`;
  }

  return `${wsBase}/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent?${keyParam}`;
}

export function buildGeminiSetupPayload(
  config: GeminiLiveConfig,
  translation: TranslationConfig
): Record<string, unknown> {
  const rawModel = config.model.trim();
  const model = rawModel.startsWith('models/') ? rawModel : `models/${rawModel}`;
  const translate = isTranslateModel(rawModel);

  const setup: Record<string, unknown> = {
    model,
    generationConfig: {
      responseModalities: ['AUDIO'],
      speechConfig: {
        voiceConfig: {
          prebuiltVoiceConfig: {
            voiceName: config.voice || 'Kore',
          },
        },
      },
      ...(translate ? {
        translationConfig: {
          targetLanguageCode: liveLanguageCode(translation.targetLanguage),
          echoTargetLanguage: false,
        },
      } : {}),
    },
    systemInstruction: {
      parts: [
        {
          text: translate
            ? buildLiveTranslatePrompt(translation)
            : buildSimultaneousInterpreterPrompt(translation),
        },
      ],
    },
  };

  if (!translate) {
    setup.realtimeInputConfig = {
      activityHandling: config.noInterruption
        ? 'NO_INTERRUPTION'
        : 'START_OF_ACTIVITY_INTERRUPTS',
    };
    setup.contextWindowCompression = { slidingWindow: {} };
  }

  if (config.enableTranscription) {
    setup.inputAudioTranscription = {};
    setup.outputAudioTranscription = {};
  }

  return { setup };
}

function parseSampleRateFromMime(mimeType?: string): number {
  if (!mimeType) return 24000;
  const match = /rate=(\d+)/i.exec(mimeType);
  if (!match?.[1]) return 24000;
  const parsed = Number(match[1]);
  return Number.isFinite(parsed) && parsed >= 8000 ? parsed : 24000;
}

interface GeminiServerMessage {
  setupComplete?: Record<string, unknown>;
  goAway?: { timeLeft?: string };
  serverContent?: {
    turnComplete?: boolean;
    interrupted?: boolean;
    inputTranscription?: { text?: string };
    outputTranscription?: { text?: string };
    modelTurn?: {
      parts?: Array<{
        text?: string;
        inlineData?: {
          mimeType?: string;
          data?: string;
        };
      }>;
    };
  };
}

/**
 * End-to-end ultra-low-latency Speech-to-Speech engine using Google Gemini Live API.
 * Input: 16kHz PCM16 mono -> Output: 24kHz PCM16 mono + optional live transcriptions.
 */
export class GeminiLiveEngine implements TranslationEngine {
  readonly captureSampleRate = 16000;
  readonly chunkMs = 100;

  private ws: WebSocket | null = null;
  private setupReady = false;
  private stopped = false;
  private reconnectAttempts = 0;
  private reconnectTimer: number | null = null;
  private readonly translateModel: boolean;
  private lastVoiceInputAt = -Infinity;
  private lastAudioOutAt = -Infinity;
  private replyTimerStart = 0;
  private awaitingFirstAudioForTurn = false;
  private idleTimer: number | null = null;
  private sourceChars = 0;
  private hasOutput = false;

  constructor(
    private readonly config: GeminiLiveConfig,
    private readonly translation: TranslationConfig,
    private readonly callbacks: TranslationEngineCallbacks
  ) {
    this.translateModel = isTranslateModel(config.model);
  }

  async start(): Promise<void> {
    this.stopped = false;
    this.reconnectAttempts = 0;
    await this.connect();
  }

  pushAudio(pcm: Int16Array, rms: number): void {
    if (
      this.stopped ||
      !this.setupReady ||
      !this.ws ||
      this.ws.readyState !== WebSocket.OPEN
    ) {
      return;
    }

    if (rms >= 0.012) {
      const now = performance.now();
      // Continuous translation overlaps its input, so only time the first reply
      // after both sides were quiet. Turn-based replies count from the last voice.
      if (!this.translateModel ||
          (now - this.lastVoiceInputAt > 1000 && now - this.lastAudioOutAt > 1000)) {
        this.replyTimerStart = now;
        this.awaitingFirstAudioForTurn = true;
      }
      this.lastVoiceInputAt = now;
    }

    const base64 = int16ToBase64(pcm);
    const frame = {
      realtimeInput: {
        audio: {
          mimeType: 'audio/pcm;rate=16000',
          data: base64,
        },
      },
    };

    try {
      this.ws.send(JSON.stringify(frame));
    } catch (err) {
      console.warn('[VoxBridge][GeminiLive] Failed to send audio chunk:', err);
    }
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.setupReady = false;
    this.resetDraft();
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.ws) {
      try {
        this.ws.onclose = null;
        this.ws.onerror = null;
        this.ws.onmessage = null;
        this.ws.close(1000, 'Session stopped by user');
      } catch {
        // ignore
      }
      this.ws = null;
    }
  }

  private async connect(): Promise<void> {
    if (this.stopped) return;
    this.setupReady = false;
    this.callbacks.onPhaseChange(
      this.reconnectAttempts > 0 ? 'reconnecting' : 'connecting',
      null
    );

    const url = buildGeminiLiveWebSocketUrl(
      this.config.baseUrl,
      this.config.apiKey
    );

    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const ws = new WebSocket(url);
      this.ws = ws;

      const connectTimeout = window.setTimeout(() => {
        if (!settled) {
          settled = true;
          try {
            ws.close();
          } catch {
            // ignore
          }
          reject(new Error('连接 Gemini Live API 超时（请检查网络/代理或 API Key）'));
        }
      }, 15000);

      ws.onopen = () => {
        const setupPayload = buildGeminiSetupPayload(
          this.config,
          this.translation
        );
        ws.send(JSON.stringify(setupPayload));
      };

      ws.onmessage = async (event: MessageEvent) => {
        if (this.stopped) return;
        const msg = await this.decodeMessage(event.data);
        if (!msg) return;

        if (msg.setupComplete) {
          this.setupReady = true;
          this.reconnectAttempts = 0;
          this.callbacks.onPhaseChange('running', null);
          if (!settled) {
            settled = true;
            clearTimeout(connectTimeout);
            resolve();
          }
          return;
        }

        if (msg.goAway) {
          // Server is cycling the connection; proactively reconnect cleanly.
          console.info('[VoxBridge][GeminiLive] Received goAway, cycling connection');
          this.scheduleReconnect('会话即将刷新，正在无缝重连...');
          return;
        }

        this.handleServerContent(msg);
      };

      ws.onerror = () => {
        if (!settled) {
          settled = true;
          clearTimeout(connectTimeout);
          reject(new Error('Gemini Live WebSocket 连接失败，请检查网络代理、Base URL 与 API Key'));
        }
      };

      ws.onclose = (ev: CloseEvent) => {
        clearTimeout(connectTimeout);
        this.setupReady = false;
        if (this.stopped) return;

        const reason = ev.reason
          ? `${ev.code}: ${ev.reason}`
          : `连接关闭 (code ${ev.code})`;

        if (!settled) {
          settled = true;
          reject(new Error(`Gemini Live 握手失败（${reason}）`));
          return;
        }

        // Non-retryable policy/argument errors
        // 1008 also covers sessions closed for inactivity, which can simply reconnect.
        if (ev.code === 1007 || (ev.code === 1008 && !/inactivity/i.test(ev.reason))) {
          this.callbacks.onPhaseChange(
            'error',
            `Gemini Live 拒绝连接（${reason}），请检查模型名或 API Key 权限`
          );
          return;
        }

        this.scheduleReconnect(reason);
      };
    });
  }

  private async decodeMessage(data: unknown): Promise<GeminiServerMessage | null> {
    try {
      let text: string;
      if (typeof data === 'string') {
        text = data;
      } else if (data instanceof Blob) {
        text = await data.text();
      } else if (data instanceof ArrayBuffer) {
        text = new TextDecoder().decode(data);
      } else {
        return null;
      }
      return JSON.parse(text) as GeminiServerMessage;
    } catch (err) {
      console.warn('[VoxBridge][GeminiLive] Could not parse message:', err);
      return null;
    }
  }

  private handleServerContent(msg: GeminiServerMessage): void {
    const content = msg.serverContent;
    if (!content) return;

    if (content.inputTranscription?.text) {
      this.callbacks.onTranscriptUpdate({
        role: 'source',
        delta: content.inputTranscription.text,
      });
      this.sourceChars += content.inputTranscription.text.length;
      this.touchDraft();
    }

    if (content.outputTranscription?.text) {
      this.callbacks.onTranscriptUpdate({
        role: 'translated',
        delta: content.outputTranscription.text,
      });
      this.hasOutput = true;
      this.touchDraft();
    }

    const parts = content.modelTurn?.parts;
    if (parts) {
      for (const part of parts) {
        const inline = part.inlineData;
        if (inline?.data && inline.mimeType?.toLowerCase().startsWith('audio/pcm')) {
          if (this.awaitingFirstAudioForTurn) {
            const latency = Math.round(performance.now() - this.replyTimerStart);
            if (latency > 0 && latency < 30000) {
              this.callbacks.onLatency(latency);
            }
            this.awaitingFirstAudioForTurn = false;
          }
          const rate = parseSampleRateFromMime(inline.mimeType);
          const pcm = base64ToInt16(inline.data);
          this.callbacks.onPcmAudioOut(pcm, rate);
          this.lastAudioOutAt = performance.now();
          if (!this.config.enableTranscription) {
            this.hasOutput = true;
            this.touchDraft();
          }
        }
      }
    }

    if (this.translateModel) {
      const ended = SENTENCE_END.test(content.outputTranscription?.text ?? '');
      if (content.turnComplete || ended || this.sourceChars > MAX_SOURCE_DRAFT) this.finishDraft();
    } else if (content.turnComplete) {
      this.hasOutput = true;
      this.finishDraft();
    }
  }

  // Translation models do not document turn boundaries. Close a caption at the end
  // of a sentence or after a pause, otherwise one caption would grow all session.
  private touchDraft(): void {
    if (!this.translateModel) return;
    if (this.idleTimer !== null) clearTimeout(this.idleTimer);
    this.idleTimer = window.setTimeout(() => this.finishDraft(), TRANSLATE_IDLE_MS);
  }

  private resetDraft(): boolean {
    if (this.idleTimer !== null) clearTimeout(this.idleTimer);
    this.idleTimer = null;
    const completed = this.hasOutput;
    this.hasOutput = false;
    this.sourceChars = 0;
    return completed;
  }

  private finishDraft(): void {
    const completed = this.resetDraft();
    this.callbacks.onTranscriptUpdate({ role: 'source', delta: '', isFinal: true });
    this.callbacks.onTranscriptUpdate({ role: 'translated', delta: '', isFinal: true });
    if (completed) this.callbacks.onSegmentCompleted();
  }

  private scheduleReconnect(reason: string): void {
    if (this.stopped) return;
    if (this.hasOutput || this.sourceChars) this.finishDraft();
    if (this.ws) {
      try {
        this.ws.onclose = null;
        this.ws.close();
      } catch {
        // ignore
      }
      this.ws = null;
    }

    if (this.reconnectAttempts >= MAX_RECONNECT_ATTEMPTS) {
      this.callbacks.onPhaseChange(
        'error',
        `Gemini Live 重连失败：${reason}`
      );
      return;
    }

    const delayMs = Math.min(8000, 1000 * Math.pow(2, this.reconnectAttempts));
    this.reconnectAttempts += 1;
    this.callbacks.onPhaseChange(
      'reconnecting',
      `连接中断，${Math.round(delayMs / 1000)}s 后重试（${this.reconnectAttempts}/${MAX_RECONNECT_ATTEMPTS}）`
    );

    this.reconnectTimer = window.setTimeout(() => {
      this.reconnectTimer = null;
      this.connect().catch((err) => {
        if (!this.stopped) {
          this.scheduleReconnect(err instanceof Error ? err.message : String(err));
        }
      });
    }, delayMs);
  }
}
