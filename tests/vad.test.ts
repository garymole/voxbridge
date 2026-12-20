import { describe, expect, it } from 'vitest';
import { VadSegmenter } from '../src/audio/vad';

function makeChunk(samples: number, amplitude: number): Int16Array {
  const arr = new Int16Array(samples);
  const val = Math.round(amplitude * 32767);
  for (let i = 0; i < samples; i++) {
    arr[i] = i % 2 === 0 ? val : -val;
  }
  return arr;
}

describe('VadSegmenter', () => {
  const SAMPLE_RATE = 16000;
  const CHUNK_SAMPLES = 1600; // 100ms

  it('ignores pure silence and tiny transient clicks', () => {
    const vad = new VadSegmenter({
      sampleRate: SAMPLE_RATE,
      threshold: 0.02,
      silenceMs: 400,
      minSpeechMs: 300,
      maxSegmentMs: 4000,
    });

    // Silence
    for (let i = 0; i < 10; i++) {
      expect(vad.push(makeChunk(CHUNK_SAMPLES, 0.001))).toBeNull();
    }
    // 100ms click (< minSpeechMs) followed by silence
    expect(vad.push(makeChunk(CHUNK_SAMPLES, 0.2))).toBeNull();
    for (let i = 0; i < 6; i++) {
      expect(vad.push(makeChunk(CHUNK_SAMPLES, 0.001))).toBeNull();
    }
  });

  it('adds speech too short to send alone to the next phrase', () => {
    const vad = new VadSegmenter({
      sampleRate: SAMPLE_RATE, threshold: 0.02, silenceMs: 400, minSpeechMs: 300, maxSegmentMs: 4000,
    });
    const push = (count: number, amplitude: number) => Array.from({ length: count },
      () => vad.push(makeChunk(CHUNK_SAMPLES, amplitude))).filter((segment) => segment !== null);
    expect(push(2, 0.2)).toEqual([]); // "No."
    expect(push(20, 0.001)).toEqual([]);
    expect(push(5, 0.1)).toEqual([]);
    const [segment] = push(4, 0.001);
    const count = (amplitude: number) =>
      segment!.pcm.filter((sample) => sample === Math.round(amplitude * 32767)).length * 2 / CHUNK_SAMPLES;
    expect([count(0.2), count(0.1)]).toEqual([2, 5]);
    expect(segment!.captureMs).toBe(900); // Latency still counts from the new phrase.
    expect(push(5, 0.1)).toEqual([]);
    expect(push(4, 0.001)[0]!.pcm.includes(Math.round(0.2 * 32767))).toBe(false);
  });

  it('marks the audio a forced split repeats, so merged segments do not stutter', () => {
    const vad = new VadSegmenter({
      sampleRate: SAMPLE_RATE, threshold: 0.02, silenceMs: 400, minSpeechMs: 300, maxSegmentMs: 1000,
    });
    const segments = Array.from({ length: 35 }, (_, i) => new Int16Array(CHUNK_SAMPLES).fill(2000 + i))
      .map((chunk) => vad.push(chunk)).filter((segment) => segment !== null);
    expect(segments.map((segment) => segment.overlapSamples)).toEqual([0, 1600, 1600]);
    const heard = segments.flatMap(({ pcm, overlapSamples }) => [...pcm.subarray(overlapSamples)]);
    expect(heard.filter((_, i) => i % CHUNK_SAMPLES === 0)).toEqual(Array.from({ length: 28 }, (_, i) => 2000 + i));
  });

  it('emits a complete phrase with pre-roll preserved on trailing silence', () => {
    const vad = new VadSegmenter({
      sampleRate: SAMPLE_RATE,
      threshold: 0.02,
      silenceMs: 400,
      minSpeechMs: 300,
      maxSegmentMs: 5000,
      preRollMs: 200,
    });

    // 300ms pre-roll silence (capped to ~200ms)
    vad.push(makeChunk(CHUNK_SAMPLES, 0.002));
    vad.push(makeChunk(CHUNK_SAMPLES, 0.002));
    vad.push(makeChunk(CHUNK_SAMPLES, 0.002));

    // 600ms voiced speech
    for (let i = 0; i < 6; i++) {
      expect(vad.push(makeChunk(CHUNK_SAMPLES, 0.15))).toBeNull();
    }

    // 400ms trailing silence triggers emission on 4th silent chunk
    expect(vad.push(makeChunk(CHUNK_SAMPLES, 0.001))).toBeNull();
    expect(vad.push(makeChunk(CHUNK_SAMPLES, 0.001))).toBeNull();
    expect(vad.push(makeChunk(CHUNK_SAMPLES, 0.001))).toBeNull();
    const seg = vad.push(makeChunk(CHUNK_SAMPLES, 0.001));

    expect(seg).not.toBeNull();
    expect(seg?.reason).toBe('silence');
    // 200ms pre-roll + 600ms speech + 400ms silence = 1200ms
    expect(seg?.durationMs).toBe(1200);
  });

  it('soft-splits long continuous speech at brief breath pauses', () => {
    const vad = new VadSegmenter({
      sampleRate: SAMPLE_RATE,
      threshold: 0.02,
      silenceMs: 700,
      minSpeechMs: 300,
      maxSegmentMs: 3000,
      preRollMs: 0,
    });

    // 2100ms speech (> 68% of 3000ms)
    for (let i = 0; i < 21; i++) {
      expect(vad.push(makeChunk(CHUNK_SAMPLES, 0.12))).toBeNull();
    }

    // Brief 200ms breath dip (< silenceMs=700ms, >= softPause 160ms)
    expect(vad.push(makeChunk(CHUNK_SAMPLES, 0.005))).toBeNull();
    const seg = vad.push(makeChunk(CHUNK_SAMPLES, 0.005));

    expect(seg).not.toBeNull();
    expect(seg?.reason).toBe('soft-split');
  });

  it('hard-splits non-stop speech at maxSegmentMs', () => {
    const vad = new VadSegmenter({
      sampleRate: SAMPLE_RATE,
      threshold: 0.02,
      silenceMs: 700,
      minSpeechMs: 300,
      maxSegmentMs: 2000,
      preRollMs: 0,
    });

    let emitted = null;
    for (let i = 0; i < 20; i++) {
      emitted = vad.push(makeChunk(CHUNK_SAMPLES, 0.2));
    }

    expect(emitted).not.toBeNull();
    expect(emitted?.reason).toBe('max-duration');
    expect(emitted?.durationMs).toBe(2000);
  });
});
