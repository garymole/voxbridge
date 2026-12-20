import { concatInt16 } from '../audio/pcm';
import { VadSegmenter, type VadSegment } from '../audio/vad';
import type { OpenRouterAudioConfig, SegmentLatency } from '../shared/types';
import { errorMessage } from '../shared/util';
import { RequestError } from './request-error';
import type { TranslationEngine, TranslationEngineCallbacks } from './types';

type VadSettings = Pick<OpenRouterAudioConfig,
  'vadThreshold' | 'vadSilenceMs' | 'vadMinSpeechMs' | 'vadMaxSegmentMs'>;

export interface SegmentTask {
  segment: VadSegment;
  enqueuedAt: number;
  requestedAt: number;
  signal: AbortSignal;
  turn: Promise<void>;
  outputStarted: boolean; // Repeating the request would now speak the same words twice.
  controller: AbortController;
  release: () => void;
  timer?: ReturnType<typeof setTimeout>;
  restartTimer?: () => void;
}

const MAX_IN_FLIGHT = 2;
// One request may carry several waiting phrases, so translation catches up without skipping any.
const MAX_MERGED_MS = 15000;
// Further behind than this, the service is down rather than slow.
const MAX_WAITING_MS = 120000;
// Temporary failures are repeated at least twice, and for long enough to outlast a short outage.
const MIN_ATTEMPTS = 3;
const RETRY_FOR_MS = 45000;
const MAX_RETRY_DELAY_MS = 8000;
// A voice waits for the previous phrase to end. This only catches one that never starts.
const PLAYBACK_TIMEOUT_MS = 60000;

export async function readSpeech(res: Response): Promise<ArrayBuffer> {
  const audio = await res.arrayBuffer();
  if (!audio.byteLength) throw new Error('语音合成返回了空音频');
  return audio;
}

// A response may be read concurrently, but only the first job can send output.
// A later job holds its slot while waiting for its turn, bounding reordered data.
export abstract class SegmentedEngine implements TranslationEngine {
  readonly captureSampleRate = 16000;
  readonly chunkMs = 100;
  private readonly vad: VadSegmenter;
  private readonly waiting: SegmentTask[] = [];
  private readonly active: SegmentTask[] = [];
  private running = false;

  constructor(
    private readonly vadSettings: VadSettings,
    protected readonly callbacks: TranslationEngineCallbacks,
    private readonly label: string,
    private readonly timeoutMs: number
  ) {
    this.vad = new VadSegmenter({
      sampleRate: this.captureSampleRate,
      threshold: vadSettings.vadThreshold,
      silenceMs: vadSettings.vadSilenceMs,
      minSpeechMs: vadSettings.vadMinSpeechMs,
      maxSegmentMs: vadSettings.vadMaxSegmentMs,
    });
  }

  protected abstract processSegment(task: SegmentTask): Promise<void>;
  protected abstract clearContext(): void;

  async start(): Promise<void> {
    this.clearQueue();
    this.running = true;
    this.callbacks.onPhaseChange('running', null);
  }

  async stop(): Promise<void> {
    this.running = false;
    this.clearQueue();
  }

  clearQueue(): void {
    this.vad.reset();
    this.clearContext();
    for (const job of [...this.active.splice(0), ...this.waiting.splice(0)]) {
      clearTimeout(job.timer);
      job.controller.abort();
      job.release();
    }
  }

  pushAudio(pcm: Int16Array, rms: number): void {
    if (!this.running) return;
    const segment = this.vad.push(pcm, rms);
    if (!segment) return;
    const controller = new AbortController();
    let release!: () => void;
    const turn = new Promise<void>((resolve) => { release = resolve; });
    this.waiting.push({
      segment, enqueuedAt: performance.now(), requestedAt: 0, outputStarted: false,
      controller, signal: controller.signal, turn, release,
    });
    while (this.waiting.reduce((ms, job) => ms + job.segment.durationMs, 0) > MAX_WAITING_MS) {
      this.reportSkipped(
        this.waiting.shift()!, `接口持续无响应，超过 ${MAX_WAITING_MS / 60000} 分钟未能翻译的内容已跳过`
      );
    }
    this.pump();
  }

  private pump(): void {
    while (this.running && this.active.length < MAX_IN_FLIGHT && this.waiting.length) {
      const job = this.takeWaiting();
      job.requestedAt = performance.now();
      this.active.push(job);
      if (this.active[0] === job) job.release();
      this.processSegment(job).then(
        () => this.finish(job),
        (err) => this.finish(job, errorMessage(err))
      );
    }
  }

  // More than one phrase waits only when requests are slower than the speaker.
  private takeWaiting(): SegmentTask {
    const job = this.waiting.shift()!;
    for (let next = this.waiting[0]; next; next = this.waiting[0]) {
      const { pcm, durationMs, overlapSamples } = next.segment;
      if (job.segment.durationMs + durationMs > MAX_MERGED_MS) break;
      this.waiting.shift();
      const merged = concatInt16([job.segment.pcm, pcm.subarray(overlapSamples)]);
      job.segment = {
        ...job.segment,
        pcm: merged,
        durationMs: Math.round((merged.length / this.captureSampleRate) * 1000),
      };
    }
    return job;
  }

  private finish(job: SegmentTask, error?: string): void {
    const index = this.active.indexOf(job);
    if (index < 0) return; // Cleared or stopped.
    this.active.splice(index, 1);
    if (error !== undefined) {
      job.controller.abort();
      if (index === 0) this.callbacks.onDiscardDraft?.();
      this.reportSkipped(job, error);
    }
    job.release();
    this.active[0]?.release();
    this.pump();
  }

  private reportSkipped({ segment }: SegmentTask, error: string): void {
    this.callbacks.onSegmentSkipped?.(segment.durationMs);
    this.callbacks.onStatusDetail?.('');
    this.callbacks.onPhaseChange('error', `${this.label}：${error}`);
  }

  /** Runs one model request with a time limit, and repeats it after a temporary failure. */
  protected async request<T>(
    task: SegmentTask, run: (signal: AbortSignal) => Promise<T>
  ): Promise<T> {
    const startedAt = performance.now();
    const extraMs = Math.max(0, task.segment.durationMs - this.vadSettings.vadMaxSegmentMs);
    for (let attempt = 1; ; attempt++) {
      try {
        // A service that is only slow gets more time on each attempt.
        return await this.limit(
          task, (this.timeoutMs + extraMs) * (attempt + 1) / 2, '请求', run
        );
      } catch (err) {
        task.signal.throwIfAborted();
        const { temporary, retryAfterMs } = err instanceof RequestError
          ? err : { temporary: true, retryAfterMs: 0 };
        if (!temporary || task.outputStarted) throw err;
        if (attempt >= MIN_ATTEMPTS && performance.now() - startedAt > RETRY_FOR_MS) {
          throw new Error(`${errorMessage(err)}（已重试 ${attempt - 1} 次）`);
        }
        this.callbacks.onStatusDetail?.(`正在重试（第 ${attempt} 次）：${errorMessage(err)}`);
        await this.pause(
          task, retryAfterMs || Math.min(MAX_RETRY_DELAY_MS, 1000 * 2 ** (attempt - 1))
        );
      }
    }
  }

  // Rejects on time even if a transport ignores cancellation or never closes its body.
  private limit<T>(
    task: SegmentTask, ms: number, what: string, run: (signal: AbortSignal) => Promise<T>
  ): Promise<T> {
    const controller = new AbortController();
    return new Promise<T>((resolve, reject) => {
      task.restartTimer = () => {
        clearTimeout(task.timer);
        task.timer = setTimeout(() => {
          const error = new Error(`${what}超过 ${Math.round(ms / 1000)} 秒`);
          reject(error);
          controller.abort(error);
        }, ms);
      };
      task.restartTimer();
      run(AbortSignal.any([task.signal, controller.signal])).then(resolve, reject);
    }).finally(() => clearTimeout(task.timer));
  }

  private pause(task: SegmentTask, ms: number): Promise<void> {
    return new Promise((resolve, reject) => {
      task.timer = setTimeout(resolve, ms);
      task.signal.addEventListener('abort', () => reject(task.signal.reason), { once: true });
    });
  }

  /** For output inside request(): waiting for earlier phrases must not count as a slow request. */
  protected async waitTurn(task: SegmentTask): Promise<void> {
    clearTimeout(task.timer);
    await task.turn;
    task.signal.throwIfAborted();
    task.restartTimer?.();
  }

  protected reportLatency(task: SegmentTask, readyAt: number, playbackDelayMs = 0): void {
    const detail: SegmentLatency = {
      captureMs: task.segment.captureMs,
      requestMs: Math.round(readyAt - task.requestedAt),
      queueMs: Math.round(task.requestedAt - task.enqueuedAt +
        performance.now() - readyAt + playbackDelayMs),
    };
    this.callbacks.onLatency(detail.captureMs + detail.requestMs + detail.queueMs, detail);
  }

  protected async playSpeech(
    task: SegmentTask, text: string, lang: string, audio?: ArrayBuffer
  ): Promise<void> {
    const readyAt = performance.now();
    await task.turn;
    task.signal.throwIfAborted();
    const behindMs = task.requestedAt - task.enqueuedAt + performance.now() - readyAt;
    const delay = await this.limit(task, PLAYBACK_TIMEOUT_MS, '播放等待', async (signal) =>
      audio ? this.callbacks.onEncodedAudioOut(audio, signal)
        : this.callbacks.onBrowserTtsOut(text, lang, signal, behindMs));
    task.signal.throwIfAborted();
    this.reportLatency(task, readyAt, delay ?? 0);
  }
}
