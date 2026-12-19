import { VadSegmenter, type VadSegment } from '../audio/vad';
import type { OpenRouterAudioConfig, SegmentLatency } from '../shared/types';
import type { TranslationEngine, TranslationEngineCallbacks } from './types';

type VadSettings = Pick<OpenRouterAudioConfig,
  'vadThreshold' | 'vadSilenceMs' | 'vadMinSpeechMs' | 'vadMaxSegmentMs'>;

export interface SegmentTask {
  segment: VadSegment;
  enqueuedAt: number;
  requestedAt: number;
  signal: AbortSignal;
  turn: Promise<void>;
}

interface Job extends SegmentTask {
  controller: AbortController;
  release: () => void;
  timer?: ReturnType<typeof setTimeout>;
}

const MAX_WAITING = 4;
const MAX_WAIT_MS = 8000;
const MAX_IN_FLIGHT = 2;

// A response may be read concurrently, but only the first job can send output.
// A later job holds its slot while waiting for its turn, bounding reordered data.
export abstract class SegmentedEngine implements TranslationEngine {
  readonly captureSampleRate = 16000;
  readonly chunkMs = 100;
  private readonly vad: VadSegmenter;
  private readonly waiting: Job[] = [];
  private readonly active: Job[] = [];
  private running = false;

  constructor(
    config: VadSettings,
    protected readonly callbacks: TranslationEngineCallbacks,
    private readonly label: string,
    private readonly timeoutMs: number
  ) {
    this.vad = new VadSegmenter({
      sampleRate: this.captureSampleRate,
      threshold: config.vadThreshold,
      silenceMs: config.vadSilenceMs,
      minSpeechMs: config.vadMinSpeechMs,
      maxSegmentMs: config.vadMaxSegmentMs,
      preRollMs: 300,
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
    if (this.waiting.length >= MAX_WAITING) this.waiting.shift();
    const controller = new AbortController();
    let release!: () => void;
    const turn = new Promise<void>((resolve) => { release = resolve; });
    this.waiting.push({
      segment, enqueuedAt: performance.now(), requestedAt: 0,
      controller, signal: controller.signal, turn, release,
    });
    this.pump();
  }

  private pump(): void {
    while (this.running && this.active.length < MAX_IN_FLIGHT && this.waiting.length) {
      const job = this.waiting.shift()!;
      job.requestedAt = performance.now();
      if (job.requestedAt - job.enqueuedAt > MAX_WAIT_MS) continue;
      this.active.push(job);
      if (this.active[0] === job) job.release();
      // Free the slot even if a transport ignores cancellation or never closes its body.
      job.timer = setTimeout(() => {
        this.finish(job, new Error(`请求超过 ${this.timeoutMs / 1000} 秒，已跳过该片段`));
      }, this.timeoutMs);
      this.processSegment(job).then(
        () => this.finish(job),
        (err) => this.finish(job, err instanceof Error ? err : new Error(String(err)))
      );
    }
  }

  private finish(job: Job, error?: Error): void {
    const index = this.active.indexOf(job);
    if (index < 0) return; // Cleared, timed out, or stopped.
    clearTimeout(job.timer);
    this.active.splice(index, 1);
    if (error) {
      job.controller.abort();
      if (index === 0) this.callbacks.onDiscardDraft?.();
      this.callbacks.onStatusDetail?.('');
      this.callbacks.onPhaseChange('error', `${this.label}：${error.message}`);
    }
    job.release();
    this.active[0]?.release();
    this.pump();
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
    if (audio) {
      if (!audio.byteLength) throw new Error('语音合成返回了空音频');
      const delay = await this.callbacks.onEncodedAudioOut(audio, task.signal);
      task.signal.throwIfAborted();
      this.reportLatency(task, readyAt, delay ?? 0);
    } else {
      await this.callbacks.onBrowserTtsOut(text, lang, task.signal);
      task.signal.throwIfAborted();
      this.reportLatency(task, readyAt);
    }
  }
}
