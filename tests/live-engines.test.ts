import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GeminiLiveEngine } from '../src/engines/gemini-live';
import { OpenAIRealtimeEngine } from '../src/engines/openai-realtime';
import { DEFAULT_SETTINGS } from '../src/shared/storage';

class FakeSocket {
  static readonly OPEN = 1;
  static all: FakeSocket[] = [];
  readyState = 1;
  sent: any[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: ((event: { code: number; reason: string }) => void) | null = null;
  constructor() { FakeSocket.all.push(this); }
  send(data: string) { this.sent.push(JSON.parse(data)); }
  close() { this.readyState = 3; }
  say(message: unknown) { this.onmessage?.({ data: JSON.stringify(message) }); }
  // Browsers fire error, run microtasks, then fire close for the same failure.
  async fail() {
    this.onerror?.();
    await tick();
    this.onclose?.({ code: 1006, reason: '' });
    await tick();
  }
}

const tick = () => vi.advanceTimersByTimeAsync(0);
const sockets = FakeSocket.all;
const translation = DEFAULT_SETTINGS.translation;
const loud = new Int16Array(1600).fill(3000);

function callbacks() {
  return {
    onPhaseChange: vi.fn(), onStatusDetail: vi.fn(), onPcmAudioOut: vi.fn(), onEncodedAudioOut: vi.fn(),
    onBrowserTtsOut: vi.fn(), onTranscriptUpdate: vi.fn(), onLatency: vi.fn(), onSegmentCompleted: vi.fn(),
  };
}

async function startOpenAI() {
  const cb = callbacks();
  const engine = new OpenAIRealtimeEngine(
    { ...DEFAULT_SETTINGS.openaiRealtime, apiKey: 'mock', authMode: 'direct' }, translation, cb
  );
  const started = engine.start();
  await tick();
  sockets[0]!.say({ type: 'session.updated' });
  await started;
  return { cb, engine };
}

async function startGemini(config = {}) {
  const cb = callbacks();
  const engine = new GeminiLiveEngine({ ...DEFAULT_SETTINGS.geminiLive, apiKey: 'mock', ...config }, translation, cb);
  const started = engine.start();
  await tick();
  sockets[0]!.say({ setupComplete: {} });
  await started;
  return { cb, engine };
}

beforeEach(() => {
  sockets.length = 0;
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  vi.stubGlobal('window', globalThis);
  vi.stubGlobal('WebSocket', FakeSocket);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('Live engine reconnection', () => {
  it.each([['OpenAI Realtime', startOpenAI], ['Gemini Live', startGemini]] as const)(
    '%s opens one socket per retry and stops after five', async (_name, start) => {
      const { cb, engine } = await start();
      await sockets[0]!.fail();
      for (let retry = 1; retry <= 5; retry++) {
        await vi.advanceTimersByTimeAsync(8000);
        expect(sockets).toHaveLength(1 + retry);
        await sockets[retry]!.fail();
      }
      expect(cb.onPhaseChange).toHaveBeenLastCalledWith('error', expect.stringContaining('重连失败'));
      await vi.advanceTimersByTimeAsync(60000);
      expect(sockets).toHaveLength(6);
      await engine.stop();
    });

  it('does not delete items of the previous session after reconnecting', async () => {
    const { cb, engine } = await startOpenAI();
    const add = (socket: FakeSocket, id: string) => socket.say({ type: 'conversation.item.added', item: { id } });
    for (let i = 0; i < 12; i++) add(sockets[0]!, 'old' + i);
    await sockets[0]!.fail();
    await vi.advanceTimersByTimeAsync(1000);
    sockets[1]!.say({ type: 'session.updated' });
    expect(cb.onPhaseChange).toHaveBeenLastCalledWith('running', null);
    for (let i = 0; i < 13; i++) add(sockets[1]!, 'new' + i);
    const deleted = sockets[1]!.sent.filter(m => m.type === 'conversation.item.delete').map(m => m.item_id);
    expect(deleted).toEqual(['new0']);
    await engine.stop();
  });

  it('shows a recoverable server error until dubbing resumes', async () => {
    const { cb, engine } = await startOpenAI();
    sockets[0]!.say({ type: 'error', error: { message: 'temporary' } });
    expect(cb.onPhaseChange).toHaveBeenLastCalledWith('error', 'temporary');
    sockets[0]!.say({ type: 'response.output_audio.delta', delta: 'AQACAA==' });
    expect(cb.onPhaseChange).toHaveBeenLastCalledWith('running', null);
    expect(cb.onPcmAudioOut).toHaveBeenCalledOnce();
    await engine.stop();
  });

  it('reconnects Gemini after inactivity but reports rejected credentials', async () => {
    const { cb, engine } = await startGemini();
    sockets[0]!.onclose!({ code: 1008, reason: 'Session closed due to client inactivity.' });
    expect(cb.onPhaseChange).toHaveBeenLastCalledWith('reconnecting', expect.any(String));
    await vi.advanceTimersByTimeAsync(1000);
    sockets[1]!.say({ setupComplete: {} });
    await tick();
    sockets[1]!.onclose!({ code: 1008, reason: 'API key not valid' });
    expect(cb.onPhaseChange).toHaveBeenLastCalledWith('error', expect.stringContaining('API key not valid'));
    await engine.stop();
  });
});

describe('Gemini continuous translation', () => {
  const heard = (text: string) => ({ serverContent: { inputTranscription: { text } } });
  const spoken = (text: string) => ({ serverContent: { outputTranscription: { text } } });
  const audio = { serverContent: { modelTurn: { parts: [
    { inlineData: { mimeType: 'audio/pcm;rate=24000', data: 'AQACAA==' } },
  ] } } };
  const finals = (cb: ReturnType<typeof callbacks>) =>
    cb.onTranscriptUpdate.mock.calls.filter(([u]) => u.role === 'translated' && u.isFinal).length;

  it('sends PCM in the audio field', async () => {
    const { engine } = await startGemini();
    engine.pushAudio(loud, 0.1);
    expect(sockets[0]!.sent.at(-1)).toEqual({
      realtimeInput: { audio: { mimeType: 'audio/pcm;rate=16000', data: expect.any(String) } },
    });
    await engine.stop();
  });

  it('closes captions at sentence ends and pauses without turn events', async () => {
    const { cb, engine } = await startGemini();
    sockets[0]!.say(heard('Good morning. Today'));
    sockets[0]!.say(spoken('早上'));
    sockets[0]!.say(audio);
    await tick();
    expect(finals(cb)).toBe(0);
    sockets[0]!.say(spoken('好。'));
    sockets[0]!.say(audio);
    await tick();
    expect(finals(cb)).toBe(1);
    sockets[0]!.say(spoken('今天我们'));
    await vi.advanceTimersByTimeAsync(1499);
    expect(finals(cb)).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(finals(cb)).toBe(2);
    await vi.advanceTimersByTimeAsync(10000);
    expect(cb.onSegmentCompleted).toHaveBeenCalledTimes(2);
    await engine.stop();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('does not count speech that needed no translation', async () => {
    const { cb, engine } = await startGemini();
    sockets[0]!.say(heard('已经是中文'));
    await vi.advanceTimersByTimeAsync(1500);
    expect(cb.onSegmentCompleted).not.toHaveBeenCalled();
    await engine.stop();
  });

  it('times the first reply from speech onset and ignores overlapping speech', async () => {
    const { cb, engine } = await startGemini();
    for (let i = 0; i < 20; i++) {
      engine.pushAudio(loud, 0.1);
      await vi.advanceTimersByTimeAsync(100);
    }
    for (let i = 0; i < 5; i++) {
      sockets[0]!.say(audio);
      await tick();
      engine.pushAudio(loud, 0.1);
      await vi.advanceTimersByTimeAsync(100);
    }
    expect(cb.onLatency.mock.calls).toEqual([[2000]]);
    await engine.stop();
  });
});
