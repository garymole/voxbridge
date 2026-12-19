import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DubbingAudioMixer } from '../src/audio/mixer';
import { DEFAULT_SETTINGS } from '../src/shared/storage';

interface Clip { start: number; seconds: number; stopped: boolean }
let clips: Clip[];
let context: { currentTime: number };
const node = () => ({ connect() {}, disconnect() {} });
const param = () => ({ value: 0, setTargetAtTime() {} });

class FakeAudioContext {
  currentTime = 0;
  state = 'running';
  audioWorklet = { addModule: async () => {} };
  createMediaStreamSource = node;
  createAnalyser = node;
  createGain = () => ({ ...node(), gain: param() });
  createDynamicsCompressor = () => ({
    ...node(), threshold: param(), knee: param(), ratio: param(), attack: param(), release: param(),
  });
  createBuffer = (_channels: number, length: number, rate: number) => ({
    getChannelData: () => new Float32Array(length), duration: length / rate,
  });
  createBufferSource = () => {
    const clip: Clip = { start: 0, seconds: 0, stopped: false };
    const source = {
      ...node(), playbackRate: param(), buffer: { duration: 0 },
      start(at: number) { clip.start = at; clip.seconds = source.buffer.duration; clips.push(clip); },
      stop() { clip.stopped = true; },
    };
    return source;
  };
  close = async () => {};
  constructor() { context = this; }
}

async function startMixer() {
  const mixer = new DubbingAudioMixer(DEFAULT_SETTINGS.audio, {
    onPcmChunk() {}, onTelemetry() {}, onStreamEnded() {},
  });
  await mixer.start('mock', 16000);
  return mixer;
}
function burst(mixer: DubbingAudioMixer, seconds: number) {
  for (let i = 0; i < seconds * 5; i++) mixer.enqueuePcm16(new Int16Array(4800).fill(1), 24000);
}
const total = (list: Clip[]) => Math.round(list.reduce((sum, clip) => sum + clip.seconds, 0));

beforeEach(() => {
  clips = [];
  vi.stubGlobal('window', { setInterval: () => 0, setTimeout: () => 0 });
  vi.stubGlobal('AudioContext', FakeAudioContext);
  vi.stubGlobal('AudioWorkletNode', class { port = { postMessage() {} }; connect() {} disconnect() {} });
  vi.stubGlobal('chrome', { runtime: { getURL: (path: string) => path } });
  vi.stubGlobal('navigator', { mediaDevices: { getUserMedia: async () => ({
    getAudioTracks: () => [{}], getTracks: () => [],
  }) } });
});
afterEach(() => vi.unstubAllGlobals());

describe('Dubbing playback queue', () => {
  it.each([22, 60])('plays all of a %i second turn delivered at once, in order', async (seconds) => {
    const mixer = await startMixer();
    burst(mixer, seconds);
    expect(clips.some(clip => clip.stopped)).toBe(false);
    expect(total(clips)).toBe(seconds);
    expect(clips.every((clip, i) => !i || clip.start > clips[i - 1]!.start)).toBe(true);
    await mixer.dispose();
  });

  it('keeps a long turn when the next one follows shortly', async () => {
    const mixer = await startMixer();
    burst(mixer, 30);
    context.currentTime = 4;
    burst(mixer, 3);
    expect(clips.some(clip => clip.stopped)).toBe(false);
    await mixer.dispose();
  });

  it('skips old turns once a new turn starts over 30 seconds behind', async () => {
    const mixer = await startMixer();
    burst(mixer, 60);
    const old = clips.length;
    context.currentTime = 2;
    burst(mixer, 3);
    expect(clips.slice(0, old).every(clip => clip.stopped)).toBe(true);
    expect(clips.slice(old).some(clip => clip.stopped)).toBe(false);
    expect(clips[old]!.start).toBeCloseTo(2.06);
    await mixer.dispose();
  });
});
