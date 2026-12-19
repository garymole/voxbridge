import { int16ToBase64 } from '../audio/pcm';
import { VIDEO_AUDIO_PORT, type VideoAudioFormat, type VideoAudioMessage } from '../shared/messages';
import { VideoPcmEncoder } from './video-pcm';

// Chrome exposes the audio processor on Window. Some browsers only implement
// the video-only WebCodecs version, or omit the API altogether.
type AudioProcessor = new (init: { track: MediaStreamTrack; maxBufferSize: number }) => {
  readable: ReadableStream<AudioData>;
};
type CapturableVideo = HTMLVideoElement & { captureStream?: () => MediaStream };

export function primaryVideo(): CapturableVideo | null {
  // Select the main player before checking mute, so an unrelated muted preview
  // can't replace the audio of a larger, unmuted player.
  let best: HTMLVideoElement | null = null;
  let largest = 0;
  for (const video of document.querySelectorAll('video')) {
    const rect = video.getBoundingClientRect();
    const w = Math.min(innerWidth, rect.right) - Math.max(0, rect.left);
    const h = Math.min(innerHeight, rect.bottom) - Math.max(0, rect.top);
    if (w <= 0 || h <= 0) continue;
    const style = getComputedStyle(video);
    if (style.visibility !== 'visible' || style.opacity === '0') continue;
    if (video.matches('#movie_player video.html5-main-video')) return video;
    if (w * h <= largest) continue;
    largest = w * h;
    best = video;
  }
  return best;
}

function isMutedPlayback(video: HTMLVideoElement): boolean {
  return video.isConnected && !video.paused && !video.ended && !video.seeking &&
    (video.muted || video.volume === 0);
}

function stopTracks(stream: MediaStream): void {
  for (const track of stream.getTracks()) track.stop();
}

export class MutedVideoCapture {
  private port: chrome.runtime.Port | null = null;
  private format: VideoAudioFormat | null = null;
  private events: AbortController | null = null;
  private video: CapturableVideo | null = null;
  private src = '';
  private stream: MediaStream | null = null;
  private reader: ReadableStreamDefaultReader<AudioData> | null = null;
  private nextScan = 0;
  private retryAt = 0;
  private lastFrame = 0;

  // The existing session heartbeat also catches SPA player replacement without
  // installing a document-wide mutation observer or a permanent timer.
  sync(enabled: boolean): void {
    if (!enabled) {
      this.disconnect();
      return;
    }
    if (this.port) {
      if (performance.now() >= this.nextScan) this.scan();
      return;
    }
    const port = chrome.runtime.connect({ name: VIDEO_AUDIO_PORT });
    this.port = port;
    port.onDisconnect.addListener(() => {
      void chrome.runtime.lastError;
      if (this.port === port) this.disconnect();
    });
    port.onMessage.addListener((format: VideoAudioFormat) => {
      if (this.port !== port || this.format) return;
      this.format = format;
      this.events = new AbortController();
      const signal = this.events.signal;
      for (const name of ['volumechange', 'playing', 'pause', 'emptied', 'ended', 'seeking', 'seeked']) {
        document.addEventListener(name, this.scan, { capture: true, signal });
      }
      window.addEventListener('pagehide', () => this.disconnect(), { signal });
      this.scan();
    });
  }

  private disconnect(): void {
    const port = this.port;
    this.port = null;
    this.format = null;
    this.events?.abort();
    this.events = null;
    this.reset();
    port?.disconnect();
  }

  private send(message: VideoAudioMessage): void {
    try {
      this.port?.postMessage(message);
    } catch {
      this.disconnect();
    }
  }

  private release(): void {
    const reader = this.reader;
    this.reader = null;
    void reader?.cancel().catch(() => {});
    if (this.stream) {
      this.stream.onaddtrack = null;
      stopTracks(this.stream);
    }
    this.stream = null;
  }

  private reset(): void {
    this.release();
    this.video = null;
    this.src = '';
    this.retryAt = 0;
  }

  private fail(retry: boolean): void {
    this.release();
    this.retryAt = retry ? performance.now() + 3000 : Infinity;
    this.send({ type: 'unavailable' });
  }

  private scan = (): void => {
    if (!this.format) return;
    const now = performance.now();
    this.nextScan = now + 650;
    const video = primaryVideo();
    if (!video || !isMutedPlayback(video)) {
      if (this.video) {
        this.reset();
        this.send({ type: 'tab' });
      }
      return;
    }
    if (this.video === video && this.src === video.currentSrc) {
      if (now < this.retryAt || (this.reader && now - this.lastFrame < 2000)) return;
    }
    this.reset();
    this.video = video;
    this.src = video.currentSrc;
    const Processor = (globalThis as { MediaStreamTrackProcessor?: AudioProcessor }).MediaStreamTrackProcessor;
    if (video.mediaKeys || video.srcObject || !video.captureStream || !Processor) {
      this.fail(false);
      return;
    }
    this.send({ type: 'detecting' });
    if (!this.format) return;
    try {
      const stream = video.captureStream();
      this.stream = stream;
      const [audio] = stream.getAudioTracks();
      for (const track of stream.getTracks()) if (track !== audio) track.stop();
      if (!audio) {
        this.fail(true);
        return;
      }
      // Chrome can dispatch addtrack for the audio already returned above.
      stream.onaddtrack = ({ track }) => {
        if (track !== audio) track.stop();
      };
      this.reader = new Processor({ track: audio, maxBufferSize: 16 }).readable.getReader();
      this.lastFrame = now;
      void this.read(this.reader, video, this.format);
    } catch (err) {
      this.fail(!(err instanceof DOMException && err.name === 'SecurityError'));
    }
  };

  private async read(
    reader: ReadableStreamDefaultReader<AudioData>, video: HTMLVideoElement, format: VideoAudioFormat
  ): Promise<void> {
    const encoder = new VideoPcmEncoder(format, pcm => {
      this.send({ type: 'pcm', data: int16ToBase64(pcm) });
    });
    try {
      while (reader === this.reader) {
        const { value, done } = await reader.read();
        if (done) break;
        try {
          if (reader !== this.reader) return;
          if (!isMutedPlayback(video) || video.currentSrc !== this.src) {
            this.scan();
            return;
          }
          this.lastFrame = performance.now();
          encoder.push(value);
        } finally {
          value.close();
        }
      }
    } catch {
      // An ended, inaccessible or replaced media track can reject a pending read.
    } finally {
      if (reader === this.reader) this.fail(true);
    }
  }
}
