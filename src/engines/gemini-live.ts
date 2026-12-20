import { base64ToInt16, int16ToBase64 } from '../audio/pcm';
import { buildLiveTranslatePrompt, buildSimultaneousInterpreterPrompt } from '../shared/prompts';
import { webSocketBase } from '../shared/endpoints';
import type { GeminiLiveConfig, TranslationConfig } from '../shared/types';
import { LiveSocketEngine, type Settle } from './live-socket';
import type { TranslationEngineCallbacks } from './types';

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
  const wsBase = webSocketBase(baseUrl);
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
  const rate = Number(/rate=(\d+)/i.exec(mimeType ?? '')?.[1]);
  return rate >= 8000 ? rate : 24000;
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
export class GeminiLiveEngine extends LiveSocketEngine {
  readonly captureSampleRate = 16000;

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
    callbacks: TranslationEngineCallbacks
  ) {
    super(callbacks, {
      label: 'Gemini Live',
      timeout: '连接 Gemini Live API 超时（请检查网络/代理或 API Key）',
      unreachable: 'Gemini Live WebSocket 连接失败，请检查网络代理、Base URL 与 API Key',
      handshakeFailed: 'Gemini Live 握手失败',
      dropped: '连接中断',
    });
    this.translateModel = isTranslateModel(config.model);
  }

  pushAudio(pcm: Int16Array, rms: number): void {
    if (!this.isOpen) return;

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

    this.send({
      realtimeInput: {
        audio: { mimeType: 'audio/pcm;rate=16000', data: int16ToBase64(pcm) },
      },
    });
  }

  override async stop(): Promise<void> {
    this.resetDraft();
    await super.stop();
  }

  protected async endpoint(): Promise<[string]> {
    return [buildGeminiLiveWebSocketUrl(this.config.baseUrl, this.config.apiKey)];
  }

  protected setupMessage(): object {
    return buildGeminiSetupPayload(this.config, this.translation);
  }

  protected override isRejection({ code, reason }: CloseEvent): boolean {
    // 1008 also covers sessions closed for inactivity, which can simply reconnect.
    return code === 1007 || (code === 1008 && !/inactivity/i.test(reason));
  }

  protected async receive(data: unknown, settle: Settle): Promise<void> {
    const msg = await this.decodeMessage(data);
    if (!msg) return;
    if (msg.setupComplete) {
      this.markReady(settle);
    } else if (msg.goAway) {
      // Server is cycling the connection; proactively reconnect cleanly.
      console.info('[VoxBridge][GeminiLive] Received goAway, cycling connection');
      this.scheduleReconnect('会话即将刷新，正在无缝重连...');
    } else {
      this.handleServerContent(msg);
    }
  }

  protected override scheduleReconnect(reason: string): void {
    if (this.hasOutput || this.sourceChars) this.finishDraft();
    super.scheduleReconnect(reason);
  }

  private async decodeMessage(data: unknown): Promise<GeminiServerMessage | null> {
    try {
      const text = data instanceof Blob ? await data.text()
        : data instanceof ArrayBuffer ? new TextDecoder().decode(data)
          : String(data);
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

    for (const { inlineData } of content.modelTurn?.parts ?? []) {
      if (!inlineData?.data || !inlineData.mimeType?.toLowerCase().startsWith('audio/pcm')) continue;
      if (this.awaitingFirstAudioForTurn) {
        this.reportReplyLatency(this.replyTimerStart);
        this.awaitingFirstAudioForTurn = false;
      }
      this.callbacks.onPcmAudioOut(
        base64ToInt16(inlineData.data), parseSampleRateFromMime(inlineData.mimeType)
      );
      this.lastAudioOutAt = performance.now();
      if (!this.config.enableTranscription) {
        this.hasOutput = true;
        this.touchDraft();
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
}
