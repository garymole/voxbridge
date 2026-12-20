import { clampSample, floatToInt16Sample } from '../audio/pcm';

/**
 * AudioWorkletProcessor that downmixes incoming tab audio to mono,
 * resamples smoothly to the engine's target sample rate (16kHz or 24kHz),
 * computes RMS energy, and posts zero-copy Int16Array PCM chunks.
 *
 * Built as a standalone script (dist/pcm-capture-worklet.js) loaded by
 * the Offscreen Document via audioContext.audioWorklet.addModule().
 */

declare abstract class AudioWorkletProcessor {
  readonly port: MessagePort;
  constructor(options?: AudioWorkletNodeOptions);
  abstract process(
    inputs: Float32Array[][],
    outputs: Float32Array[][],
    parameters: Record<string, Float32Array>
  ): boolean;
}

declare function registerProcessor(
  name: string,
  processorCtor: new (options?: AudioWorkletNodeOptions) => AudioWorkletProcessor
): void;

declare const sampleRate: number;

class PcmCaptureWorklet extends AudioWorkletProcessor {
  private targetSampleRate: number;
  private chunkSamples: number;
  private outBuffer: Int16Array<ArrayBuffer>;
  private outIndex = 0;
  private phase = 0;
  private lpState = 0;
  private monoBuf = new Float32Array(128);
  private sumSq = 0;
  private stopped = false;

  constructor(options?: AudioWorkletNodeOptions) {
    super(options);
    const opts = (options?.processorOptions ?? {}) as {
      targetSampleRate?: number;
      chunkMs?: number;
    };
    this.targetSampleRate = opts.targetSampleRate ?? 16000;
    const chunkMs = opts.chunkMs ?? 100;
    this.chunkSamples = Math.max(
      160,
      Math.round((this.targetSampleRate * chunkMs) / 1000)
    );
    this.outBuffer = new Int16Array(this.chunkSamples);

    // The mixer only ever sends a stop message.
    this.port.onmessage = () => { this.stopped = true; };
  }

  process(inputs: Float32Array[][]): boolean {
    if (this.stopped) return false;

    const input = inputs[0];
    if (!input || input.length === 0) return true;
    const ch0 = input[0];
    if (!ch0 || ch0.length === 0) return true;
    const ch1 = input[1];
    const frameCount = ch0.length;

    const ratio = sampleRate / this.targetSampleRate;
    if (this.monoBuf.length < frameCount) {
      this.monoBuf = new Float32Array(frameCount);
    }
    const mono = this.monoBuf;

    // Downmix to mono + apply gentle 1-pole anti-aliasing lowpass when downsampling
    const lowpass = ratio > 1.05;
    const rc = 1 / (2 * Math.PI * this.targetSampleRate * 0.42);
    const dt = 1 / sampleRate;
    const alpha = dt / (rc + dt);
    for (let i = 0; i < frameCount; i++) {
      const raw = ch1 ? 0.5 * ((ch0[i] ?? 0) + (ch1[i] ?? 0)) : (ch0[i] ?? 0);
      if (lowpass) this.lpState += alpha * (raw - this.lpState);
      mono[i] = lowpass ? this.lpState : raw;
    }

    // Resample via fractional step with linear interpolation, keeping the phase across frames
    while (this.phase < frameCount) {
      const idx = Math.floor(this.phase);
      const s0 = mono[idx] ?? 0;
      const s1 = idx + 1 < frameCount ? (mono[idx + 1] ?? 0) : s0;
      const sample = clampSample(s0 + (s1 - s0) * (this.phase - idx));

      this.sumSq += sample * sample;
      this.outBuffer[this.outIndex++] = floatToInt16Sample(sample);

      if (this.outIndex >= this.chunkSamples) {
        const { buffer } = this.outBuffer;
        const rms = Math.sqrt(this.sumSq / this.chunkSamples);
        this.port.postMessage({ buffer, rms }, [buffer]);
        this.outBuffer = new Int16Array(this.chunkSamples);
        this.outIndex = 0;
        this.sumSq = 0;
      }

      this.phase += ratio;
    }

    this.phase -= frameCount;
    return true;
  }
}

registerProcessor('pcm-capture-worklet', PcmCaptureWorklet);
