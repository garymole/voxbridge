import { base64ToInt16, int16ToBase64 } from '../audio/pcm';
import { buildSimultaneousInterpreterPrompt } from '../shared/prompts';
import type { GeminiLiveConfig, TranslationConfig } from '../shared/types';
import type { TranslationEngine, TranslationEngineCallbacks } from './types';

const MAX_RECONNECT_ATTEMPTS = 5;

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
    },
    systemInstruction: {
      parts: [
        {
          text: buildSimultaneousInterpreterPrompt(translation),
        },
      ],
    },
    realtimeInputConfig: {
      activityHandling: config.noInterruption
        ? 'NO_INTERRUPTION'
        : 'START_OF_ACTIVITY_INTERRUPTS',
    },
    contextWindowCompression: {
      slidingWindow: {},
    },
  };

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
  private lastVoiceInputAt = 0;
  private awaitingFirstAudioForTurn = false;

  constructor(
    private readonly config: GeminiLiveConfig,
    private readonly translation: TranslationConfig,
    private readonly callbacks: TranslationEngineCallbacks
  ) {}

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
      this.lastVoiceInputAt = performance.now();
      this.awaitingFirstAudioForTurn = true;
    }

    const base64 = int16ToBase64(pcm);
    const frame = {
      realtimeInput: {
        mediaChunks: [
          {
            mimeType: 'audio/pcm;rate=16000',
            data: base64,
          },
        ],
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
        if (ev.code === 1007 || ev.code === 1008) {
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
    }

    if (content.outputTranscription?.text) {
      this.callbacks.onTranscriptUpdate({
        role: 'translated',
        delta: content.outputTranscription.text,
      });
    }

    const parts = content.modelTurn?.parts;
    if (parts) {
      for (const part of parts) {
        const inline = part.inlineData;
        if (inline?.data && inline.mimeType?.toLowerCase().startsWith('audio/pcm')) {
          if (this.awaitingFirstAudioForTurn && this.lastVoiceInputAt > 0) {
            const latency = Math.round(performance.now() - this.lastVoiceInputAt);
            if (latency > 0 && latency < 30000) {
              this.callbacks.onLatency(latency);
            }
            this.awaitingFirstAudioForTurn = false;
          }
          const rate = parseSampleRateFromMime(inline.mimeType);
          const pcm = base64ToInt16(inline.data);
          this.callbacks.onPcmAudioOut(pcm, rate);
        }
      }
    }

    if (content.turnComplete) {
      this.callbacks.onTranscriptUpdate({ role: 'source', delta: '', isFinal: true });
      this.callbacks.onTranscriptUpdate({
        role: 'translated',
        delta: '',
        isFinal: true,
      });
      this.callbacks.onSegmentCompleted();
    }
  }

  private scheduleReconnect(reason: string): void {
    if (this.stopped) return;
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
