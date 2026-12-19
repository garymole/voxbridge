import { afterEach, describe, expect, it, vi } from 'vitest';
import { int16ToBase64 } from '../src/audio/pcm';
import { MutedVideoCapture, primaryVideo } from '../src/content/muted-video';
import { VideoPcmEncoder } from '../src/content/video-pcm';
import { VideoInput } from '../src/offscreen/video-input';
import { VIDEO_AUDIO_PORT, type VideoAudioFormat, type VideoAudioMessage } from '../src/shared/messages';

const format = { sampleRate: 16000, chunkMs: 100 };
const packet = (amplitude: number): VideoAudioMessage => ({
  type: 'pcm', data: int16ToBase64(new Int16Array(1600).fill(amplitude)),
});

function mockPort(tabId = 7, frameId = 0) {
  let receive: (msg: VideoAudioMessage | VideoAudioFormat) => void;
  let close: () => void;
  const port = {
    name: VIDEO_AUDIO_PORT,
    sender: { id: 'vox', frameId, tab: { id: tabId } },
    postMessage: vi.fn(), disconnect: vi.fn(),
    onMessage: { addListener: (fn: typeof receive) => { receive = fn; } },
    onDisconnect: { addListener: (fn: typeof close) => { close = fn; } },
  };
  vi.stubGlobal('chrome', { runtime: { id: 'vox', connect: () => port } });
  return {
    port: port as unknown as chrome.runtime.Port,
    send: (msg: VideoAudioMessage | VideoAudioFormat) => receive(msg),
    disconnect: () => close(),
  };
}

function frame(sampleRate: number, frames: number, channels: number[]): AudioData {
  return {
    sampleRate, numberOfFrames: frames, numberOfChannels: channels.length,
    copyTo(out: Float32Array, { planeIndex, frameOffset, frameCount }: AudioDataCopyToOptions) {
      for (let i = 0; i < frameCount!; i++) {
        out[i] = (frameOffset! + i < 2400 ? 1 : -1) * channels[planeIndex]!;
      }
    },
  } as AudioData;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('Video audio conversion', () => {
  it.each([16000, 24000])('downmixes stereo across packet boundaries at %i Hz', sampleRate => {
    const emit = vi.fn();
    const encoder = new VideoPcmEncoder({ ...format, sampleRate }, emit);
    encoder.push(frame(48000, 2400, [0.25, 0.75]));
    expect(emit).not.toHaveBeenCalled();
    encoder.push(frame(48000, 7200, [0.25, 0.75]));
    expect(emit).toHaveBeenCalledTimes(2);
    expect(emit.mock.calls[0]![0]).toEqual(new Int16Array(sampleRate / 10).fill(16384));
    expect(emit.mock.calls[1]![0]).toEqual(new Int16Array(sampleRate / 10).fill(-16384));
  });

  it('drops the unfinished packet when the sample rate changes', () => {
    const emit = vi.fn();
    const encoder = new VideoPcmEncoder(format, emit);
    encoder.push(frame(48000, 1024, [0.25]));
    encoder.push(frame(16000, 1600, [-1]));
    expect(emit).toHaveBeenCalledExactlyOnceWith(new Int16Array(1600).fill(-32768));
  });
});

describe('Translation input selection', () => {
  it('rejects other tabs, child frames, and disabled sessions', () => {
    const input = new VideoInput(vi.fn());
    for (const [{ port }, config] of [
      [mockPort(99), format], [mockPort(7, 1), format], [mockPort(7), null],
    ] as const) {
      input.connect(port, 7, config);
      expect(port.disconnect).toHaveBeenCalledOnce();
      expect(port.postMessage).not.toHaveBeenCalled();
    }
  });

  it('waits for audio, then passes only direct PCM including pauses, then restores tab audio', () => {
    const push = vi.fn();
    const input = new VideoInput(push);
    const { port, send } = mockPort();
    input.connect(port, 7, format);
    expect(port.postMessage).toHaveBeenCalledWith(format);
    send({ type: 'detecting' });
    send({ type: 'pcm', data: '!'.repeat(4268) });
    send({ type: 'pcm', data: 'AAAA' });
    send(packet(0));
    expect(input.source).toBe('detecting');
    input.tabAudio(new Int16Array([1]), 1);
    send(packet(16384));
    expect(input.source).toBe('video');
    expect(input.meter.db).toBe(-6);
    input.tabAudio(new Int16Array([2]), 1);
    send(packet(0));
    send({ type: 'tab' });
    send(packet(4096));
    input.tabAudio(new Int16Array([3]), 1);
    expect(push.mock.calls.map(([pcm]) => pcm[0])).toEqual([1, 16384, 0, 3]);
  });

  it('falls back on silence or missing frames, recovers and ignores disconnected senders', () => {
    let now = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    const push = vi.fn();
    const input = new VideoInput(push);
    const first = mockPort();
    input.connect(first.port, 7, format);
    first.send({ type: 'detecting' });
    now += 2100;
    first.send(packet(0));
    expect(input.source).toBe('unavailable');
    first.send(packet(200));
    expect(input.source).toBe('video');
    now += 900;
    expect(input.source).toBe('unavailable');
    input.tabAudio(new Int16Array([4]), 1);
    const next = mockPort();
    input.connect(next.port, 7, format);
    expect(first.port.disconnect).toHaveBeenCalledOnce();
    next.send({ type: 'detecting' });
    next.send(packet(250));
    first.send({ type: 'tab' });
    first.disconnect();
    expect(input.source).toBe('video');
    next.disconnect();
    expect(input.source).toBe('tab');
    next.send(packet(300));
    expect(push.mock.calls.map(([pcm]) => pcm[0])).toEqual([200, 4, 250]);
  });
});

function video(size = 400) {
  return {
    getBoundingClientRect: () => ({ left: 0, top: 0, right: size, bottom: size }),
    matches: () => false, isConnected: true, currentSrc: 'blob:test', muted: true,
    captureStream: vi.fn(),
  };
}

function mount(...videos: ReturnType<typeof video>[]) {
  vi.stubGlobal('innerWidth', 800);
  vi.stubGlobal('innerHeight', 600);
  vi.stubGlobal('getComputedStyle', () => ({ visibility: 'visible', opacity: '1' }));
  vi.stubGlobal('window', new EventTarget());
  vi.stubGlobal('document', Object.assign(new EventTarget(), { querySelectorAll: () => videos }));
}

describe('Muted player lifecycle', () => {
  it('prefers the visible YouTube player to an overlapping preview', () => {
    const player = video(360);
    player.matches = () => true;
    mount(video(450), player);
    expect(primaryVideo()).toBe(player);
  });

  it('does not replace an audible primary video with a muted preview', () => {
    const main = video();
    main.muted = false;
    const preview = video(90);
    mount(preview, main);
    expect(primaryVideo()).toBe(main);
    const connection = mockPort();
    const capture = new MutedVideoCapture();
    capture.sync(true);
    connection.send(format);
    expect(preview.captureStream).not.toHaveBeenCalled();
    expect(main.captureStream).not.toHaveBeenCalled();
    capture.sync(false);
  });

  it('keeps the initial audio track when Chrome fires addtrack, then cleans up on unmute', async () => {
    const main = video();
    mount(main);
    const audio = { stop: vi.fn() };
    const picture = { stop: vi.fn() };
    const stream = {
      getTracks: () => [picture, audio], getAudioTracks: () => [audio],
      onaddtrack: undefined as undefined | ((event: { track: typeof audio }) => void),
    };
    main.captureStream.mockReturnValue(stream);
    const cancel = vi.fn();
    vi.stubGlobal('MediaStreamTrackProcessor', class { readable = new ReadableStream({ cancel }); });
    const { port, send } = mockPort();
    const capture = new MutedVideoCapture();
    capture.sync(true);
    send(format);
    stream.onaddtrack?.({ track: audio });
    expect(audio.stop).not.toHaveBeenCalled();
    expect(picture.stop).toHaveBeenCalled();
    expect(port.postMessage).toHaveBeenLastCalledWith({ type: 'detecting' });
    main.muted = false;
    document.dispatchEvent(new Event('volumechange'));
    await Promise.resolve();
    expect(audio.stop).toHaveBeenCalledOnce();
    expect(cancel).toHaveBeenCalledOnce();
    expect(port.postMessage).toHaveBeenLastCalledWith({ type: 'tab' });
    capture.sync(false);
    main.muted = true;
    document.dispatchEvent(new Event('volumechange'));
    expect(main.captureStream).toHaveBeenCalledOnce();
  });

  it('stops video-only captures and reports blocked media without changing mute', () => {
    const main = video();
    mount(main);
    const picture = { stop: vi.fn() };
    main.captureStream.mockReturnValueOnce({ getTracks: () => [picture], getAudioTracks: () => [] })
      .mockImplementation(() => { throw new DOMException('protected', 'SecurityError'); });
    vi.stubGlobal('MediaStreamTrackProcessor', class {});
    const { port, send } = mockPort();
    const capture = new MutedVideoCapture();
    capture.sync(true);
    send(format);
    expect(picture.stop).toHaveBeenCalled();
    expect(port.postMessage).toHaveBeenLastCalledWith({ type: 'unavailable' });
    main.currentSrc = 'blob:blocked';
    document.dispatchEvent(new Event('playing'));
    expect(main.muted).toBe(true);
    expect(port.postMessage).toHaveBeenLastCalledWith({ type: 'unavailable' });
    capture.sync(false);
  });
});
