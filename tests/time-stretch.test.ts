import { describe, expect, it } from 'vitest';
import {
  clampStretchRate,
  isUnityRate,
  StreamingTimeStretcher,
  timeStretchAudio,
} from '../src/audio/time-stretch';

function makeHarmonicVoice(sr: number, durationSec: number, f0: number): Float32Array {
  const out = new Float32Array(Math.round(sr * durationSec));
  for (let i = 0; i < out.length; i++) {
    const t = i / sr;
    const env = 0.7 + 0.25 * Math.sin(2 * Math.PI * 2.5 * t);
    out[i] =
      env *
      (0.5 * Math.sin(2 * Math.PI * f0 * t) +
        0.25 * Math.sin(2 * Math.PI * 2 * f0 * t + 0.4) +
        0.15 * Math.sin(2 * Math.PI * 3 * f0 * t + 1.1));
  }
  return out;
}

function peakFrequencyHz(
  samples: Float32Array,
  sr: number,
  minHz: number,
  maxHz: number,
  stepHz = 0.5
): number {
  const n = samples.length;
  let bestFreq = minHz;
  let bestMag = -1;
  for (let f = minHz; f <= maxHz; f += stepHz) {
    let re = 0;
    let im = 0;
    const w = (2 * Math.PI * f) / sr;
    for (let i = 0; i < n; i++) {
      const win = 0.5 * (1 - Math.cos((2 * Math.PI * i) / (n - 1)));
      const s = samples[i]! * win;
      re += s * Math.cos(w * i);
      im -= s * Math.sin(w * i);
    }
    const mag = Math.hypot(re, im);
    if (mag > bestMag) {
      bestMag = mag;
      bestFreq = f;
    }
  }
  return bestFreq;
}

function maxSampleJump(samples: Float32Array): number {
  let max = 0;
  for (let i = 1; i < samples.length; i++) {
    const diff = Math.abs(samples[i]! - samples[i - 1]!);
    if (diff > max) max = diff;
  }
  return max;
}

function concatFloat32(chunks: Float32Array[]): Float32Array {
  const total = chunks.reduce((sum, c) => sum + c.length, 0);
  const out = new Float32Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

function medianVoicedF0(samples: Float32Array, sr: number): number {
  const frameLen = Math.round(sr * 0.04);
  const hop = Math.round(sr * 0.015);
  const minLag = Math.floor(sr / 420);
  const maxLag = Math.ceil(sr / 65);
  const f0s: number[] = [];

  for (let start = 0; start + frameLen <= samples.length; start += hop) {
    const frame = samples.subarray(start, start + frameLen);
    let energy = 0;
    for (let i = 0; i < frameLen; i++) energy += frame[i]! * frame[i]!;
    if (Math.sqrt(energy / frameLen) < 0.03) continue;

    let bestLag = -1;
    let bestCorr = 0;
    for (let lag = minLag; lag <= maxLag && lag < frameLen - 10; lag++) {
      let dot = 0;
      let e1 = 0;
      let e2 = 0;
      const len = frameLen - lag;
      for (let i = 0; i < len; i++) {
        const a = frame[i]!;
        const b = frame[i + lag]!;
        dot += a * b;
        e1 += a * a;
        e2 += b * b;
      }
      const corr = dot / (Math.sqrt(e1 * e2) + 1e-12);
      if (corr > bestCorr) {
        bestCorr = corr;
        bestLag = lag;
      }
    }
    if (bestCorr > 0.75 && bestLag > 0) {
      f0s.push(sr / bestLag);
    }
  }
  f0s.sort((a, b) => a - b);
  return f0s[Math.floor(f0s.length / 2)] ?? 0;
}

describe('WSOLA pitch-preserving time stretcher', () => {
  it('returns the input untouched at 1.0x and clamps invalid rates', () => {
    const input = makeHarmonicVoice(24000, 0.2, 180);
    const [out] = timeStretchAudio([input], 24000, 1.0);
    expect(out).toBe(input);
    expect(isUnityRate(1.0)).toBe(true);
    expect(isUnityRate(1.0005)).toBe(true);
    expect(isUnityRate(1.08)).toBe(false);
    expect(clampStretchRate(Number.NaN)).toBe(1);
    expect(clampStretchRate(0.1)).toBe(0.5);
    expect(clampStretchRate(5)).toBe(2);
  });

  it.each([
    [85, 0.8],
    [85, 1.3],
    [140, 1.08],
    [140, 1.5],
    [220, 0.8],
    [220, 1.28],
    [320, 1.4],
  ])('preserves %i Hz voice pitch and scales duration at %sx without clicks', (f0, rate) => {
    const sr = 24000;
    const input = makeHarmonicVoice(sr, 1.0, f0);
    const [out] = timeStretchAudio([input], sr, rate);

    const detectedF0 = peakFrequencyHz(out!, sr, f0 * 0.65, f0 * 1.65);
    expect(Math.abs(detectedF0 - f0) / f0).toBeLessThan(0.01);

    const durationRatio = input.length / out!.length;
    expect(durationRatio).toBeGreaterThan(rate * 0.94);
    expect(durationRatio).toBeLessThan(rate * 1.06);

    // No splice clicks or clipping
    expect(maxSampleJump(out!)).toBeLessThanOrEqual(maxSampleJump(input) * 1.15);
  });

  it('preserves gliding tonal pitch contour (rising and falling tones) at 1.4x', () => {
    const sr = 24000;
    const len = Math.round(sr * 0.6);
    const rising = new Float32Array(len);
    let phase = 0;
    for (let i = 0; i < len; i++) {
      const f = 140 + (260 - 140) * (i / len);
      phase += (2 * Math.PI * f) / sr;
      rising[i] = 0.55 * Math.sin(phase) + 0.25 * Math.sin(2 * phase);
    }

    const [out] = timeStretchAudio([rising], sr, 1.4);
    const win = Math.round(sr * 0.04);
    const early = peakFrequencyHz(out!.subarray(Math.round(out!.length * 0.15), Math.round(out!.length * 0.15) + win), sr, 100, 320, 1);
    const late = peakFrequencyHz(out!.subarray(Math.round(out!.length * 0.78), Math.round(out!.length * 0.78) + win), sr, 100, 320, 1);
    expect(early).toBeGreaterThan(150);
    expect(early).toBeLessThan(180);
    expect(late).toBeGreaterThan(225);
    expect(late).toBeLessThan(260);
    expect(maxSampleJump(out!)).toBeLessThanOrEqual(maxSampleJump(rising) * 1.15);
  });

  it('preserves median pitch and energy on a multi-syllable speech-like utterance', () => {
    const sr = 16000;
    const speech = new Float32Array(sr * 2);
    // Two voiced syllables (180 Hz & 165 Hz with formants) separated by a consonant pause
    let phase = 0;
    for (let i = 0; i < speech.length; i++) {
      const t = i / sr;
      let env = 0;
      let f0 = 180;
      if (t >= 0.08 && t < 0.85) {
        env = Math.sin((Math.PI * (t - 0.08)) / 0.77);
        f0 = 180 + 15 * Math.sin(2 * Math.PI * 1.5 * t);
      } else if (t >= 1.05 && t < 1.88) {
        env = Math.sin((Math.PI * (t - 1.05)) / 0.83);
        f0 = 165 - 10 * Math.sin(2 * Math.PI * 1.2 * t);
      }
      phase += (2 * Math.PI * f0) / sr;
      speech[i] =
        env *
        (0.45 * Math.sin(phase) +
          0.25 * Math.sin(2 * phase + 0.3) +
          0.14 * Math.sin(3 * phase + 0.9) +
          0.08 * Math.sin(4 * phase + 1.4));
    }

    const originalF0 = medianVoicedF0(speech, sr);
    expect(originalF0).toBeGreaterThan(150);

    for (const rate of [0.8, 1.08, 1.3, 1.5]) {
      const [out] = timeStretchAudio([speech], sr, rate);
      const stretchedF0 = medianVoicedF0(out!, sr);
      expect(Math.abs(stretchedF0 - originalF0) / originalF0).toBeLessThan(0.03);
      expect(speech.length / out!.length).toBeCloseTo(rate, 1);
      expect(maxSampleJump(out!)).toBeLessThanOrEqual(maxSampleJump(speech) * 1.15);
    }
  });

  it.each([240, 480, 960, 2400])(
    'streams seamlessly across %i-sample chunks with dynamic catch-up rates and flush',
    (chunkSize) => {
      const sr = 24000;
      const input = makeHarmonicVoice(sr, 1.2, 185);
      const stretcher = new StreamingTimeStretcher(sr, 1);
      const parts: Float32Array[] = [];

      for (let i = 0; i < input.length; i += chunkSize) {
        const progress = i / input.length;
        const rate = progress < 0.33 ? 1.08 : progress < 0.66 ? 1.28 : 1.4;
        const [chunk] = stretcher.process(
          [input.subarray(i, Math.min(input.length, i + chunkSize))],
          rate
        );
        if (chunk!.length > 0) parts.push(chunk!);
      }
      expect(stretcher.hasPending()).toBe(true);
      const [tail] = stretcher.flush(1.4);
      expect(stretcher.hasPending()).toBe(false);
      if (tail!.length > 0) parts.push(tail!);

      const out = concatFloat32(parts);
      const avgRate = 3 / (1 / 1.08 + 1 / 1.28 + 1 / 1.4);
      expect(input.length / out.length).toBeGreaterThan(avgRate * 0.94);
      expect(input.length / out.length).toBeLessThan(avgRate * 1.06);
      expect(Math.abs(peakFrequencyHz(out, sr, 130, 280) - 185)).toBeLessThan(2);
      expect(maxSampleJump(out)).toBeLessThanOrEqual(maxSampleJump(input) * 1.15);
    }
  );

  it('keeps stereo channels phase-locked when stretching encoded stereo audio', () => {
    const sr = 48000;
    const n = Math.round(sr * 0.8);
    const left = new Float32Array(n);
    const right = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      const angle = (2 * Math.PI * 200 * i) / sr;
      left[i] = 0.6 * Math.sin(angle);
      right[i] = 0.6 * Math.cos(angle); // exact 90-degree quadrature
    }

    const [outL, outR] = timeStretchAudio([left, right], sr, 1.35);
    expect(outL!.length).toBe(outR!.length);
    // In exact 90-degree phase lock, L*R averages to 0 while L^2 + R^2 stays constant (~0.36)
    let dot = 0;
    let energyL = 0;
    let energyR = 0;
    for (let i = 0; i < outL!.length; i++) {
      dot += outL![i]! * outR![i]!;
      energyL += outL![i]! * outL![i]!;
      energyR += outR![i]! * outR![i]!;
    }
    const crossCorr = Math.abs(dot) / Math.sqrt(energyL * energyR);
    expect(crossCorr).toBeLessThan(0.05);
    expect(Math.abs(peakFrequencyHz(outL!, sr, 150, 280) - 200)).toBeLessThan(2);
  });

  it('handles silence, tiny fragments, high-frequency tones, and reset safely', () => {
    const sr = 24000;

    // Pure silence scales cleanly without NaN
    const silence = new Float32Array(sr * 0.5);
    const [silentOut] = timeStretchAudio([silence], sr, 1.3);
    expect(silentOut!.every((v) => v === 0)).toBe(true);
    expect(silence.length / silentOut!.length).toBeCloseTo(1.3, 1);

    // Fragment shorter than one WSOLA window flushes verbatim
    const tiny = new Float32Array([0.1, -0.2, 0.3, -0.4]);
    const st = new StreamingTimeStretcher(sr, 1);
    expect(st.process([tiny], 1.2)[0]!.length).toBe(0);
    expect(st.hasPending()).toBe(true);
    expect(Array.from(st.flush(1.2)[0]!)).toEqual(Array.from(tiny));
    expect(st.hasPending()).toBe(false);

    // reset() discards pending audio
    st.process([tiny], 1.2);
    expect(st.hasPending()).toBe(true);
    st.reset();
    expect(st.hasPending()).toBe(false);
    expect(st.flush(1.2)[0]!.length).toBe(0);

    // High-frequency 3000 Hz tone (exact coarse Nyquist for 6 kHz box filter) falls back cleanly
    const hf = new Float32Array(sr * 0.3);
    for (let i = 0; i < hf.length; i++) {
      hf[i] = 0.5 * Math.sin((2 * Math.PI * 3000 * i) / sr);
    }
    const [hfOut] = timeStretchAudio([hf], sr, 1.25);
    expect(Math.abs(peakFrequencyHz(hfOut!, sr, 2800, 3200, 2) - 3000)).toBeLessThan(20);
  });
});
