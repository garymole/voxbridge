import { base64ToBytes, computeRmsInt16, rmsToMeterLevel } from '../audio/pcm';
import { VIDEO_AUDIO_PORT, type VideoAudioFormat, type VideoAudioMessage } from '../shared/messages';
import type { CaptureSource } from '../shared/types';

// The tab mixer keeps control of playback. Only the input to translation is
// switched, and only after a non-silent packet from the selected tab arrives.
export class VideoInput {
  private port: chrome.runtime.Port | null = null;
  private mode: CaptureSource = 'tab';
  private since = 0;
  private rms = 0;

  constructor(private readonly push: (pcm: Int16Array, rms: number) => void) {}

  get source(): CaptureSource {
    const age = performance.now() - this.since;
    if ((this.mode === 'video' && age > 800) || (this.mode === 'detecting' && age > 2000)) {
      return 'unavailable';
    }
    return this.mode;
  }

  get meter() {
    return rmsToMeterLevel(this.rms);
  }

  tabAudio(pcm: Int16Array, rms: number): void {
    if (this.source !== 'video') this.push(pcm, rms);
  }

  close(): void {
    const port = this.port;
    this.port = null;
    this.mode = 'tab';
    this.rms = 0;
    port?.disconnect();
  }

  connect(port: chrome.runtime.Port, tabId: number | null, format: VideoAudioFormat | null): void {
    if (port.name !== VIDEO_AUDIO_PORT) return;
    const sender = port.sender;
    if (!format || tabId === null || sender?.id !== chrome.runtime.id ||
        sender.tab?.id !== tabId || sender.frameId !== 0) {
      port.disconnect();
      return;
    }
    this.close();
    this.port = port;
    const byteLength = Math.round(format.sampleRate * format.chunkMs / 1000) * 2;
    port.onDisconnect.addListener(() => {
      if (this.port === port) this.close();
    });
    port.onMessage.addListener((msg: VideoAudioMessage) => {
      if (this.port !== port || !msg) return;
      if (msg.type === 'tab' || msg.type === 'detecting' || msg.type === 'unavailable') {
        this.mode = msg.type;
        this.since = performance.now();
        return;
      }
      if (msg.type !== 'pcm' || this.mode === 'tab' || this.mode === 'unavailable' ||
          typeof msg.data !== 'string' || msg.data.length !== 4 * Math.ceil(byteLength / 3)) return;
      let bytes: Uint8Array;
      try {
        bytes = base64ToBytes(msg.data);
      } catch {
        return;
      }
      if (bytes.byteLength !== byteLength) return;
      const pcm = new Int16Array(bytes.buffer, bytes.byteOffset, byteLength / 2);
      this.rms = computeRmsInt16(pcm);
      if (this.mode !== 'video' && !this.rms) return;
      this.mode = 'video';
      this.since = performance.now();
      this.push(pcm, this.rms);
    });
    port.postMessage(format);
  }
}
