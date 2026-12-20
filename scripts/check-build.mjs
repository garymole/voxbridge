// Exercise the packaged AudioWorklet and offscreen bundle without real tabs, keys or network.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const file = name => readFileSync(new URL('../dist/' + name, import.meta.url));
const manifest = JSON.parse(file('manifest.json'));
for (const path of [
  manifest.background.service_worker, manifest.action.default_popup,
  manifest.options_ui.page, ...Object.values(manifest.icons), 'content.css', 'content.js',
]) assert(file(path).length > 0, path);
for (const name of ['options', 'popup', 'offscreen']) {
  const html = file(name + '.html').toString();
  for (const [, path] of html.matchAll(/(?:src|href)="([^"]+)"/g)) assert(file(path).length > 0, path);
  const ids = [...html.matchAll(/\bid="([^"]+)"/g)].map(match => match[1]);
  assert.equal(new Set(ids).size, ids.length, 'Duplicate element ID in ' + name);
  for (const [, id] of file(name + '.js').toString().matchAll(/byId\("([^"]+)"\)/g)) {
    assert(ids.includes(id), name + ': missing #' + id);
  }
}
const sample = file('probe.wav');
assert.equal(sample.toString('ascii', 0, 4), 'RIFF');
assert.equal(sample.readUInt32LE(24), 16000);
assert.equal(sample.readUInt16LE(22), 1);
assert.equal(sample.readUInt16LE(34), 16);
assert.equal(sample.length, sample.readUInt32LE(40) + 44);
assert(sample.subarray(44).some(byte => byte !== 0));

let Processor, worklet, listener, lastState;
let releaseFirst;
const requests = [];
const scheduled = [];
const noop = () => {};
const node = () => ({ connect: noop, disconnect: noop });
const param = () => ({ value: 0, setTargetAtTime: noop });
class AudioContext {
  currentTime = 0;
  state = 'running';
  audioWorklet = { addModule: async () => {} };
  createMediaStreamSource = node;
  createAnalyser = node;
  createGain = () => ({ ...node(), gain: param() });
  createDynamicsCompressor = () => ({
    ...node(), threshold: param(), knee: param(), ratio: param(), attack: param(), release: param(),
  });
  createBuffer = (_, length, rate) => ({
    getChannelData: () => new Float32Array(length), duration: length / rate,
  });
  createBufferSource = () => ({
    ...node(), playbackRate: param(), start: time => scheduled.push(time), stop: noop,
  });
  close = async () => {};
}

runInNewContext(file('pcm-capture-worklet.js').toString(), {
  sampleRate: 48000, AudioWorkletProcessor: class { port = {}; },
  registerProcessor: (_, cls) => { Processor = cls; },
});
class AudioWorkletNode {
  port = { postMessage: noop };
  connect = noop;
  disconnect = noop;
  constructor(_, name, options) {
    assert.equal(name, 'pcm-capture-worklet');
    worklet = new Processor(options);
    worklet.port.postMessage = data => this.port.onmessage({ data });
  }
}
const track = { stop: noop };
const reply = () => new Response('data: {"choices":[{"delta":{"audio":{"data":"AQACAA==","transcript":"早上好"}}}]}\n\ndata: [DONE]\n\n');
runInNewContext(file('offscreen.js').toString(), {
  AbortController, AbortSignal, DOMException, performance, console, TextDecoder, btoa, atob, structuredClone,
  clearInterval, clearTimeout, setTimeout, window: { setInterval: noop, setTimeout },
  navigator: { mediaDevices: { getUserMedia: async () => ({
    getAudioTracks: () => [track], getTracks: () => [track],
  }) } },
  chrome: { runtime: {
    getURL: path => path,
    onConnect: { addListener: noop },
    onMessage: { addListener: fn => { listener = fn; } },
    sendMessage: async event => { lastState = structuredClone(event.state); },
  } },
  AudioContext, AudioWorkletNode,
  fetch: async (_, options) => {
    const clip = JSON.parse(options.body).messages.at(-1).content[1].input_audio;
    requests.push({ wav: Buffer.from(clip.data, 'base64'), signal: options.signal });
    if (requests.length === 1) return new Promise(resolve => { releaseFirst = resolve; });
    return reply();
  },
});
const send = (type, fields = {}) => new Promise(resolve => listener({ type, ...fields }, {}, resolve));
const settle = () => new Promise(resolve => setImmediate(resolve));
const settings = {
  engine: 'openrouter-audio',
  openrouterAudio: {
    apiKey: 'mock', baseUrl: 'https://example.invalid', model: 'mock', outputMode: 'native-audio',
    vadThreshold: 0.0035, vadSilenceMs: 400, vadMinSpeechMs: 350, vadMaxSegmentMs: 3000,
  },
  translation: { sourceLanguage: 'en', targetLanguage: 'zh-CN', glossary: '', style: 'concise' },
  audio: { originalVolume: 0.75, dubVolume: 1, speechRate: 1, autoDucking: true, duckedOriginalVolume: 0.1 },
};
assert((await send('OFFSCREEN_START', { settings, streamId: 'mock', tabId: 1 })).ok);
function feedSpeech() {
  // Feed the actual test clip as a 48 kHz stereo source followed by silence.
  for (let offset = 0; offset < 48000 * 3; offset += 128) {
    const pcm = Float32Array.from({ length: 128 }, (_, i) => {
      const position = 44 + Math.floor((offset + i) / 3) * 2;
      return position < sample.length ? sample.readInt16LE(position) / 32768 : 0;
    });
    worklet.process([[pcm, pcm]]);
  }
}
feedSpeech();
feedSpeech();
await settle();
assert.equal(requests.length, 2);
assert.equal(requests[0].wav.readUInt32LE(24), 16000);
assert.equal(scheduled.length, 0);
assert((await send('OFFSCREEN_CLEAR_QUEUE')).ok);
assert(requests.every(req => req.signal.aborted));
releaseFirst(reply());
await settle();
assert.equal(scheduled.length, 0, 'Cleared response replayed');
assert.equal(lastState.segmentsTranslated, 0);
feedSpeech();
await settle();
assert.equal(scheduled.length, 1);
assert.equal(lastState.segmentsTranslated, 1);
assert.equal(lastState.lastTranslatedText, '早上好');
assert(lastState.latencyDetail.captureMs > 0 && lastState.latencyDetail.queueMs >= 60);
assert((await send('OFFSCREEN_STOP')).ok);
assert.equal(lastState.phase, 'idle');
console.log('[VoxBridge] Verified extension files, 48 kHz capture, clear, replay prevention and recovery.');
