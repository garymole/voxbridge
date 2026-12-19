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
  private outBuffer: Int16Array;
  private outIndex = 0;
  private phase = 0;
  private lastSample = 0;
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

    this.port.onmessage = (event: MessageEvent) => {
      const msg = event.data as { type?: string };
      if (msg?.type === 'stop') {
        this.stopped = true;
      }
    };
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
    if (ratio > 1.05) {
      const cutoffHz = this.targetSampleRate * 0.42;
      const rc = 1 / (2 * Math.PI * cutoffHz);
      const dt = 1 / sampleRate;
      const alpha = dt / (rc + dt);
      for (let i = 0; i < frameCount; i++) {
        const raw = ch1
          ? 0.5 * ((ch0[i] ?? 0) + (ch1[i] ?? 0))
          : (ch0[i] ?? 0);
        this.lpState += alpha * (raw - this.lpState);
        mono[i] = this.lpState;
      }
    } else {
      for (let i = 0; i < frameCount; i++) {
        mono[i] = ch1
          ? 0.5 * ((ch0[i] ?? 0) + (ch1[i] ?? 0))
          : (ch0[i] ?? 0);
      }
    }

    // Resample via fractional step with linear interpolation across frame boundaries
    while (this.phase < frameCount) {
      const idx = Math.floor(this.phase);
      const frac = this.phase - idx;

      const s0 = idx < 0 ? this.lastSample : (mono[idx] ?? 0);
      const nextIdx = idx + 1;
      const s1 = nextIdx < frameCount ? (mono[nextIdx] ?? 0) : s0;

      let sample = s0 + (s1 - s0) * frac;
      if (sample > 1) sample = 1;
      else if (sample < -1) sample = -1;

      this.sumSq += sample * sample;
      this.outBuffer[this.outIndex++] =
        sample < 0 ? Math.round(sample * 0x8000) : Math.round(sample * 0x7fff);

      if (this.outIndex >= this.chunkSamples) {
        const rms = Math.sqrt(this.sumSq / this.chunkSamples);
        const payload = this.outBuffer;
        this.port.postMessage(
          {
            type: 'pcm',
            buffer: payload.buffer,
            rms,
            sampleRate: this.targetSampleRate,
          },
          [payload.buffer]
        );
        this.outBuffer = new Int16Array(this.chunkSamples);
        this.outIndex = 0;
        this.sumSq = 0;
      }

      this.phase += ratio;
    }

    this.phase -= frameCount;
    this.lastSample = mono[frameCount - 1] ?? 0;

    return true;
  }
}

registerProcessor('pcm-capture-worklet', PcmCaptureWorklet);
