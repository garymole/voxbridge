import { base64ToInt16, int16ToBase64 } from '../audio/pcm';
import { buildSimultaneousInterpreterPrompt } from '../shared/prompts';
import type { OpenAIRealtimeConfig, TranslationConfig } from '../shared/types';
import type { TranslationEngine, TranslationEngineCallbacks } from './types';

const MAX_RECONNECT_ATTEMPTS = 5;
const MAX_CONVERSATION_ITEMS = 12;

export function normalizeOpenAIHttpBase(baseUrl: string): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, '');
  return trimmed
    .replace(/^wss:\/\//i, 'https://')
    .replace(/^ws:\/\//i, 'http://');
}

export function buildOpenAIRealtimeWsUrl(
  baseUrl: string,
  model: string
): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, '');
  const wsBase = trimmed
    .replace(/^https:\/\//i, 'wss://')
    .replace(/^http:\/\//i, 'ws://');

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

  if (config.protocol === 'beta') {
    return {
      type: 'session.update',
      session: {
        modalities: ['audio', 'text'],
        instructions,
        voice: config.voice || 'coral',
        input_audio_format: 'pcm16',
        output_audio_format: 'pcm16',
        input_audio_transcription: {
          model: 'whisper-1',
        },
        turn_detection: {
          type: 'server_vad',
          threshold: config.vadThreshold,
          prefix_padding_ms: 300,
          silence_duration_ms: config.silenceDurationMs,
          create_response: true,
          interrupt_response: !config.noInterruption,
        },
      },
    };
  }

  // General Availability (GA) Realtime schema
  return {
    type: 'session.update',
    session: {
      type: 'realtime',
      model: config.model.trim(),
      instructions,
      output_modalities: ['audio'],
      audio: {
        input: {
          format: {
            type: 'audio/pcm',
            rate: 24000,
          },
          transcription: {
            model: 'gpt-transcribe',
          },
          turn_detection: {
            type: 'server_vad',
            threshold: config.vadThreshold,
            prefix_padding_ms: 300,
            silence_duration_ms: config.silenceDurationMs,
            create_response: true,
            interrupt_response: !config.noInterruption,
          },
        },
        output: {
          format: {
            type: 'audio/pcm',
            rate: 24000,
          },
          voice: config.voice || 'coral',
        },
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
export class OpenAIRealtimeEngine implements TranslationEngine {
  readonly captureSampleRate = 24000;
  readonly chunkMs = 100;

  private ws: WebSocket | null = null;
  private ready = false;
  private stopped = false;
  private reconnectAttempts = 0;
  private reconnectTimer: number | null = null;
  private conversationItemIds: string[] = [];
  private speechStoppedAt = 0;
  private awaitingFirstAudio = false;
  private hasServerError = false;

  constructor(
    private readonly config: OpenAIRealtimeConfig,
    private readonly translation: TranslationConfig,
    private readonly callbacks: TranslationEngineCallbacks
  ) {}

  async start(): Promise<void> {
    this.stopped = false;
    this.reconnectAttempts = 0;
    await this.connect();
  }

  pushAudio(pcm: Int16Array, _rms: number): void {
    if (
      this.stopped ||
      !this.ready ||
      !this.ws ||
      this.ws.readyState !== WebSocket.OPEN
    ) {
      return;
    }

    try {
      this.ws.send(
        JSON.stringify({
          type: 'input_audio_buffer.append',
          audio: int16ToBase64(pcm),
        })
      );
    } catch (err) {
      console.warn('[VoxBridge][OpenAIRealtime] Failed to send PCM:', err);
    }
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.ready = false;
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.ws) {
      try {
        this.ws.onclose = null;
        this.ws.onerror = null;
        this.ws.onmessage = null;
        this.ws.close(1000, 'Session stopped');
      } catch {
        // ignore
      }
      this.ws = null;
    }
  }

  private async resolveToken(): Promise<string> {
    const rawKey = this.config.apiKey.trim();
    if (this.config.authMode === 'direct') {
      return rawKey;
    }

    // Attempt to mint a short-lived ephemeral client secret via REST first.
    // Falls back gracefully to direct key if using a custom proxy that only exposes WebSocket.
    const httpBase = normalizeOpenAIHttpBase(this.config.baseUrl);
    try {
      if (this.config.protocol === 'beta') {
        const res = await fetch(`${httpBase}/realtime/sessions`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${rawKey}`,
            'Content-Type': 'application/json',
            'OpenAI-Beta': 'realtime=v1',
          },
          body: JSON.stringify({
            model: this.config.model.trim(),
            voice: this.config.voice || 'coral',
          }),
        });
        if (res.ok) {
          const json = (await res.json()) as {
            client_secret?: { value?: string };
          };
          if (json.client_secret?.value) {
            return json.client_secret.value;
          }
        }
      } else {
        const res = await fetch(`${httpBase}/realtime/client_secrets`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${rawKey}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            session: {
              type: 'realtime',
              model: this.config.model.trim(),
            },
          }),
        });
        if (res.ok) {
          const json = (await res.json()) as {
            value?: string;
            client_secret?: { value?: string };
          };
          const token = json.value ?? json.client_secret?.value;
          if (token) return token;
        }
      }
    } catch (err) {
      console.info(
        '[VoxBridge][OpenAIRealtime] Ephemeral token endpoint unavailable, falling back to direct subprotocol auth:',
        err
      );
    }

    return rawKey;
  }

  private async connect(): Promise<void> {
    if (this.stopped) return;
    this.ready = false;
    // Item IDs belong to one server session. Deleting old ones in a new session fails.
    this.conversationItemIds = [];
    this.hasServerError = false;
    this.callbacks.onPhaseChange(
      this.reconnectAttempts > 0 ? 'reconnecting' : 'connecting',
      null
    );

    const token = await this.resolveToken();
    if (this.stopped) return;

    const wsUrl = buildOpenAIRealtimeWsUrl(
      this.config.baseUrl,
      this.config.model.trim()
    );
    const protocols =
      this.config.protocol === 'beta'
        ? ['realtime', `openai-insecure-api-key.${token}`, 'openai-beta.realtime-v1']
        : ['realtime', `openai-insecure-api-key.${token}`];

    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const ws = new WebSocket(wsUrl, protocols);
      this.ws = ws;

      const timeout = window.setTimeout(() => {
        if (!settled) {
          settled = true;
          try {
            ws.close();
          } catch {
            // ignore
          }
          reject(new Error('连接 OpenAI Realtime API 超时，请检查网络与 API Key'));
        }
      }, 15000);

      ws.onopen = () => {
        const updatePayload = buildOpenAIRealtimeSessionUpdate(
          this.config,
          this.translation
        );
        ws.send(JSON.stringify(updatePayload));
      };

      ws.onmessage = (event: MessageEvent) => {
        if (this.stopped) return;
        let msg: OpenAIRealtimeEvent;
        try {
          msg = JSON.parse(String(event.data)) as OpenAIRealtimeEvent;
        } catch {
          return;
        }

        if (msg.type === 'session.updated' || msg.type === 'session.created') {
          if (msg.type === 'session.updated') {
            this.ready = true;
            this.reconnectAttempts = 0;
            this.callbacks.onPhaseChange('running', null);
            if (!settled) {
              settled = true;
              clearTimeout(timeout);
              resolve();
            }
          }
          return;
        }

        if (msg.type === 'error') {
          const errText = msg.error?.message || 'OpenAI Realtime 返回错误';
          console.error('[VoxBridge][OpenAIRealtime] Error event:', msg.error);
          if (!settled) {
            settled = true;
            clearTimeout(timeout);
            reject(new Error(errText));
            return;
          }
          // Most server errors leave the session open; the next dubbed audio clears this.
          this.hasServerError = true;
          this.callbacks.onPhaseChange('error', errText);
          return;
        }

        this.handleEvent(msg);
      };

      ws.onerror = () => {
        if (!settled) {
          settled = true;
          clearTimeout(timeout);
          reject(
            new Error(
              'OpenAI Realtime WebSocket 连接失败，请检查模型名、协议版本（GA/Beta）和 API Key'
            )
          );
        }
      };

      ws.onclose = (ev: CloseEvent) => {
        clearTimeout(timeout);
        this.ready = false;
        if (this.stopped) return;

        const reason = ev.reason
          ? `${ev.code}: ${ev.reason}`
          : `连接关闭 (code ${ev.code})`;

        if (!settled) {
          settled = true;
          reject(new Error(`OpenAI Realtime 连接断开（${reason}）`));
          return;
        }

        this.scheduleReconnect(reason);
      };
    });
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
            const latency = Math.round(performance.now() - this.speechStoppedAt);
            if (latency > 0 && latency < 30000) {
              this.callbacks.onLatency(latency);
            }
            this.awaitingFirstAudio = false;
          }
          this.callbacks.onPcmAudioOut(base64ToInt16(msg.delta), 24000);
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
    if (
      this.conversationItemIds.length > MAX_CONVERSATION_ITEMS &&
      this.ws &&
      this.ws.readyState === WebSocket.OPEN
    ) {
      const oldestId = this.conversationItemIds.shift();
      if (oldestId) {
        try {
          this.ws.send(
            JSON.stringify({
              type: 'conversation.item.delete',
              item_id: oldestId,
            })
          );
        } catch {
          // Non-fatal
        }
      }
    }
  }

  private scheduleReconnect(reason: string): void {
    if (this.stopped || this.reconnectTimer !== null) return;
    // A failed socket reports both error and close. Detach it so one failure
    // schedules one retry and an abandoned socket cannot keep running.
    const ws = this.ws;
    this.ws = null;
    if (ws) {
      ws.onopen = ws.onmessage = ws.onerror = ws.onclose = null;
      try {
        ws.close();
      } catch {
        // ignore
      }
    }
    if (this.reconnectAttempts >= MAX_RECONNECT_ATTEMPTS) {
      this.callbacks.onPhaseChange('error', `OpenAI Realtime 重连失败：${reason}`);
      return;
    }

    const delayMs = Math.min(8000, 1000 * Math.pow(2, this.reconnectAttempts));
    this.reconnectAttempts += 1;
    this.callbacks.onPhaseChange(
      'reconnecting',
      `连接断开，${Math.round(delayMs / 1000)}s 后重试（${this.reconnectAttempts}/${MAX_RECONNECT_ATTEMPTS}）`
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
