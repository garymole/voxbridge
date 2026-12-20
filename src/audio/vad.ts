import { computeRmsInt16, concatInt16 } from './pcm';

interface VadConfig {
  sampleRate: number;
  threshold: number; // RMS threshold (e.g., 0.015)
  silenceMs: number; // Silence duration to finalize a phrase (e.g., 650ms)
  minSpeechMs: number; // Shorter speech joins the next phrase (e.g., 450ms)
  maxSegmentMs: number; // Hard cap for non-stop speech (e.g., 6500ms)
  preRollMs?: number; // Audio kept prior to speech trigger (default: 300ms)
}

export interface VadSegment {
  pcm: Int16Array;
  sampleRate: number;
  durationMs: number;
  overlapSamples: number; // Leading samples that repeat the end of the previous segment.
  captureMs: number; // Time from first voiced chunk to segmentation, excluding pre-roll.
  reason: 'silence' | 'soft-split' | 'max-duration';
}

/**
 * Energy-based Voice Activity Detector tuned for continuous video streams.
 * Features pre-roll padding (never clips first syllable), silence hangover,
 * soft breath-boundary splitting after 70% max duration, and hard max duration cap.
 */
export class VadSegmenter {
  private readonly cfg: Required<VadConfig>;
  private preRollChunks: Int16Array[] = [];
  private preRollSamples = 0;

  // Speech too short to send alone.
  private held = { chunks: [] as Int16Array[], samples: 0, speech: 0 };
  private overlapSamples = 0;

  private activeChunks: Int16Array[] = [];
  private activeSamples = 0;
  private leadSamples = 0;
  private speechSamples = 0;
  private trailingSilenceSamples = 0;
  private inSpeech = false;

  constructor(config: VadConfig) {
    this.cfg = { preRollMs: 300, ...config };
  }

  push(chunk: Int16Array, precomputedRms?: number): VadSegment | null {
    if (chunk.length === 0) return null;

    const rms = precomputedRms ?? computeRmsInt16(chunk);
    const isVoice = rms >= this.cfg.threshold;
    const preRollMaxSamples = Math.round((this.cfg.preRollMs / 1000) * this.cfg.sampleRate);
    const silenceMaxSamples = Math.round((this.cfg.silenceMs / 1000) * this.cfg.sampleRate);
    const maxSegmentSamples = Math.round((this.cfg.maxSegmentMs / 1000) * this.cfg.sampleRate);
    const softSplitStartSamples = Math.round(maxSegmentSamples * 0.68);
    const softPauseSamples = Math.round(0.16 * this.cfg.sampleRate);

    if (!this.inSpeech) {
      if (isVoice) {
        this.inSpeech = true;
        this.activeChunks = [...this.held.chunks, ...this.preRollChunks, chunk];
        this.leadSamples = this.held.samples + this.preRollSamples;
        this.activeSamples = this.leadSamples + chunk.length;
        this.speechSamples = this.held.speech + chunk.length;
        this.held = { chunks: [], samples: 0, speech: 0 };
        this.trailingSilenceSamples = 0;
        this.preRollChunks = [];
        this.preRollSamples = 0;
      } else {
        this.preRollChunks.push(chunk);
        this.preRollSamples += chunk.length;
        while (this.preRollSamples > preRollMaxSamples && this.preRollChunks.length > 1) {
          const removed = this.preRollChunks.shift();
          if (removed) this.preRollSamples -= removed.length;
          if (!this.held.samples) this.overlapSamples = 0;
        }
      }
      return null;
    }

    // Currently inside a speech segment
    this.activeChunks.push(chunk);
    this.activeSamples += chunk.length;

    if (isVoice) {
      this.speechSamples += chunk.length;
      this.trailingSilenceSamples = 0;
    } else {
      this.trailingSilenceSamples += chunk.length;
    }

    // 1. Standard sentence pause detected
    if (this.trailingSilenceSamples >= silenceMaxSamples) {
      return this.emitActive('silence');
    }

    // 2. Soft split: speaker hasn't paused for a while, cut at a brief breath dip
    if (
      this.activeSamples >= softSplitStartSamples &&
      rms < this.cfg.threshold * 1.3 &&
      this.trailingSilenceSamples >= softPauseSamples
    ) {
      return this.emitActive('soft-split');
    }

    // 3. Hard cap for relentless non-stop speech
    if (this.activeSamples >= maxSegmentSamples) {
      return this.emitActive('max-duration');
    }

    return null;
  }

  reset(): void {
    this.preRollChunks = [];
    this.preRollSamples = 0;
    this.held = { chunks: [], samples: 0, speech: 0 };
    this.overlapSamples = 0;
    this.activeChunks = [];
    this.activeSamples = 0;
    this.speechSamples = 0;
    this.trailingSilenceSamples = 0;
    this.inSpeech = false;
  }

  private emitActive(reason: VadSegment['reason']): VadSegment | null {
    const {
      activeChunks: chunks, activeSamples: totalSamples, speechSamples, leadSamples, overlapSamples,
    } = this;
    this.reset();

    if ((speechSamples / this.cfg.sampleRate) * 1000 < this.cfg.minSpeechMs) {
      this.held = { chunks, samples: totalSamples, speech: speechSamples };
      this.overlapSamples = overlapSamples;
      return null;
    }

    // Retain last chunk as tiny pre-roll on forced split
    const tailChunk = chunks.at(-1);
    if (reason !== 'silence' && tailChunk) {
      this.preRollChunks = [tailChunk];
      this.preRollSamples = this.overlapSamples = tailChunk.length;
    }

    return {
      pcm: concatInt16(chunks),
      sampleRate: this.cfg.sampleRate,
      captureMs: Math.round(((totalSamples - leadSamples) / this.cfg.sampleRate) * 1000),
      durationMs: Math.round((totalSamples / this.cfg.sampleRate) * 1000),
      overlapSamples,
      reason,
    };
  }
}
