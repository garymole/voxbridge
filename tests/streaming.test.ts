import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { encodeWavFromInt16, int16ToBase64 } from '../src/audio/pcm';
import { testEngineConnection } from '../src/engines/factory';
import {
  describeOpenRouterError, OpenRouterAudioEngine, readOpenRouterStream,
} from '../src/engines/openrouter-audio';
import { lowLatencyChatOptions, OpenAIPipelineEngine } from '../src/engines/openai-pipeline';
import type { TranslationEngine } from '../src/engines/types';
import { DEFAULT_SETTINGS } from '../src/shared/storage';

const config = {
  ...DEFAULT_SETTINGS.openrouterAudio, apiKey: 'mock', model: 'openai/gpt-audio', outputMode: 'native-audio' as const,
};
const settings = { ...DEFAULT_SETTINGS, engine: 'openrouter-audio' as const, openrouterAudio: config };
const frame = (data: string, transcript = '') =>
  'data: ' + JSON.stringify({ choices: [{ delta: { audio: { data, transcript } } }] }) + '\r\n\r\n';
const done = 'data: [DONE]\n\n';
const audio = (id: number) => new Response(frame(btoa(String.fromCharCode(id, 0)), String(id)) + done);
const tick = () => vi.advanceTimersByTimeAsync(0);
const request = vi.fn<typeof fetch>();
const voice = new Int16Array(1600).fill(1000);
const silent = new Int16Array(1600);

function send(engine: TranslationEngine, voiced = 6, pause = 6) {
  for (let i = 0; i < voiced; i++) engine.pushAudio(voice, 0.03);
  for (let i = 0; i < pause; i++) engine.pushAudio(silent, 0);
}

function callbacks() {
  return {
    onStatusDetail: vi.fn(), onPhaseChange: vi.fn(), onPcmAudioOut: vi.fn((_pcm: Int16Array, _rate: number) => 60),
    onTranscriptUpdate: vi.fn(), onSegmentCompleted: vi.fn(), onDiscardDraft: vi.fn(),
    onBrowserTtsOut: vi.fn(), onEncodedAudioOut: vi.fn(), onLatency: vi.fn(),
    onSegmentSkipped: vi.fn(), onSegmentEmpty: vi.fn(),
  };
}

function deferred() {
  let resolve!: (response: Response) => void;
  const promise = new Promise<Response>((accept) => { resolve = accept; });
  return { promise, resolve };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  vi.stubGlobal('fetch', request.mockReset());
  vi.stubGlobal('chrome', { runtime: { getURL: (name: string) => 'chrome-extension://test/' + name } });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('OpenRouter connection and streaming PCM', () => {
  it('sends the WAV probe through the live request and offers a playable WAV preview', async () => {
    const wav = encodeWavFromInt16(voice, 16000);
    const pcm = new Int16Array(4800).fill(1024);
    request.mockResolvedValueOnce(new Response(wav))
      .mockResolvedValueOnce(new Response(frame(int16ToBase64(pcm)) + done));
    const result = await testEngineConnection(settings);
    expect(request.mock.calls[0]?.[0]).toBe('chrome-extension://test/probe.wav');
    const body = JSON.parse(String(request.mock.calls[1]?.[1]?.body));
    expect(body.messages[1].content[1].input_audio.format).toBe('wav');
    expect(atob(body.messages[1].content[1].input_audio.data).slice(0, 4)).toBe('RIFF');
    expect(result.ok).toBe(true);
    expect(result.preview?.type).toBe('audio/wav');
    expect(result.preview?.size).toBe(44 + pcm.byteLength);
  });

  it.each([
    ['empty', done],
    ['digital silence', frame('AAAAAA==') + done],
    ['invalid base64', frame('###') + done],
    ['incomplete sample', frame('AQ==') + done],
    ['text only', 'data: {"choices":[{"delta":{"content":"test"}}]}\n' + done],
    ['provider error', 'data: {"error":{"message":"upstream"}}\n'],
    ['error within choice', 'data: {"choices":[{"finish_reason":"error"}]}\n'],
  ])('rejects %s on both probe and live paths', async (_label, body) => {
    request.mockResolvedValueOnce(new Response(encodeWavFromInt16(voice, 16000)))
      .mockImplementation(async () => new Response(body));
    expect((await testEngineConnection(settings)).ok).toBe(false);
    expect(request).toHaveBeenCalledTimes(2); // The probe reports the first failure.
    const cb = callbacks();
    const engine = new OpenRouterAudioEngine(config, settings.translation, cb);
    await engine.start();
    send(engine);
    await vi.advanceTimersByTimeAsync(60000);
    expect(cb.onPhaseChange).toHaveBeenLastCalledWith('error', expect.any(String));
    expect(cb.onSegmentSkipped).toHaveBeenCalledOnce();
    expect(cb.onSegmentCompleted).not.toHaveBeenCalled();
    expect(cb.onPcmAudioOut).not.toHaveBeenCalled();
    await engine.stop();
  });

  it('handles split UTF-8, CRLF, odd PCM fragments and a final line without newline', async () => {
    const data = new TextEncoder().encode(': keepalive\r\n' + frame('AQID', '早') + frame('BA==', '安').trim());
    const res = new Response(new ReadableStream({
      start(c) {
        for (const byte of data) c.enqueue(new Uint8Array([byte]));
        c.close();
      },
    }));
    const samples: number[] = [];
    const text = await readOpenRouterStream(res, new AbortController().signal, async (pcm) => {
      samples.push(...pcm);
    });
    expect(text).toBe('早安');
    expect(samples).toEqual([513, 1027]);
  });

  it('finishes on [DONE] without waiting for the server to disconnect', async () => {
    const cancel = vi.fn();
    const res = new Response(new ReadableStream({
      start(c) { c.enqueue(new TextEncoder().encode(frame('AQI=', '译文') + done)); },
      cancel,
    }));
    await expect(readOpenRouterStream(res, new AbortController().signal, async () => {})).resolves.toBe('译文');
    expect(cancel).toHaveBeenCalledOnce();
  });

  it('rejects a tiny nonzero fragment instead of reporting zero seconds of test speech', async () => {
    request.mockResolvedValueOnce(new Response(encodeWavFromInt16(voice, 16000)))
      .mockResolvedValueOnce(audio(1));
    const result = await testEngineConnection(settings);
    expect(result.ok).toBe(false);
    expect(result.preview).toBeUndefined();
  });

  it('cancels a stalled probe stream after 15 seconds', async () => {
    const cancel = vi.fn();
    request.mockResolvedValueOnce(new Response(encodeWavFromInt16(voice, 16000)))
      .mockResolvedValueOnce(new Response(new ReadableStream({ cancel })));
    const probe = testEngineConnection(settings);
    await vi.advanceTimersByTimeAsync(15000);
    expect(await probe).toMatchObject({ ok: false, detail: expect.stringContaining('超时') });
    expect(cancel).toHaveBeenCalledOnce();
  });

  it('honors the selected text mode even when the model ID contains audio', async () => {
    request.mockResolvedValueOnce(new Response(encodeWavFromInt16(voice, 16000)))
      .mockResolvedValueOnce(Response.json({ choices: [{ message: { content: '' } }] }));
    const result = await testEngineConnection({
      ...settings, openrouterAudio: { ...config, outputMode: 'text-browser-tts' },
    });
    expect(JSON.parse(String(request.mock.calls[1]?.[1]?.body)).stream).toBeUndefined();
    expect(result.ok).toBe(false);
  });

  const realtimeOnly = () => Response.json({ error: {
    message: 'This model is only available through the Realtime API. Connect over the realtime WebSocket endpoint instead.',
    code: 404,
    metadata: { routing_funnel: [{ step: 'Initial Endpoints', endpoint_count: 2 }] },
  } }, { status: 404 });

  it('names the translation model and its field when it only supports the Realtime API', async () => {
    request.mockResolvedValueOnce(new Response(encodeWavFromInt16(voice, 16000)))
      .mockResolvedValueOnce(realtimeOnly());
    const { ok, detail } = await testEngineConnection({
      ...settings, openrouterAudio: { ...config, model: 'google/gemini-3.8-live' },
    });
    expect(ok).toBe(false);
    expect(detail).toContain('「多模态模型 ID」中的 google/gemini-3.8-live 只支持实时接口');
    expect(detail).not.toContain('routing_funnel');
  });

  it('names the TTS model when that is the one that only supports the Realtime API', async () => {
    request.mockResolvedValueOnce(new Response(encodeWavFromInt16(voice, 16000)))
      .mockResolvedValueOnce(Response.json({ choices: [{ message: { content: '早上好' } }] }))
      .mockResolvedValueOnce(realtimeOnly());
    const { ok, detail } = await testEngineConnection({
      ...settings,
      openrouterAudio: { ...config, outputMode: 'text-api-tts', ttsModel: 'x-ai/grok-voice' },
    });
    expect(ok).toBe(false);
    expect(detail).toContain('「TTS 模型」中的 x-ai/grok-voice 只支持实时接口');
  });

  it.each([
    ['the message', '{"error":{"message":"No auth credentials found","code":401}}', 'No auth credentials found'],
    ['the upstream cause', '{"error":{"message":"Provider returned error","metadata":{"raw":"voice not found"}}}',
      'Provider returned error voice not found'],
    ['a structured cause', '{"error":{"message":"Provider returned error","metadata":{"raw":{"code":7}}}}',
      'Provider returned error {"code":7}'],
    ['plain text', 'Bad Gateway', 'Bad Gateway'],
    ['JSON without error details', '{"error":"nope"}', '{"error":"nope"}'],
    ['JSON null', 'null', 'null'],
    ['a long body, shortened', 'x'.repeat(500), 'x'.repeat(240)],
  ])('reports %s for other HTTP failures', (_name, body, reason) => {
    expect(describeOpenRouterError(502, body, 'a/b', 'TTS 模型')).toBe(`a/b 请求失败（HTTP 502）：${reason}`);
  });
});

describe('Ordered capture and playback', () => {
  it('does not count failed requests and recovers on a new successful segment', async () => {
    request.mockResolvedValueOnce(new Response('bad key', { status: 401 })).mockResolvedValueOnce(audio(2));
    const cb = callbacks();
    const engine = new OpenRouterAudioEngine(config, settings.translation, cb);
    await engine.start();
    send(engine);
    await tick();
    expect(cb.onPhaseChange).toHaveBeenLastCalledWith('error', expect.stringContaining('401'));
    expect(cb.onSegmentCompleted).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(60000);
    expect(request).toHaveBeenCalledOnce(); // A wrong key is not worth repeating.
    expect(cb.onSegmentSkipped).toHaveBeenCalledExactlyOnceWith(1000);
    send(engine);
    await tick();
    expect(cb.onPhaseChange).toHaveBeenLastCalledWith('running', null);
    expect(cb.onSegmentCompleted).toHaveBeenCalledOnce();
    await engine.stop();
  });

  const clip = (call: number) => {
    const body = JSON.parse(String(request.mock.calls[call]?.[1]?.body));
    const bytes = Uint8Array.from(atob(body.messages.at(-1).content[1].input_audio.data), (c) => c.charCodeAt(0));
    return new Int16Array(bytes.buffer, 44);
  };
  const voicedChunks = (call: number) => clip(call).filter((sample) => sample !== 0).length / voice.length;

  it('repeats a hung request and loses nothing said in the meantime', async () => {
    let id = 1;
    request.mockReturnValueOnce(deferred().promise).mockImplementation(async () => audio(++id));
    const cb = callbacks();
    const engine = new OpenRouterAudioEngine(config, settings.translation, cb);
    await engine.start();
    for (let i = 0; i < 12; i++) send(engine);
    await vi.advanceTimersByTimeAsync(11900);
    expect(request).toHaveBeenCalledTimes(2);
    expect(cb.onPcmAudioOut).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(100);
    expect(request.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
    expect(cb.onStatusDetail).toHaveBeenLastCalledWith(expect.stringContaining('请求超过 12 秒'));
    await vi.advanceTimersByTimeAsync(1000);
    // Request 3 repeats phrase 1, which still plays before phrase 2. Request 4 carries the other ten.
    expect(request).toHaveBeenCalledTimes(4);
    expect(clip(2)).toEqual(clip(0));
    expect([0, 1, 3].map(voicedChunks)).toEqual([6, 6, 60]);
    expect(cb.onPcmAudioOut.mock.calls.map(([pcm]) => pcm[0])).toEqual([3, 2, 4]);
    expect(cb.onSegmentSkipped).not.toHaveBeenCalled();
    expect(cb.onPhaseChange).not.toHaveBeenCalledWith('error', expect.anything());
    expect(vi.getTimerCount()).toBe(0);
    await engine.stop();
  });

  it('keeps retrying through a 20 second outage', async () => {
    const start = performance.now();
    request.mockImplementation(async () => {
      if (performance.now() - start < 20000) throw new TypeError('Failed to fetch');
      return audio(1);
    });
    const cb = callbacks();
    const engine = new OpenRouterAudioEngine(config, settings.translation, cb);
    await engine.start();
    send(engine);
    await vi.advanceTimersByTimeAsync(30000);
    expect(cb.onSegmentCompleted).toHaveBeenCalledOnce();
    expect(cb.onSegmentSkipped).not.toHaveBeenCalled();
    await engine.stop();
  });

  it('reports what it could not translate once retries are used up', async () => {
    request.mockImplementation(async () => new Response('busy', { status: 503 }));
    const cb = callbacks();
    const engine = new OpenRouterAudioEngine(config, settings.translation, cb);
    await engine.start();
    send(engine);
    await vi.advanceTimersByTimeAsync(40000);
    expect(cb.onSegmentSkipped).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(20000);
    expect(cb.onSegmentSkipped).toHaveBeenCalledExactlyOnceWith(1000);
    expect(cb.onPhaseChange).toHaveBeenLastCalledWith('error', expect.stringMatching(/503.*已重试 \d+ 次/));
    expect(vi.getTimerCount()).toBe(0);
    await engine.stop();
  });

  it('drops and reports the oldest speech only after two minutes are waiting', async () => {
    request.mockReturnValue(deferred().promise);
    const cb = callbacks();
    const engine = new OpenRouterAudioEngine(config, settings.translation, cb);
    await engine.start();
    for (let i = 0; i < 102; i++) send(engine); // Two in flight, 100 waiting at 1.2 seconds each.
    expect(cb.onSegmentSkipped).not.toHaveBeenCalled();
    send(engine);
    expect(cb.onSegmentSkipped).toHaveBeenCalledExactlyOnceWith(1200);
    expect(cb.onPhaseChange).toHaveBeenLastCalledWith('error', expect.stringContaining('2 分钟'));
    await engine.stop();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('repeats only the failed speech step and waits as long as the server asks', async () => {
    const translated = async () => Response.json({ choices: [{ message: { content: '早上好' } }] });
    request.mockImplementationOnce(translated)
      .mockResolvedValueOnce(new Response('slow down', { status: 429, headers: { 'retry-after': '5' } }))
      .mockResolvedValueOnce(new Response('')) // An empty file is a failure too.
      .mockResolvedValueOnce(new Response('audio'));
    const cb = callbacks();
    const engine = new OpenRouterAudioEngine({ ...config, outputMode: 'text-api-tts' }, settings.translation, cb);
    await engine.start();
    send(engine);
    await vi.advanceTimersByTimeAsync(4900);
    expect(request).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(5000);
    expect(request.mock.calls.map(([url]) => String(url).split('/').at(-1)))
      .toEqual(['completions', 'speech', 'speech', 'speech']);
    expect(cb.onEncodedAudioOut).toHaveBeenCalledOnce();
    expect(cb.onSegmentCompleted).toHaveBeenCalledOnce();
    await engine.stop();
  });

  it('counts an empty translation, which may be music or an omission', async () => {
    request.mockResolvedValueOnce(Response.json({ choices: [{ message: { content: ' ' } }] }));
    const cb = callbacks();
    const engine = new OpenRouterAudioEngine({ ...config, outputMode: 'text-api-tts' }, settings.translation, cb);
    await engine.start();
    send(engine);
    await tick();
    expect(cb.onSegmentEmpty).toHaveBeenCalledOnce();
    expect(cb.onSegmentCompleted).not.toHaveBeenCalled();
    expect(cb.onSegmentSkipped).not.toHaveBeenCalled();
    await engine.stop();
  });

  it('discards drafts and fails a partially delivered stream if a later error arrives', async () => {
    request.mockResolvedValueOnce(new Response(frame('AQI=', '半句') + 'data: {"error":{"message":"failed"}}\n'));
    const cb = callbacks();
    const engine = new OpenRouterAudioEngine(config, settings.translation, cb);
    await engine.start();
    send(engine);
    await tick();
    expect(cb.onPcmAudioOut).toHaveBeenCalledOnce();
    expect(cb.onDiscardDraft).toHaveBeenCalledOnce();
    expect(cb.onSegmentCompleted).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(60000);
    expect(request).toHaveBeenCalledOnce(); // Repeating it would speak the first half twice.
    expect(cb.onSegmentSkipped).toHaveBeenCalledOnce();
    await engine.stop();
  });

  it('clears pending, half-captured, in-flight and out-of-order work without replay', async () => {
    const late = deferred();
    request.mockReturnValueOnce(late.promise).mockResolvedValueOnce(audio(2)).mockResolvedValueOnce(audio(3));
    const cb = callbacks();
    const engine = new OpenRouterAudioEngine(config, settings.translation, cb);
    await engine.start();
    send(engine); send(engine); send(engine); send(engine, 5, 0);
    await tick();
    engine.clearQueue();
    expect(request.mock.calls.every(([, opts]) => opts?.signal?.aborted)).toBe(true);
    send(engine, 0, 6);
    late.resolve(audio(1));
    await tick();
    expect(cb.onPcmAudioOut).not.toHaveBeenCalled();
    expect(cb.onTranscriptUpdate).not.toHaveBeenCalled();
    send(engine);
    await tick();
    expect(cb.onPcmAudioOut).toHaveBeenCalledWith(new Int16Array([3]), 24000);
    expect(cb.onSegmentCompleted).toHaveBeenCalledOnce();
    expect(cb.onPhaseChange).not.toHaveBeenCalledWith('error', expect.anything());
    await engine.stop();
  });

  it('includes capture, network, and initial playback buffering in latency', async () => {
    const result = deferred();
    request.mockReturnValueOnce(result.promise);
    const cb = callbacks();
    const engine = new OpenRouterAudioEngine(config, settings.translation, cb);
    await engine.start();
    send(engine, 29, 0);
    expect(request).not.toHaveBeenCalled();
    send(engine, 1, 0);
    expect(request).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(350);
    result.resolve(audio(1));
    await tick();
    expect(cb.onLatency).toHaveBeenCalledWith(3410, { captureMs: 3000, requestMs: 350, queueMs: 60 });
    await engine.stop();
  });

  it('excludes quiet pre-roll from the duration since voice onset', async () => {
    request.mockResolvedValueOnce(audio(1));
    const cb = callbacks();
    const engine = new OpenRouterAudioEngine(config, settings.translation, cb);
    await engine.start();
    send(engine, 0, 5);
    send(engine, 6, 4);
    await tick();
    expect(cb.onLatency).toHaveBeenCalledWith(1060, { captureMs: 1000, requestMs: 0, queueMs: 60 });
    await engine.stop();
  });

  it('stops a live reader without replaying the old turn after restart', async () => {
    const cancel = vi.fn();
    request.mockResolvedValueOnce(new Response(new ReadableStream({ cancel })))
      .mockResolvedValueOnce(audio(2));
    const cb = callbacks();
    const engine = new OpenRouterAudioEngine(config, settings.translation, cb);
    await engine.start();
    send(engine);
    await tick();
    await engine.stop();
    await engine.start();
    send(engine);
    await vi.advanceTimersByTimeAsync(15000);
    expect(cancel).toHaveBeenCalledOnce();
    expect(cb.onSegmentCompleted).toHaveBeenCalledOnce();
    expect(cb.onPhaseChange).not.toHaveBeenCalledWith('error', expect.anything());
    expect(vi.getTimerCount()).toBe(0);
    await engine.stop();
  });

  it('does not count a failed TTS decode as success', async () => {
    request.mockResolvedValueOnce(Response.json({ choices: [{ message: { content: '早上好' } }] }))
      .mockResolvedValueOnce(new Response('bad mp3'));
    const cb = callbacks();
    cb.onEncodedAudioOut.mockRejectedValueOnce(new Error('decode failed'));
    const engine = new OpenRouterAudioEngine({ ...config, outputMode: 'text-api-tts' }, settings.translation, cb);
    await engine.start();
    send(engine);
    await tick();
    expect(cb.onPhaseChange).toHaveBeenLastCalledWith('error', expect.stringContaining('decode failed'));
    expect(cb.onSegmentCompleted).not.toHaveBeenCalled();
    await engine.stop();
  });

  it.each([
    ['google/gemini-3.8-flash-lite-tts', 'wav', 'audio/wav'],
    ['x-ai/grok-voice-tts-1.0', 'mp3', 'audio/mpeg'],
  ])('asks %s for %s, the format OpenRouter accepts for it', async (ttsModel, format, type) => {
    vi.stubGlobal('OfflineAudioContext', class {
      decodeAudioData = async () => ({ getChannelData: () => new Float32Array([0.5]) });
    });
    request.mockResolvedValueOnce(new Response(encodeWavFromInt16(voice, 16000)))
      .mockResolvedValueOnce(Response.json({ choices: [{ message: { content: '早上好' } }] }))
      .mockResolvedValueOnce(new Response('audio'));
    const result = await testEngineConnection({
      ...settings, openrouterAudio: { ...config, outputMode: 'text-api-tts', ttsModel },
    });
    expect(String(request.mock.calls[2]?.[0])).toContain('/audio/speech');
    expect(JSON.parse(String(request.mock.calls[2]?.[1]?.body))).toMatchObject({
      model: ttsModel, voice: 'Kore', response_format: format,
    });
    expect(result).toMatchObject({ ok: true, preview: { type } });
  });

  it.each([
    ['gpt-transcribe', 'gpt-6-luna', 'languages[]', 'language', { reasoning_effort: 'none' }],
    ['whisper-large-v3-turbo', 'deepseek-flash', 'language', 'languages[]', { thinking: { type: 'disabled' } }],
  ])('sends %s and %s the fields they document', async (asrModel, llmModel, used, unused, options) => {
    request.mockResolvedValueOnce(Response.json({ text: 'Hello there!' }))
      .mockResolvedValueOnce(Response.json({ choices: [{ message: { content: '你好！' } }] }));
    const cb = callbacks();
    const engine = new OpenAIPipelineEngine(
      { ...settings.openaiPipeline, apiKey: 'mock', asrModel, llmModel },
      { ...settings.translation, sourceLanguage: 'en' }, cb
    );
    await engine.start();
    send(engine);
    await tick();
    const form = request.mock.calls[0]?.[1]?.body as FormData;
    expect(form.get('model')).toBe(asrModel);
    expect(form.get(used)).toBe('en');
    expect(form.has(unused)).toBe(false);
    expect(JSON.parse(String(request.mock.calls[1]?.[1]?.body))).toMatchObject({ model: llmModel, ...options });
    expect(cb.onBrowserTtsOut).toHaveBeenCalledWith('你好！', 'zh-CN', expect.any(AbortSignal), 0);
    expect(cb.onSegmentCompleted).toHaveBeenCalledOnce();
    await engine.stop();
  });

  it('sends no vendor-specific switches to other compatible models', () => {
    expect(lowLatencyChatOptions('Qwen/Qwen2.5-7B-Instruct')).toEqual({});
    expect(lowLatencyChatOptions('deepseek-ai/DeepSeek-V3')).toEqual({});
  });

  it('aborts a pending ASR before it can submit stale text for translation', async () => {
    const late = deferred();
    request.mockReturnValueOnce(late.promise);
    const cb = callbacks();
    const engine = new OpenAIPipelineEngine(
      { ...settings.openaiPipeline, apiKey: 'mock', ttsProvider: 'browser-speech' }, settings.translation, cb
    );
    await engine.start();
    send(engine);
    engine.clearQueue();
    late.resolve(Response.json({ text: 'Hello there!' }));
    await tick();
    expect(request.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
    expect(request).toHaveBeenCalledOnce();
    expect(cb.onSegmentCompleted).not.toHaveBeenCalled();
    await engine.stop();
  });
});
