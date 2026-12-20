import type { SegmentLatency, SessionPhase } from '../shared/types';

export interface TranscriptUpdate {
  role: 'source' | 'translated';
  delta: string;
  isFinal?: boolean;
}

export interface TranslationEngineCallbacks {
  onPhaseChange: (phase: SessionPhase, errorMessage?: string | null) => void;
  onStatusDetail?: (detail: string) => void;
  onPcmAudioOut: (pcm: Int16Array, sampleRate: number) => number | void;
  onEncodedAudioOut: (audio: ArrayBuffer, signal: AbortSignal) => Promise<number> | void;
  onBrowserTtsOut: (
    text: string, lang: string, signal: AbortSignal, behindMs: number
  ) => Promise<void> | void;
  onTranscriptUpdate: (update: TranscriptUpdate) => void;
  onLatency: (latencyMs: number, detail?: SegmentLatency) => void;
  onDiscardDraft?: () => void;
  onSegmentCompleted: () => void;
  /** Captured speech that could not be translated or spoken. */
  onSegmentSkipped?: (durationMs: number) => void;
  /** The model answered without a translation: music, noise, or an omission. */
  onSegmentEmpty?: () => void;
}

export interface TranslationEngine {
  readonly captureSampleRate: number;
  readonly chunkMs: number;
  start(): Promise<void>;
  pushAudio(pcm: Int16Array, rms: number): void;
  stop(): Promise<void>;
  clearQueue?(): void;
}
