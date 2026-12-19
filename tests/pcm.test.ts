import { describe, expect, it } from 'vitest';
import {
  base64ToInt16,
  computeRmsInt16,
  encodeWavFromInt16,
  int16ToBase64,
  int16ToFloat32,
  normalizePcm16ForSpeech,
  resampleToInt16,
  rmsToMeterLevel,
} from '../src/audio/pcm';

describe('PCM DSP utilities', () => {
  it('downsamples 48kHz sine wave to 16kHz with accurate length and amplitude', () => {
    const inputRate = 48000;
    const targetRate = 16000;
    const durationSec = 0.1;
    const input = new Float32Array(inputRate * durationSec);
    for (let i = 0; i < input.length; i++) {
      input[i] = 0.5 * Math.sin((2 * Math.PI * 440 * i) / inputRate);
    }

    const pcm = resampleToInt16(input, inputRate, targetRate);
    expect(pcm.length).toBe(1600);

    const rms = computeRmsInt16(pcm);
    // 0.5 amplitude sine wave has RMS = 0.5 / sqrt(2) ~= 0.3535
    expect(rms).toBeGreaterThan(0.32);
    expect(rms).toBeLessThan(0.38);
  });

  it('clamps out-of-range float samples safely', () => {
    const input = new Float32Array([2.5, -3.0, 0]);
    const pcm = resampleToInt16(input, 16000, 16000);
    expect(pcm[0]).toBe(32767);
    expect(pcm[1]).toBe(-32768);
    expect(pcm[2]).toBe(0);
  });

  it('round-trips Int16Array through base64 including large buffers (>64KB)', () => {
    const pcm = new Int16Array(40000);
    for (let i = 0; i < pcm.length; i++) {
      pcm[i] = ((i * 37) % 65536) - 32768;
    }
    const b64 = int16ToBase64(pcm);
    const decoded = base64ToInt16(b64);
    expect(decoded.length).toBe(pcm.length);
    expect(decoded[0]).toBe(pcm[0]);
    expect(decoded[12345]).toBe(pcm[12345]);
    expect(decoded[39999]).toBe(pcm[39999]);
  });

  it('converts Int16 back to normalized Float32', () => {
    const pcm = new Int16Array([-32768, 0, 32767]);
    const f = int16ToFloat32(pcm);
    expect(f[0]).toBeCloseTo(-1.0, 5);
    expect(f[1]).toBe(0);
    expect(f[2]).toBeCloseTo(1.0, 5);
  });

  it('encodes valid RIFF/WAVE PCM16 header and payload', () => {
    const samples = new Int16Array([1000, -1000, 12345, -23456]);
    const wav = encodeWavFromInt16(samples, 16000, 1);
    expect(wav.byteLength).toBe(44 + samples.length * 2);

    const view = new DataView(wav);
    const ascii = (start: number, len: number) =>
      String.fromCharCode(...new Uint8Array(wav, start, len));

    expect(ascii(0, 4)).toBe('RIFF');
    expect(view.getUint32(4, true)).toBe(36 + samples.length * 2);
    expect(ascii(8, 4)).toBe('WAVE');
    expect(ascii(12, 4)).toBe('fmt ');
    expect(view.getUint16(20, true)).toBe(1); // PCM
    expect(view.getUint16(22, true)).toBe(1); // Mono
    expect(view.getUint32(24, true)).toBe(16000); // Sample rate
    expect(ascii(36, 4)).toBe('data');
    expect(view.getUint32(40, true)).toBe(samples.length * 2);
    expect(view.getInt16(44, true)).toBe(1000);
    expect(view.getInt16(46, true)).toBe(-1000);
    expect(view.getInt16(48, true)).toBe(12345);
    expect(view.getInt16(50, true)).toBe(-23456);
  });

  it('maps quiet speech RMS logarithmically for UI meter visibility', () => {
    const silent = rmsToMeterLevel(0);
    expect(silent.level).toBe(0);
    expect(silent.db).toBe(-96);

    const quietSpeech = rmsToMeterLevel(0.008); // ~ -42 dBFS
    expect(quietSpeech.db).toBe(-42);
    expect(quietSpeech.level).toBeGreaterThan(0.3);
  });

  it('normalizes quiet speech clips without clipping loud clips or boosting digital silence', () => {
    const quiet = new Int16Array([300, -300, 150, -150]);
    const boosted = normalizePcm16ForSpeech(quiet);
    expect(Math.abs(boosted[0] ?? 0)).toBeGreaterThan(4000);

    const silence = new Int16Array([0, 2, -2, 0]);
    expect(normalizePcm16ForSpeech(silence)).toBe(silence);
  });
});
