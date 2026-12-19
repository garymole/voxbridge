import { resampleToInt16 } from '../audio/pcm';
import type { VideoAudioFormat } from '../shared/messages';

// AudioData frames need not line up with the engine's 100 ms packet boundary.
// Keep fractional packets across reads, but never across tracks or rate changes.
export class VideoPcmEncoder {
  private sourceRate = 0;
  private mono = new Float32Array(0);
  private plane = new Float32Array(0);
  private offset = 0;

  constructor(
    private readonly format: VideoAudioFormat,
    private readonly emit: (pcm: Int16Array) => void
  ) {}

  push(frame: AudioData): void {
    const { sampleRate, numberOfFrames, numberOfChannels } = frame;
    if (!numberOfFrames || !numberOfChannels || !sampleRate) return;
    if (sampleRate !== this.sourceRate) {
      this.sourceRate = sampleRate;
      this.mono = new Float32Array(Math.max(1, Math.round(sampleRate * this.format.chunkMs / 1000)));
      this.offset = 0;
    }
    if (this.plane.length < numberOfFrames) this.plane = new Float32Array(numberOfFrames);
    let pos = 0;
    while (pos < numberOfFrames) {
      const count = Math.min(numberOfFrames - pos, this.mono.length - this.offset);
      for (let channel = 0; channel < numberOfChannels; channel++) {
        frame.copyTo(this.plane, {
          format: 'f32-planar', planeIndex: channel, frameOffset: pos, frameCount: count,
        });
        for (let i = 0; i < count; i++) {
          const idx = this.offset + i;
          const prev = channel ? this.mono[idx]! : 0;
          this.mono[idx] = prev + this.plane[i]! / numberOfChannels;
        }
      }
      this.offset += count;
      pos += count;
      if (this.offset === this.mono.length) {
        this.emit(resampleToInt16(this.mono, sampleRate, this.format.sampleRate));
        this.offset = 0;
      }
    }
  }
}
