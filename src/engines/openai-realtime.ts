import { base64ToInt16, int16ToBase64 } from '../audio/pcm';
import { trimBaseUrl, webSocketBase } from '../shared/endpoints';
import { buildSimultaneousInterpreterPrompt } from '../shared/prompts';
import type { OpenAIRealtimeConfig, TranslationConfig } from '../shared/types';
import { LiveSocketEngine, type Settle } from './live-socket';
import type { TranslationEngineCallbacks } from './types';

const MAX_CONVERSATION_ITEMS = 12;
const TOKEN_TIMEOUT_MS = 10000;
const SAMPLE_RATE = 24000;

export function buildOpenAIRealtimeWsUrl(
  baseUrl: string,
  model: string
): string {
  const wsBase = webSocketBase(baseUrl);

  if (wsBase.includes('/realtime')) {
    const sep = wsBase.includes('?') ? '&' : '?';
    return wsBase.includes('model=')
      ? wsBase
      : `${wsBase}${sep}model=${encodeURIComponent(model)}`;
  }
  return `${wsBase}/realtime?model=${encodeURIComponent(model)}`;
}

export function buildOpenAIRealtimeSessionUpdate(
  config: OpenAIRealtimeConfig,
  translation: TranslationConfig
): Record<string, unknown> {
  const instructions = buildSimultaneousInterpreterPrompt(translation);
  const voice = config.voice || 'coral';
  const turnDetection = {
    type: 'server_vad',
    threshold: config.vadThreshold,
    prefix_padding_ms: 300,
    silence_duration_ms: config.silenceDurationMs,
    create_response: true,
    interrupt_response: !config.noInterruption,
  };

  if (config.protocol === 'beta') {
    return {
      type: 'session.update',
      session: {
        modalities: ['audio', 'text'],
        instructions,
        voice,
        input_audio_format: 'pcm16',
        output_audio_format: 'pcm16',
        input_audio_transcription: { model: 'whisper-1' },
        turn_detection: turnDetection,
      },
    };
  }

  // General Availability (GA) Realtime schema
  const format = { type: 'audio/pcm', rate: SAMPLE_RATE };
  return {
    type: 'session.update',
    session: {
      type: 'realtime',
      model: config.model.trim(),
      instructions,
      output_modalities: ['audio'],
      audio: {
        input: {
          format,
          transcription: { model: 'gpt-transcribe' },
          turn_detection: turnDetection,
        },
        output: { format, voice },
      },
    },
  };
}

interface OpenAIRealtimeEvent {
  type: string;
  delta?: string;
  transcript?: string;
  item?: { id?: string };
  error?: { message?: string; code?: string };
}

/**
 * End-to-end Speech-to-Speech engine using OpenAI Realtime API over WebSocket.
 * Supports the GA schema, and the retired Beta schema for third-party gateways,
 * optional ephemeral token minting, and rolling conversation-item pruning for long videos.
 */
export class OpenAIRealtimeEngine extends LiveSocketEngine {
  readonly captureSampleRate = SAMPLE_RATE;

  private conversationItemIds: string[] = [];
  private speechStoppedAt = 0;
  private awaitingFirstAudio = false;
  private hasServerError = false;

  constructor(
    private readonly config: OpenAIRealtimeConfig,
    private readonly translation: TranslationConfig,
    callbacks: TranslationEngineCallbacks
  ) {
    super(callbacks, {
      label: 'OpenAI Realtime',
      timeout: '连接 OpenAI Realtime API 超时，请检查网络与 API Key',
      unreachable: 'OpenAI Realtime WebSocket 连接失败，请检查模型名、协议版本（GA/Beta）和 API Key',
      handshakeFailed: 'OpenAI Realtime 连接断开',
      dropped: '连接断开',
    });
  }

  pushAudio(pcm: Int16Array): void {
    if (this.isOpen) this.send({ type: 'input_audio_buffer.append', audio: int16ToBase64(pcm) });
  }

  protected override onConnecting(): void {
    // Item IDs belong to one server session. Deleting old ones in a new session fails.
    this.conversationItemIds = [];
    this.hasServerError = false;
  }

  protected async endpoint(): Promise<[string, string[]]> {
    const { baseUrl, model, protocol, authMode, apiKey } = this.config;
    const token = (authMode === 'ephemeral' && await this.mintToken()) || apiKey.trim();
    const protocols = ['realtime', `openai-insecure-api-key.${token}`];
    if (protocol === 'beta') protocols.push('openai-beta.realtime-v1');
    return [buildOpenAIRealtimeWsUrl(baseUrl, model.trim()), protocols];
  }

  protected setupMessage(): object {
    return buildOpenAIRealtimeSessionUpdate(this.config, this.translation);
  }

  // Mints a short-lived client secret. The caller falls back to the key itself for
  // custom proxies that only expose the WebSocket.
  private async mintToken(): Promise<string | undefined> {
    const { baseUrl, protocol, apiKey, voice } = this.config;
    const beta = protocol === 'beta';
    const model = this.config.model.trim();
    const httpBase = trimBaseUrl(baseUrl)
      .replace(/^wss:\/\//i, 'https://')
      .replace(/^ws:\/\//i, 'http://');
    try {
      const res = await fetch(`${httpBase}/realtime/${beta ? 'sessions' : 'client_secrets'}`, {
        signal: AbortSignal.timeout(TOKEN_TIMEOUT_MS),
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiKey.trim()}`,
          'Content-Type': 'application/json',
          ...(beta ? { 'OpenAI-Beta': 'realtime=v1' } : {}),
        },
        body: JSON.stringify(
          beta ? { model, voice: voice || 'coral' } : { session: { type: 'realtime', model } }
        ),
      });
      if (!res.ok) return undefined;
      const json = (await res.json()) as { value?: string; client_secret?: { value?: string } };
      return json.value ?? json.client_secret?.value;
    } catch (err) {
      console.info(
        '[VoxBridge][OpenAIRealtime] Ephemeral token endpoint unavailable, falling back to direct subprotocol auth:',
        err
      );
      return undefined;
    }
  }

  protected receive(data: unknown, settle: Settle): void {
    let msg: OpenAIRealtimeEvent;
    try {
      msg = JSON.parse(String(data)) as OpenAIRealtimeEvent;
    } catch {
      return;
    }

    if (msg.type === 'session.updated') {
      this.markReady(settle);
    } else if (msg.type === 'error') {
      const errText = msg.error?.message || 'OpenAI Realtime 返回错误';
      console.error('[VoxBridge][OpenAIRealtime] Error event:', msg.error);
      if (settle(errText)) return;
      // Most server errors leave the session open; the next dubbed audio clears this.
      this.hasServerError = true;
      this.callbacks.onPhaseChange('error', errText);
    } else {
      this.handleEvent(msg);
    }
  }

  private handleEvent(msg: OpenAIRealtimeEvent): void {
    switch (msg.type) {
      case 'input_audio_buffer.speech_stopped':
        this.speechStoppedAt = performance.now();
        this.awaitingFirstAudio = true;
        break;

      // GA + Beta audio delta events
      case 'response.output_audio.delta':
      case 'response.audio.delta':
        if (msg.delta) {
          if (this.hasServerError) {
            this.hasServerError = false;
            this.callbacks.onPhaseChange('running', null);
          }
          if (this.awaitingFirstAudio && this.speechStoppedAt > 0) {
            this.reportReplyLatency(this.speechStoppedAt);
            this.awaitingFirstAudio = false;
          }
          this.callbacks.onPcmAudioOut(base64ToInt16(msg.delta), SAMPLE_RATE);
        }
        break;

      // GA + Beta output transcript events
      case 'response.output_audio_transcript.delta':
      case 'response.audio_transcript.delta':
        if (msg.delta) {
          this.callbacks.onTranscriptUpdate({
            role: 'translated',
            delta: msg.delta,
          });
        }
        break;

      case 'response.output_audio_transcript.done':
      case 'response.audio_transcript.done':
        this.callbacks.onTranscriptUpdate({
          role: 'translated',
          delta: '',
          isFinal: true,
        });
        this.callbacks.onSegmentCompleted();
        break;

      case 'conversation.item.input_audio_transcription.completed':
        if (msg.transcript) {
          this.callbacks.onTranscriptUpdate({
            role: 'source',
            delta: msg.transcript,
            isFinal: true,
          });
        }
        break;

      case 'conversation.item.created':
      case 'conversation.item.added':
        if (msg.item?.id) {
          this.trackAndPruneConversationItem(msg.item.id);
        }
        break;
    }
  }

  private trackAndPruneConversationItem(itemId: string): void {
    this.conversationItemIds.push(itemId);
    if (this.conversationItemIds.length > MAX_CONVERSATION_ITEMS && this.isOpen) {
      this.send({ type: 'conversation.item.delete', item_id: this.conversationItemIds.shift() });
    }
  }
}
