import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DubbingAudioMixer } from '../src/audio/mixer';
import { DEFAULT_SETTINGS } from '../src/shared/storage';
import type { AudioMixerConfig } from '../src/shared/types';

interface Clip {
  start: number;
  seconds: number;
  stopped: boolean;
  playbackRate: number;
  sampleRate: number;
  channels: Float32Array[];
}

let clips: Clip[];
let context: { currentTime: number };
let pendingTimers: Array<{ id: number; fn: () => void; ms: number }>;
let nextTimerId: number;

const node = () => ({ connect() {}, disconnect() {} });
const param = (initial = 0) => ({ value: initial, setTargetAtTime() {} });

function makeFakeBuffer(numChannels: number, length: number, sampleRate: number) {
  const channels = Array.from({ length: numChannels }, () => new Float32Array(length));
  return {
    numberOfChannels: numChannels,
    length,
    sampleRate,
    duration: length / sampleRate,
    getChannelData: (ch: number) => channels[ch]!,
    _channels: channels,
  };
}

class FakeAudioContext {
  currentTime = 0;
  state = 'running';
  audioWorklet = { addModule: async () => {} };
  decodedNext: ReturnType<typeof makeFakeBuffer> | null = null;
  createMediaStreamSource = node;
  createAnalyser = node;
  createGain = () => ({ ...node(), gain: param() });
  createDynamicsCompressor = () => ({
    ...node(), threshold: param(), knee: param(), ratio: param(), attack: param(), release: param(),
  });
  createBuffer = (channels: number, length: number, rate: number) =>
    makeFakeBuffer(channels, length, rate);
  decodeAudioData = async () => this.decodedNext!;
  createBufferSource = () => {
    const clip: Clip = {
      start: 0, seconds: 0, stopped: false, playbackRate: 1, sampleRate: 0, channels: [],
    };
    const source = {
      ...node(),
      playbackRate: param(1),
      buffer: makeFakeBuffer(1, 0, 24000),
      start(at: number) {
        clip.start = at;
        clip.seconds = source.buffer.duration;
        clip.playbackRate = source.playbackRate.value;
        clip.sampleRate = source.buffer.sampleRate;
        clip.channels = source.buffer._channels.map((c) => c.slice());
        clips.push(clip);
      },
      stop() { clip.stopped = true; },
    };
    return source;
  };
  close = async () => {};
  constructor() { context = this; }
}

async function startMixer(override: Partial<AudioMixerConfig> = {}) {
  const mixer = new DubbingAudioMixer({ ...DEFAULT_SETTINGS.audio, ...override }, {
    onPcmChunk() {}, onTelemetry() {}, onStreamEnded() {},
  });
  await mixer.start('mock', 16000);
  return mixer;
}

function burst(mixer: DubbingAudioMixer, seconds: number) {
  for (let i = 0; i < seconds * 5; i++) {
    mixer.enqueuePcm16(new Int16Array(4800).fill(1), 24000);
  }
}

function makeSinePcm16(sr: number, durationSec: number, freqHz: number): Int16Array {
  const out = new Int16Array(Math.round(sr * durationSec));
  for (let i = 0; i < out.length; i++) {
    out[i] = Math.round(0.6 * 32767 * Math.sin((2 * Math.PI * freqHz * i) / sr));
  }
  return out;
}

function dominantFreqHz(samples: Float32Array, sr: number, minHz: number, maxHz: number): number {
  let bestFreq = minHz;
  let bestMag = -1;
  for (let f = minHz; f <= maxHz; f += 1) {
    let re = 0;
    let im = 0;
    const w = (2 * Math.PI * f) / sr;
    for (let i = 0; i < samples.length; i++) {
      re += samples[i]! * Math.cos(w * i);
      im -= samples[i]! * Math.sin(w * i);
    }
    const mag = Math.hypot(re, im);
    if (mag > bestMag) {
      bestMag = mag;
      bestFreq = f;
    }
  }
  return bestFreq;
}

function runFlushTimers() {
  const queued = pendingTimers.splice(0);
  for (const timer of queued) timer.fn();
}

function concatClipChannel(list: Clip[], ch = 0): Float32Array {
  const totalLen = list.reduce((sum, c) => sum + (c.channels[ch]?.length ?? 0), 0);
  const out = new Float32Array(totalLen);
  let offset = 0;
  for (const c of list) {
    const data = c.channels[ch]!;
    out.set(data, offset);
    offset += data.length;
  }
  return out;
}

const total = (list: Clip[]) => list.reduce((sum, clip) => sum + clip.seconds, 0);

beforeEach(() => {
  clips = [];
  pendingTimers = [];
  nextTimerId = 1;
  vi.stubGlobal('window', {
    setInterval: () => 0,
    setTimeout: (fn: () => void, ms: number) => {
      const id = nextTimerId++;
      pendingTimers.push({ id, fn, ms });
      return id;
    },
  });
  vi.stubGlobal('clearTimeout', (id: number) => {
    const idx = pendingTimers.findIndex((t) => t.id === id);
    if (idx >= 0) pendingTimers.splice(idx, 1);
  });
  vi.stubGlobal('AudioContext', FakeAudioContext);
  vi.stubGlobal('AudioWorkletNode', class { port = { postMessage() {} }; connect() {} disconnect() {} });
  vi.stubGlobal('chrome', { runtime: { getURL: (path: string) => path } });
  vi.stubGlobal('navigator', { mediaDevices: { getUserMedia: async () => ({
    getAudioTracks: () => [{}], getTracks: () => [],
  }) } });
});
afterEach(() => vi.unstubAllGlobals());

describe('Dubbing playback queue', () => {
  it.each([
    [22, 17.6],
    [60, 46.8],
  ])('plays all of a %i second turn delivered at once, time-compressed at unity playbackRate', async (seconds, expectedPlayedSec) => {
    const mixer = await startMixer();
    burst(mixer, seconds);
    runFlushTimers();
    expect(clips.some((clip) => clip.stopped)).toBe(false);
    expect(clips.every((clip) => clip.playbackRate === 1)).toBe(true);
    expect(total(clips)).toBeGreaterThan(expectedPlayedSec - 0.6);
    expect(total(clips)).toBeLessThan(expectedPlayedSec + 0.6);
    expect(clips.every((clip, i) => !i || clip.start > clips[i - 1]!.start)).toBe(true);
    await mixer.dispose();
  });

  it('keeps a long turn when the next one follows shortly', async () => {
    const mixer = await startMixer();
    burst(mixer, 30);
    context.currentTime = 4;
    burst(mixer, 3);
    expect(clips.some((clip) => clip.stopped)).toBe(false);
    await mixer.dispose();
  });

  it.each([
    [true, 1.8],
    [false, 1.08],
  ])('never skips a backlog, and with catch-up %s speaks the next turn at %sx', async (autoCatchUp, rate) => {
    const mixer = await startMixer({ autoCatchUp });
    burst(mixer, 60);
    runFlushTimers();
    const old = clips.length;
    context.currentTime = 2;
    burst(mixer, 9);
    runFlushTimers();
    expect(clips.some((clip) => clip.stopped)).toBe(false);
    expect(clips.every((clip, i) => !i || clip.start >= clips[i - 1]!.start + clips[i - 1]!.seconds - 1e-6)).toBe(true);
    expect(9 / total(clips.slice(old))).toBeCloseTo(rate, 1);
    await mixer.dispose();
  });

  it('speeds up the browser voice as translation falls behind', async () => {
    const rates: number[] = [];
    vi.stubGlobal('SpeechSynthesisUtterance', class { rate = 1; onstart = () => {}; });
    vi.stubGlobal('speechSynthesis', {
      cancel() {}, speak(u: { rate: number; onstart: () => void }) { rates.push(u.rate); u.onstart(); },
    });
    const mixer = await startMixer();
    const { signal } = new AbortController();
    for (const behindMs of [0, 4000, 30000]) await mixer.speakBrowserTts('你好', 'zh-CN', signal, behindMs);
    mixer.updateConfig({ ...DEFAULT_SETTINGS.audio, autoCatchUp: false });
    await mixer.speakBrowserTts('你好', 'zh-CN', signal, 30000);
    expect(rates.map((rate) => Number(rate.toFixed(2)))).toEqual([1.08, 1.2, 1.8, 1.08]);
    await mixer.dispose();
  });
});

describe('Pitch-preserving playback speed', () => {
  it.each([0.8, 1.08, 1.35, 1.5])(
    'preserves vocal pitch on streamed PCM16 at %sx without using AudioBufferSourceNode.playbackRate',
    async (speechRate) => {
      const mixer = await startMixer({ speechRate, autoCatchUp: false });
      const pcm = makeSinePcm16(24000, 0.8, 220);
      // Stream in 40 ms chunks (960 samples), similar to Gemini Live / OpenAI Realtime
      for (let i = 0; i < pcm.length; i += 960) {
        mixer.enqueuePcm16(pcm.subarray(i, i + 960), 24000);
      }
      // Flush timer delivers the remaining lookahead tail seamlessly at nextPlayTime
      expect(pendingTimers.length).toBe(1);
      runFlushTimers();

      expect(clips.length).toBeGreaterThan(1);
      expect(clips.every((clip) => clip.playbackRate === 1)).toBe(true);
      // Every clip stitches gaplessly onto the previous clip's end
      for (let i = 1; i < clips.length; i++) {
        expect(clips[i]!.start).toBeCloseTo(clips[i - 1]!.start + clips[i - 1]!.seconds, 5);
      }

      const played = concatClipChannel(clips);
      expect(0.8 / (played.length / 24000)).toBeCloseTo(speechRate, 1);
      expect(Math.abs(dominantFreqHz(played, 24000, 150, 350) - 220)).toBeLessThanOrEqual(2);
      await mixer.dispose();
    }
  );

  it('preserves pitch on decoded encoded TTS audio (stereo) at 1.35x', async () => {
    const mixer = await startMixer({ speechRate: 1.35, autoCatchUp: false });
    const sr = 48000;
    const decoded = makeFakeBuffer(2, Math.round(sr * 0.6), sr);
    for (let i = 0; i < decoded.length; i++) {
      const sample = 0.5 * Math.sin((2 * Math.PI * 190 * i) / sr);
      decoded._channels[0]![i] = sample;
      decoded._channels[1]![i] = sample;
    }
    (context as unknown as FakeAudioContext).decodedNext = decoded;

    await mixer.enqueueEncodedAudio(new ArrayBuffer(16), new AbortController().signal);
    expect(clips).toHaveLength(1);
    expect(clips[0]!.playbackRate).toBe(1);
    expect(clips[0]!.channels).toHaveLength(2);
    expect(0.6 / clips[0]!.seconds).toBeCloseTo(1.35, 1);
    expect(Math.abs(dominantFreqHz(clips[0]!.channels[0]!, sr, 130, 300) - 190)).toBeLessThanOrEqual(2);
    await mixer.dispose();
  });

  it('cancels pending tail flush on clearQueue and never replays cleared audio', async () => {
    const mixer = await startMixer({ speechRate: 1.2, autoCatchUp: false });
    // Feed a short 10 ms fragment (shorter than WSOLA window -> buffered until flush)
    mixer.enqueuePcm16(makeSinePcm16(24000, 0.01, 200), 24000);
    expect(clips).toHaveLength(0);
    expect(pendingTimers).toHaveLength(1);

    mixer.clearQueue();
    expect(pendingTimers).toHaveLength(0);
    runFlushTimers();
    expect(clips).toHaveLength(0);
    await mixer.dispose();
  });

  it('flushes cleanly when playback speed returns to 1.0x mid-stream', async () => {
    const mixer = await startMixer({ speechRate: 1.2, autoCatchUp: false });
    const pcm = makeSinePcm16(24000, 0.4, 200);
    mixer.enqueuePcm16(pcm.subarray(0, 4800), 24000);
    const before = clips.length;

    mixer.updateConfig({ ...DEFAULT_SETTINGS.audio, speechRate: 1.0, autoCatchUp: false });
    mixer.enqueuePcm16(pcm.subarray(4800), 24000);

    // One flushed tail clip + one direct 1.0x pass-through clip, gapless
    expect(clips.length).toBe(before + 2);
    expect(pendingTimers).toHaveLength(0);
    expect(clips.every((clip) => clip.playbackRate === 1)).toBe(true);
    for (let i = 1; i < clips.length; i++) {
      expect(clips[i]!.start).toBeCloseTo(clips[i - 1]!.start + clips[i - 1]!.seconds, 5);
    }
    await mixer.dispose();
  });
});
