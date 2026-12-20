import { errorMessage } from '../shared/util';
import type { TranslationEngine, TranslationEngineCallbacks } from './types';

const CONNECT_TIMEOUT_MS = 15000;
const MAX_RECONNECT_ATTEMPTS = 5;

interface LiveSocketText {
  label: string;
  timeout: string;
  unreachable: string;
  handshakeFailed: string;
  dropped: string;
}

// Settles the current handshake. Returns false if it had already been settled.
export type Settle = (error?: string) => boolean;

/** Connection lifecycle shared by the speech-to-speech engines that keep one WebSocket open. */
export abstract class LiveSocketEngine implements TranslationEngine {
  abstract readonly captureSampleRate: number;
  readonly chunkMs = 100;

  private ws: WebSocket | null = null;
  private ready = false;
  private stopped = false;
  private reconnectAttempts = 0;
  private reconnectTimer: number | null = null;

  constructor(
    protected readonly callbacks: TranslationEngineCallbacks,
    private readonly text: LiveSocketText
  ) {}

  abstract pushAudio(pcm: Int16Array, rms: number): void;
  protected abstract endpoint(): Promise<[url: string, protocols?: string[]]>;
  protected abstract setupMessage(): object;
  protected abstract receive(data: unknown, settle: Settle): void;

  protected onConnecting(): void {}

  // Policy and argument errors would fail the same way on every retry.
  protected isRejection(_event: CloseEvent): boolean {
    return false;
  }

  async start(): Promise<void> {
    this.stopped = false;
    this.reconnectAttempts = 0;
    await this.connect();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.reconnectTimer !== null) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    this.dropSocket();
  }

  protected get isOpen(): boolean {
    return !this.stopped && this.ready && this.ws?.readyState === WebSocket.OPEN;
  }

  protected send(message: object): void {
    if (this.isOpen) this.ws!.send(JSON.stringify(message));
  }

  protected markReady(settle: Settle): void {
    this.ready = true;
    this.reconnectAttempts = 0;
    this.callbacks.onPhaseChange('running', null);
    settle();
  }

  protected reportReplyLatency(since: number): void {
    const latency = Math.round(performance.now() - since);
    if (latency > 0 && latency < 30000) this.callbacks.onLatency(latency);
  }

  private async connect(): Promise<void> {
    if (this.stopped) return;
    this.onConnecting();
    this.callbacks.onPhaseChange(this.reconnectAttempts > 0 ? 'reconnecting' : 'connecting', null);
    const [url, protocols] = await this.endpoint();
    if (this.stopped) return;

    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const ws = new WebSocket(url, protocols);
      this.ws = ws;
      const settle: Settle = (error) => {
        if (settled) return false;
        settled = true;
        clearTimeout(timer);
        if (error === undefined) resolve();
        else reject(new Error(error));
        return true;
      };
      const timer = window.setTimeout(() => {
        if (settle(this.text.timeout)) ws.close();
      }, CONNECT_TIMEOUT_MS);

      ws.onopen = () => ws.send(JSON.stringify(this.setupMessage()));
      ws.onmessage = (event) => {
        if (!this.stopped) this.receive(event.data, settle);
      };
      ws.onerror = () => { settle(this.text.unreachable); };
      ws.onclose = (event) => {
        clearTimeout(timer);
        this.ready = false;
        if (this.stopped) return;
        const reason = event.reason
          ? `${event.code}: ${event.reason}`
          : `连接关闭 (code ${event.code})`;
        if (settle(`${this.text.handshakeFailed}（${reason}）`)) return;
        if (this.isRejection(event)) {
          this.callbacks.onPhaseChange(
            'error', `${this.text.label} 拒绝连接（${reason}），请检查模型名或 API Key 权限`
          );
          return;
        }
        this.scheduleReconnect(reason);
      };
    });
  }

  // A failed socket reports both error and close. Detach it so one failure
  // schedules one retry and an abandoned socket cannot keep running.
  private dropSocket(): void {
    const ws = this.ws;
    this.ws = null;
    this.ready = false;
    if (!ws) return;
    ws.onopen = ws.onmessage = ws.onerror = ws.onclose = null;
    ws.close(1000);
  }

  protected scheduleReconnect(reason: string): void {
    if (this.stopped || this.reconnectTimer !== null) return;
    this.dropSocket();
    if (this.reconnectAttempts >= MAX_RECONNECT_ATTEMPTS) {
      this.callbacks.onPhaseChange('error', `${this.text.label} 重连失败：${reason}`);
      return;
    }

    const delayMs = Math.min(8000, 1000 * 2 ** this.reconnectAttempts);
    this.reconnectAttempts += 1;
    this.callbacks.onPhaseChange(
      'reconnecting',
      `${this.text.dropped}，${delayMs / 1000}s 后重试（${this.reconnectAttempts}/${MAX_RECONNECT_ATTEMPTS}）`
    );
    this.reconnectTimer = window.setTimeout(() => {
      this.reconnectTimer = null;
      this.connect().catch((err) => this.scheduleReconnect(errorMessage(err)));
    }, delayMs);
  }
}
