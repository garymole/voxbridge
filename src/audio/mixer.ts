import { computeRmsFloat32, int16ToFloat32, rmsToMeterLevel } from './pcm';
import {
  clampStretchRate,
  isUnityRate,
  StreamingTimeStretcher,
  timeStretchAudio,
} from './time-stretch';
import type { AudioMixerConfig } from '../shared/types';

interface AudioMixerCallbacks {
  onPcmChunk: (pcm: Int16Array, rms: number) => void;
  onTelemetry: (telemetry: {
    inputLevel: number;
    inputDb: number;
    outputLevel: number;
    isDubbing: boolean;
    queuedAudioMs: number;
    audioCtxState: AudioContextState;
    capturedChunks: number;
  }) => void;
  onStreamEnded: () => void;
  onAudioError?: (message: string) => void;
}

const TURN_GAP_SEC = 0.6;
const MAX_CATCH_UP_RATE = 1.8;

/**
 * Controls captured tab audio routing, AudioWorklet PCM extraction,
 * gapless streaming dubbing playback, adaptive catch-up speed,
 * and broadcast-style Smart Auto-Ducking of the original video audio.
 */
export class DubbingAudioMixer {
  private audioCtx: AudioContext | null = null;
  private mediaStream: MediaStream | null = null;
  private sourceNode: MediaStreamAudioSourceNode | null = null;
  private inputAnalyser: AnalyserNode | null = null;
  private originalGain: GainNode | null = null;
  private dubGain: GainNode | null = null;
  private limiter: DynamicsCompressorNode | null = null;
  private outputAnalyser: AnalyserNode | null = null;
  private workletNode: AudioWorkletNode | null = null;

  private config: AudioMixerConfig;
  private readonly callbacks: AudioMixerCallbacks;

  // Streaming playback scheduler state
  private nextPlayTime = 0;
  private lastEnqueueAt = -Infinity;
  private turnBacklogSec = 0;
  private activeSources = new Set<AudioBufferSourceNode>();
  private pcmStretcher: StreamingTimeStretcher | null = null;
  private pcmFlushTimer: number | null = null;
  private lastPcmRate = 1;
  private browserSpeechActive = false;
  private queueVersion = 0;
  private isDubbing = false;
  private duckReleaseTimer: number | null = null;
  private telemetryTimer: number | null = null;
  private latestInputRms = 0;
  private capturedChunks = 0;
  private timeDomain = new Float32Array(256);
  private disposed = false;

  constructor(config: AudioMixerConfig, callbacks: AudioMixerCallbacks) {
    this.config = { ...config };
    this.callbacks = callbacks;
  }

  async start(
    streamId: string,
    captureSampleRate: number,
    chunkMs = 100
  ): Promise<void> {
    this.disposed = false;

    const stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        mandatory: {
          chromeMediaSource: 'tab',
          chromeMediaSourceId: streamId,
        },
      } as unknown as MediaTrackConstraints,
      video: false,
    });

    this.mediaStream = stream;

    const audioTrack = stream.getAudioTracks()[0];
    if (audioTrack) {
      audioTrack.onended = () => {
        if (!this.disposed) {
          this.callbacks.onStreamEnded();
        }
      };
    }

    const audioCtx = new AudioContext();
    this.audioCtx = audioCtx;
    if (audioCtx.state === 'suspended') {
      await audioCtx.resume();
    }

    // 1. Original tab audio path -> originalGain -> destination (restores audible tab audio with ducking!)
    const sourceNode = audioCtx.createMediaStreamSource(stream);
    const inputAnalyser = audioCtx.createAnalyser();
    inputAnalyser.fftSize = 256;
    sourceNode.connect(inputAnalyser);

    const originalGain = audioCtx.createGain();
    originalGain.gain.value = this.config.originalVolume;
    sourceNode.connect(originalGain);
    originalGain.connect(audioCtx.destination);

    // 2. Dubbing output path -> dubGain -> soft limiter -> analyser -> destination
    const dubGain = audioCtx.createGain();
    dubGain.gain.value = this.config.dubVolume;

    const limiter = audioCtx.createDynamicsCompressor();
    limiter.threshold.value = -3;
    limiter.knee.value = 12;
    limiter.ratio.value = 8;
    limiter.attack.value = 0.003;
    limiter.release.value = 0.12;

    const outputAnalyser = audioCtx.createAnalyser();
    outputAnalyser.fftSize = 256;

    dubGain.connect(limiter);
    limiter.connect(outputAnalyser);
    outputAnalyser.connect(audioCtx.destination);

    // 3. Isolated PCM capture tap BEFORE mixing dubbing (zero echo feedback!)
    // Worklet emits silence on outputs[0] so connecting directly to destination
    // ensures Chromium always renders the node without any 0-gain branch pruning.
    const workletUrl = chrome.runtime.getURL('pcm-capture-worklet.js');
    await audioCtx.audioWorklet.addModule(workletUrl);

    const workletNode = new AudioWorkletNode(audioCtx, 'pcm-capture-worklet', {
      numberOfInputs: 1,
      numberOfOutputs: 1,
      outputChannelCount: [1],
      processorOptions: {
        targetSampleRate: captureSampleRate,
        chunkMs,
      },
    });

    workletNode.onprocessorerror = (ev) => {
      console.error('[VoxBridge] AudioWorklet processor error:', ev);
      this.callbacks.onAudioError?.('音频采集 Worklet 运行异常');
    };

    sourceNode.connect(workletNode);
    workletNode.connect(audioCtx.destination);

    this.capturedChunks = 0;
    this.latestInputRms = 0;

    workletNode.port.onmessage = ({ data }: MessageEvent<{ buffer: ArrayBuffer; rms: number }>) => {
      if (this.disposed) return;
      this.capturedChunks += 1;
      this.latestInputRms = data.rms;
      this.callbacks.onPcmChunk(new Int16Array(data.buffer), data.rms);
    };

    this.sourceNode = sourceNode;
    this.inputAnalyser = inputAnalyser;
    this.originalGain = originalGain;
    this.dubGain = dubGain;
    this.limiter = limiter;
    this.outputAnalyser = outputAnalyser;
    this.workletNode = workletNode;

    this.telemetryTimer = window.setInterval(() => {
      this.emitTelemetry();
    }, 150);
  }

  updateConfig(next: AudioMixerConfig): void {
    this.config = { ...next };
    if (!this.audioCtx || this.disposed) return;
    this.dubGain?.gain.setTargetAtTime(this.config.dubVolume, this.audioCtx.currentTime, 0.04);
    this.applyOriginalGain();
  }

  /**
   * Queues a raw little-endian 16-bit mono PCM chunk (e.g., 24kHz from Gemini/OpenAI Realtime)
   * onto the gapless Web Audio timeline with pitch-preserving time-stretching.
   */
  enqueuePcm16(pcm: Int16Array, sampleRate: number): number | void {
    if (!this.audioCtx || !this.dubGain || this.disposed || pcm.length === 0) {
      return;
    }

    this.cancelPcmFlushTimer();
    const now = this.audioCtx.currentTime;
    if (now - this.lastEnqueueAt > TURN_GAP_SEC) this.startTurn(now);
    this.lastEnqueueAt = now;

    if (this.pcmStretcher && this.pcmStretcher.sampleRate !== sampleRate) {
      this.flushPcmStretcher();
      this.pcmStretcher = null;
    }

    const startAt = this.computeStartAt(now);
    const effectiveRate = this.computeEffectiveRate(startAt - now, this.turnBacklogSec);
    const floatData = int16ToFloat32(pcm);

    if (isUnityRate(effectiveRate)) {
      this.flushPcmStretcher();
      const playAt = this.computeStartAt(now);
      this.scheduleFloatChannels([floatData], sampleRate, playAt);
      return Math.round((playAt - now) * 1000);
    }

    this.pcmStretcher ??= new StreamingTimeStretcher(sampleRate, 1);
    this.lastPcmRate = effectiveRate;
    const stretched = this.pcmStretcher.process([floatData], effectiveRate);
    this.scheduleFloatChannels(stretched, sampleRate, startAt);
    this.schedulePcmFlush();
    return Math.round((startAt - now) * 1000);
  }

  /**
   * Decodes and queues an encoded audio payload (MP3/WAV/Opus from OpenAI TTS)
   * with pitch-preserving time-stretching.
   */
  async enqueueEncodedAudio(encoded: ArrayBuffer, signal: AbortSignal): Promise<number> {
    if (!this.audioCtx || !this.dubGain || this.disposed) throw new Error('音频引擎未就绪');
    const version = this.queueVersion;
    const decoded = await this.audioCtx.decodeAudioData(encoded.slice(0));
    signal.throwIfAborted();
    if (version !== this.queueVersion || this.disposed) throw new DOMException('已清空', 'AbortError');
    if (!decoded.getChannelData(0).some((value) => value !== 0)) throw new Error('语音合成返回静音');

    this.cancelPcmFlushTimer();
    const now = this.audioCtx.currentTime;
    this.startTurn(now);

    const startAt = this.computeStartAt(now);
    const effectiveRate = this.computeEffectiveRate(startAt - now, this.turnBacklogSec);

    if (isUnityRate(effectiveRate)) {
      this.scheduleReadyBuffer(decoded, startAt);
      return Math.round((startAt - now) * 1000);
    }

    const channels = Array.from({ length: decoded.numberOfChannels || 1 }, (_, c) =>
      decoded.getChannelData(c)
    );
    const stretched = timeStretchAudio(channels, decoded.sampleRate, effectiveRate);
    this.scheduleFloatChannels(stretched, decoded.sampleRate, startAt);
    return Math.round((startAt - now) * 1000);
  }

  // Wait for actual speech onset so blocked/failed voices do not count as success.
  async speakBrowserTts(
    text: string, lang: string, signal: AbortSignal, behindMs: number
  ): Promise<void> {
    if (this.disposed || !text.trim() || typeof speechSynthesis === 'undefined') {
      throw new Error('浏览器语音不可用，请切换配音模式');
    }
    signal.throwIfAborted();
    const version = this.queueVersion;
    const utterance = new SpeechSynthesisUtterance(text.trim());
    utterance.lang = lang;
    utterance.rate = this.computeEffectiveRate(behindMs / 1000, behindMs / 1000);
    utterance.volume = Math.min(1, Math.max(0, this.config.dubVolume));

    await new Promise<void>((resolve, reject) => {
      const abort = () => {
        reject(signal.reason);
        if (version === this.queueVersion) speechSynthesis.cancel();
      };
      signal.addEventListener('abort', abort, { once: true });
      utterance.onstart = () => {
        signal.removeEventListener('abort', abort);
        if (version !== this.queueVersion || signal.aborted) return;
        this.browserSpeechActive = true;
        this.refreshDubbingState();
        resolve();
      };
      const handleEnd = () => {
        signal.removeEventListener('abort', abort);
        if (version !== this.queueVersion) return;
        if (!speechSynthesis.speaking && !speechSynthesis.pending) {
          this.browserSpeechActive = false;
          this.refreshDubbingState();
        }
      };
      utterance.onend = handleEnd;
      utterance.onerror = (event) => {
        handleEnd();
        reject(new Error(`浏览器朗读失败（${event.error}），请检查系统语音或切换配音模式`));
      };
      speechSynthesis.speak(utterance);
    });
  }

  getQueuedAudioMs(): number {
    if (!this.audioCtx) return 0;
    const remainingSec = Math.max(0, this.nextPlayTime - this.audioCtx.currentTime);
    return Math.round(remainingSec * 1000);
  }

  clearQueue(): void {
    this.queueVersion++;
    this.cancelPcmFlushTimer();
    this.pcmStretcher?.reset();
    for (const source of this.activeSources) {
      try {
        source.stop();
        source.disconnect();
      } catch {
        // Ignore already-stopped nodes
      }
    }
    this.activeSources.clear();
    this.nextPlayTime = this.audioCtx?.currentTime ?? 0;
    if (typeof speechSynthesis !== 'undefined') {
      speechSynthesis.cancel();
    }
    this.browserSpeechActive = false;
    this.refreshDubbingState(true);
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    this.clearQueue();
    this.pcmStretcher = null;

    if (this.telemetryTimer !== null) {
      clearInterval(this.telemetryTimer);
      this.telemetryTimer = null;
    }

    this.workletNode?.port.postMessage({ type: 'stop' });
    for (const node of [
      this.workletNode,
      this.sourceNode,
      this.inputAnalyser,
      this.originalGain,
      this.dubGain,
      this.limiter,
      this.outputAnalyser,
    ]) {
      node?.disconnect();
    }
    for (const track of this.mediaStream?.getTracks() ?? []) track.stop();
    this.mediaStream = null;

    await this.audioCtx?.close().catch(() => {});
    this.audioCtx = null;
  }

  private startTurn(now: number): void {
    this.flushPcmStretcher();
    this.turnBacklogSec = Math.max(0, this.nextPlayTime - now);
  }

  private computeStartAt(now: number): number {
    return this.nextPlayTime <= now + 0.01 ? now + 0.06 : this.nextPlayTime;
  }

  // Catches up by speaking faster and never by skipping. Live engines deliver a long turn in
  // one burst, so only the backlog from before the turn may raise the rate past 1.4.
  private computeEffectiveRate(backlogSec: number, turnBacklogSec: number): number {
    let effectiveRate = clampStretchRate(this.config.speechRate);
    if (!this.config.autoCatchUp) return effectiveRate;
    if (backlogSec > 5.5) {
      effectiveRate = Math.max(effectiveRate, Math.min(1.4, effectiveRate + 0.22));
    } else if (backlogSec > 3.0) {
      effectiveRate = Math.max(effectiveRate, Math.min(1.28, effectiveRate + 0.12));
    }
    const boost = Math.max(0, turnBacklogSec - 5.5) * 0.035;
    return Math.max(effectiveRate, Math.min(MAX_CATCH_UP_RATE, effectiveRate + boost));
  }

  private cancelPcmFlushTimer(): void {
    if (this.pcmFlushTimer !== null) {
      clearTimeout(this.pcmFlushTimer);
      this.pcmFlushTimer = null;
    }
  }

  private schedulePcmFlush(): void {
    this.cancelPcmFlushTimer();
    if (!this.audioCtx || this.disposed || !this.pcmStretcher?.hasPending()) return;
    // Flush the lookahead tail before queued audio finishes, while tolerating
    // brief network jitter between consecutive streaming chunks.
    const leadMs = Math.max(0, (this.nextPlayTime - this.audioCtx.currentTime) * 1000);
    const delayMs = Math.max(25, Math.min(180, Math.round(leadMs - 30)));
    this.pcmFlushTimer = window.setTimeout(() => {
      this.pcmFlushTimer = null;
      this.flushPcmStretcher();
    }, delayMs);
  }

  private flushPcmStretcher(): void {
    this.cancelPcmFlushTimer();
    if (!this.audioCtx || !this.dubGain || this.disposed || !this.pcmStretcher?.hasPending()) {
      return;
    }
    const tail = this.pcmStretcher.flush(this.lastPcmRate);
    const now = this.audioCtx.currentTime;
    const startAt = this.nextPlayTime > now ? this.nextPlayTime : now + 0.02;
    this.scheduleFloatChannels(tail, this.pcmStretcher.sampleRate, startAt);
  }

  private scheduleFloatChannels(
    channels: Float32Array[],
    sampleRate: number,
    startAt: number
  ): void {
    if (!this.audioCtx) throw new Error('音频引擎未就绪');
    const length = channels[0]?.length ?? 0;
    if (length === 0) return;
    const buffer = this.audioCtx.createBuffer(channels.length, length, sampleRate);
    channels.forEach((samples, c) => buffer.getChannelData(c).set(samples));
    this.scheduleReadyBuffer(buffer, startAt);
  }

  private scheduleReadyBuffer(buffer: AudioBuffer, startAt: number): void {
    if (!this.audioCtx || !this.dubGain) throw new Error('音频引擎未就绪');

    const source = this.audioCtx.createBufferSource();
    source.buffer = buffer;
    source.playbackRate.value = 1;
    source.connect(this.dubGain);

    this.activeSources.add(source);
    source.onended = () => {
      this.activeSources.delete(source);
      source.disconnect();
      this.refreshDubbingState();
    };

    source.start(startAt);
    this.nextPlayTime = startAt + buffer.duration;
    this.refreshDubbingState();
  }

  private refreshDubbingState(immediateRelease = false): void {
    const active = this.activeSources.size > 0 || this.browserSpeechActive;
    if (active || immediateRelease) {
      if (this.duckReleaseTimer !== null) clearTimeout(this.duckReleaseTimer);
      this.duckReleaseTimer = null;
      this.setDubbing(active);
    } else if (this.isDubbing && this.duckReleaseTimer === null) {
      // Short release hold prevents volume pumping between consecutive sentences
      this.duckReleaseTimer = window.setTimeout(() => {
        this.duckReleaseTimer = null;
        this.setDubbing(false);
      }, 320);
    }
  }

  private setDubbing(active: boolean): void {
    if (this.isDubbing === active) return;
    this.isDubbing = active;
    this.applyOriginalGain();
  }

  private applyOriginalGain(): void {
    if (!this.audioCtx || !this.originalGain) return;
    const { originalVolume, duckedOriginalVolume, autoDucking } = this.config;
    const targetGain = this.isDubbing && autoDucking
      ? Math.min(originalVolume, duckedOriginalVolume)
      : originalVolume;
    const timeConstant = this.isDubbing ? 0.045 : 0.16;
    this.originalGain.gain.setTargetAtTime(targetGain, this.audioCtx.currentTime, timeConstant);
  }

  private analyserRms(analyser: AnalyserNode): number {
    analyser.getFloatTimeDomainData(this.timeDomain);
    return computeRmsFloat32(this.timeDomain);
  }

  private emitTelemetry(): void {
    if (this.disposed || !this.audioCtx) return;

    if (this.audioCtx.state === 'suspended') {
      void this.audioCtx.resume().catch(() => {});
    }

    const analyserRms = this.inputAnalyser ? this.analyserRms(this.inputAnalyser) : 0;
    const input = rmsToMeterLevel(Math.max(this.latestInputRms, analyserRms));

    let outputLevel = 0;
    if (this.outputAnalyser && this.activeSources.size > 0) {
      outputLevel = rmsToMeterLevel(this.analyserRms(this.outputAnalyser)).level;
    } else if (this.browserSpeechActive) {
      outputLevel = 0.65;
    }

    this.callbacks.onTelemetry({
      inputLevel: input.level,
      inputDb: input.db,
      outputLevel,
      isDubbing: this.isDubbing,
      queuedAudioMs: this.getQueuedAudioMs(),
      audioCtxState: this.audioCtx.state,
      capturedChunks: this.capturedChunks,
    });
  }
}
