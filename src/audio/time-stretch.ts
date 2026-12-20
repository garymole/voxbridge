/**
 * Pitch-preserving streaming Time-Scale Modification (TSM) using WSOLA
 * (Waveform Similarity Overlap-Add, Verhelst & Roelands 1993).
 *
 * Pure DSP with zero DOM/WebAudio dependencies. Keeps vocal pitch and
 * formants intact across playback speed changes (0.5x - 2.0x) and across
 * arbitrary streaming PCM chunk boundaries as well as complete TTS buffers.
 */

export const RATE_EPSILON = 1e-3;
export const MIN_STRETCH_RATE = 0.5;
export const MAX_STRETCH_RATE = 2.0;

// Tuned for human speech (fundamental F0 ~50-400 Hz):
// - 12 ms synthesis hop / 24 ms Hann window: crisp consonants, smooth crossfades,
//   and 24 ms correlation template covers 2 full pitch cycles of an 83 Hz voice.
// - +/-12 ms search tolerance (24 ms total span): covers pitch periods down to ~47 Hz.
// - 2.5 ms main-lobe exclusion: prevents edge-riding phase comb artifacts when the
//   natural continuation exits the search window.
const HOP_SEC = 0.012;
const DELTA_SEC = 0.012;
const MIN_JUMP_SEC = 0.0025;
const COARSE_TARGET_HZ = 6000;
const SILENCE_ENERGY_PER_SAMPLE = 1e-8; // ~ -80 dBFS
const COMPACT_THRESHOLD_SAMPLES = 4096;

export function clampStretchRate(rate: number): number {
  if (!Number.isFinite(rate)) return 1;
  return Math.max(MIN_STRETCH_RATE, Math.min(MAX_STRETCH_RATE, rate));
}

export function isUnityRate(rate: number): boolean {
  return Math.abs(clampStretchRate(rate) - 1) < RATE_EPSILON;
}

/**
 * Stateful streaming WSOLA time-stretcher supporting mono and phase-locked
 * multi-channel audio, arbitrary incoming chunk sizes, and live rate changes.
 */
export class StreamingTimeStretcher {
  readonly sampleRate: number;
  readonly numChannels: number;

  private readonly hopSize: number;
  private readonly windowSize: number;
  private readonly delta: number;
  private readonly minJump: number;
  private readonly decim: number;
  private readonly winRise: Float32Array;
  private readonly winFall: Float32Array;

  private buffers: Float32Array[];
  private bufLen = 0;
  private readonly overlapTail: Float32Array[];
  private initialized = false;
  private prevStart = 0;
  private inputPos = 0;

  // Reusable scratch buffers to avoid per-hop allocations
  private monoScratch = new Float32Array(0);
  private coarseTemplate = new Float32Array(0);
  private coarseSearch = new Float32Array(0);

  constructor(sampleRate: number, numChannels = 1) {
    if (!Number.isFinite(sampleRate) || sampleRate < 1000) {
      throw new Error(`Invalid sampleRate: ${sampleRate}`);
    }
    this.sampleRate = sampleRate;
    this.numChannels = Math.max(1, Math.floor(numChannels));

    this.hopSize = Math.max(32, Math.round(sampleRate * HOP_SEC));
    this.windowSize = this.hopSize * 2;
    this.delta = Math.max(32, Math.round(sampleRate * DELTA_SEC));
    this.minJump = Math.max(
      8,
      Math.min(Math.floor(this.delta / 2), Math.round(sampleRate * MIN_JUMP_SEC))
    );
    this.decim = Math.max(1, Math.round(sampleRate / COARSE_TARGET_HZ));

    this.winRise = new Float32Array(this.hopSize);
    this.winFall = new Float32Array(this.hopSize);
    for (let i = 0; i < this.hopSize; i++) {
      const r = 0.5 * (1 - Math.cos((Math.PI * i) / this.hopSize));
      this.winRise[i] = r;
      this.winFall[i] = 1 - r;
    }

    const initialCap = this.windowSize * 4;
    this.buffers = Array.from({ length: this.numChannels }, () => new Float32Array(initialCap));
    this.overlapTail = Array.from({ length: this.numChannels }, () => new Float32Array(this.hopSize));
  }

  hasPending(): boolean {
    return this.bufLen > 0;
  }

  reset(): void {
    this.bufLen = 0;
    this.initialized = false;
    this.prevStart = 0;
    this.inputPos = 0;
    for (let c = 0; c < this.numChannels; c++) {
      this.overlapTail[c]!.fill(0);
    }
  }

  /**
   * Feeds a chunk of equal-length per-channel Float32 PCM samples and returns
   * all ready time-stretched output samples. Retains a short lookahead tail
   * (~24-48 ms) so consecutive streaming chunks splice seamlessly.
   */
  process(channels: Float32Array[], rate: number): Float32Array[] {
    if (channels.length !== this.numChannels) {
      throw new Error(`Expected ${this.numChannels} channel(s), got ${channels.length}`);
    }
    const chunkLen = channels[0]?.length ?? 0;
    if (chunkLen === 0) {
      return this.emptyOutput();
    }

    const safeRate = clampStretchRate(rate);
    this.appendInput(channels, chunkLen);
    return this.synthesize(safeRate, false);
  }

  /**
   * Drains all buffered lookahead samples seamlessly up to the exact end of
   * the last fed chunk and resets internal state for the next utterance.
   */
  flush(rate: number): Float32Array[] {
    if (this.bufLen === 0) {
      this.reset();
      return this.emptyOutput();
    }

    const safeRate = clampStretchRate(rate);
    const out = this.synthesize(safeRate, true);
    this.reset();
    return out;
  }

  private emptyOutput(): Float32Array[] {
    return Array.from({ length: this.numChannels }, () => new Float32Array(0));
  }

  private appendInput(channels: Float32Array[], chunkLen: number): void {
    const needed = this.bufLen + chunkLen;
    if (needed > this.buffers[0]!.length) {
      let nextCap = this.buffers[0]!.length;
      while (nextCap < needed) nextCap *= 2;
      for (let c = 0; c < this.numChannels; c++) {
        const grown = new Float32Array(nextCap);
        grown.set(this.buffers[c]!.subarray(0, this.bufLen));
        this.buffers[c] = grown;
      }
    }
    for (let c = 0; c < this.numChannels; c++) {
      this.buffers[c]!.set(channels[c]!.subarray(0, chunkLen), this.bufLen);
    }
    this.bufLen = needed;
  }

  private synthesize(rate: number, flushing: boolean): Float32Array[] {
    if (!this.initialized && this.bufLen < this.windowSize) {
      if (!flushing) return this.emptyOutput();
      // Utterance shorter than one window: emit verbatim without distortion.
      return Array.from({ length: this.numChannels }, (_, c) =>
        this.buffers[c]!.slice(0, this.bufLen)
      );
    }

    const estRemainingIn = Math.max(0, this.bufLen - this.inputPos);
    let outCap = Math.max(
      this.windowSize * 2,
      Math.ceil(estRemainingIn / rate) + this.windowSize * 2
    );
    let out = Array.from({ length: this.numChannels }, () => new Float32Array(outCap));
    let outLen = 0;

    const ensureOutCapacity = (extra: number) => {
      if (outLen + extra <= outCap) return;
      while (outCap < outLen + extra) outCap *= 2;
      for (let c = 0; c < this.numChannels; c++) {
        const grown = new Float32Array(outCap);
        grown.set(out[c]!.subarray(0, outLen));
        out[c] = grown;
      }
    };

    if (!this.initialized) {
      // Emit the first half-window verbatim (no fade-in loss at onset) and
      // prepare the falling tail of frame 0. Because winFall[0] === 1 and
      // winRise[0] === 0, the boundary at hopSize is C1-continuous.
      ensureOutCapacity(this.hopSize);
      for (let c = 0; c < this.numChannels; c++) {
        const buf = this.buffers[c]!;
        out[c]!.set(buf.subarray(0, this.hopSize), outLen);
        const tail = this.overlapTail[c]!;
        for (let i = 0; i < this.hopSize; i++) {
          tail[i] = this.winFall[i]! * buf[this.hopSize + i]!;
        }
      }
      outLen += this.hopSize;
      this.prevStart = 0;
      this.inputPos = 0;
      this.initialized = true;
    }

    const hop = this.hopSize;
    const win = this.windowSize;
    const delta = this.delta;
    const minJump = this.minJump;

    while (true) {
      const pNatural = this.prevStart + hop;
      const nextInputPos = this.inputPos + hop * rate;
      const pTarget = Math.round(nextInputPos);

      let chosen: number;
      if (Math.abs(pTarget - pNatural) <= delta) {
        // Natural continuation is still within tolerance: exact zero-splice copy.
        if (pNatural + win > this.bufLen) break;
        chosen = pNatural;
      } else {
        let lo: number;
        let hi: number;
        if (pTarget > pNatural) {
          // Speeding up: skip forward past the autocorrelation main lobe of pNatural.
          lo = Math.max(pTarget - delta, pNatural + minJump);
          hi = pTarget + delta;
        } else {
          // Slowing down: repeat backward past the main lobe of pNatural.
          lo = Math.max(0, pTarget - delta);
          hi = Math.min(pTarget + delta, pNatural - minJump);
        }

        if (flushing) {
          hi = Math.min(hi, this.bufLen - win);
          if (hi < lo || pNatural + hop > this.bufLen) break;
        } else {
          const requiredEnd = Math.max(pNatural, hi) + win;
          if (requiredEnd > this.bufLen) break;
        }

        const matchLen = Math.min(win, this.bufLen - pNatural, this.bufLen - hi);
        if (matchLen < hop) break;

        const fallback = Math.max(lo, Math.min(hi, pTarget));
        chosen = this.selectBestOffset(pNatural, lo, hi, matchLen, fallback);
      }

      ensureOutCapacity(hop);
      if (chosen === pNatural) {
        for (let c = 0; c < this.numChannels; c++) {
          const buf = this.buffers[c]!;
          out[c]!.set(buf.subarray(chosen, chosen + hop), outLen);
          const tail = this.overlapTail[c]!;
          for (let i = 0; i < hop; i++) {
            tail[i] = this.winFall[i]! * buf[chosen + hop + i]!;
          }
        }
      } else {
        for (let c = 0; c < this.numChannels; c++) {
          const buf = this.buffers[c]!;
          const dst = out[c]!;
          const tail = this.overlapTail[c]!;
          for (let i = 0; i < hop; i++) {
            dst[outLen + i] = tail[i]! + this.winRise[i]! * buf[chosen + i]!;
          }
          for (let i = 0; i < hop; i++) {
            tail[i] = this.winFall[i]! * buf[chosen + hop + i]!;
          }
        }
      }

      outLen += hop;
      this.prevStart = chosen;
      this.inputPos = nextInputPos;
    }

    if (flushing) {
      // Emit the remaining unmodified natural continuation starting at pNatural.
      // Frame prevStart already emitted up to pNatural - 1 with winRise -> 1, so
      // continuing verbatim from pNatural is sample-continuous with zero click.
      const pNatural = this.prevStart + hop;
      const tailLen = this.bufLen - pNatural;
      if (tailLen > 0) {
        ensureOutCapacity(tailLen);
        for (let c = 0; c < this.numChannels; c++) {
          out[c]!.set(this.buffers[c]!.subarray(pNatural, this.bufLen), outLen);
        }
        outLen += tailLen;
      }
    } else {
      this.compact();
    }

    return out.map((ch) => ch.subarray(0, outLen));
  }

  private compact(): void {
    if (!this.initialized) return;
    const pNatural = this.prevStart + this.hopSize;
    const minKeep = Math.max(0, Math.min(Math.floor(this.inputPos) - this.delta, pNatural));
    if (minKeep < COMPACT_THRESHOLD_SAMPLES) return;

    const remaining = this.bufLen - minKeep;
    for (let c = 0; c < this.numChannels; c++) {
      this.buffers[c]!.copyWithin(0, minKeep, this.bufLen);
    }
    this.bufLen = remaining;
    this.prevStart -= minKeep;
    this.inputPos -= minKeep;
  }

  private selectBestOffset(
    pNatural: number,
    lo: number,
    hi: number,
    matchLen: number,
    fallback: number
  ): number {
    if (lo >= hi) return lo;

    let signal: Float32Array;
    let base = 0;
    if (this.numChannels === 1) {
      signal = this.buffers[0]!;
    } else {
      base = Math.min(pNatural, lo);
      const end = Math.max(pNatural, hi) + matchLen;
      const span = end - base;
      if (this.monoScratch.length < span) {
        this.monoScratch = new Float32Array(span);
      }
      signal = this.monoScratch;
      const invCh = 1 / this.numChannels;
      const ch0 = this.buffers[0]!;
      for (let i = 0; i < span; i++) {
        signal[i] = ch0[base + i]!;
      }
      for (let c = 1; c < this.numChannels; c++) {
        const ch = this.buffers[c]!;
        for (let i = 0; i < span; i++) {
          signal[i] = signal[i]! + ch[base + i]!;
        }
      }
      for (let i = 0; i < span; i++) {
        signal[i] = signal[i]! * invCh;
      }
    }

    return this.findBestCorrelation(
      signal,
      pNatural - base,
      lo - base,
      hi - base,
      matchLen,
      fallback - base
    ) + base;
  }

  /**
   * Maximizes energy-aware waveform similarity:
   *   S(p) = 2 * dot(T, X_p) / (||T||^2 + ||X_p||^2 + eps) = 1 - ||T - X_p||^2 / (||T||^2 + ||X_p||^2 + eps)
   * which matches both phase AND amplitude without biasing toward louder or quieter regions.
   */
  private findBestCorrelation(
    signal: Float32Array,
    tStart: number,
    lo: number,
    hi: number,
    matchLen: number,
    fallback: number
  ): number {
    let energyT = 0;
    for (let j = 0; j < matchLen; j++) {
      const v = signal[tStart + j]!;
      energyT += v * v;
    }
    if (energyT < SILENCE_ENERGY_PER_SAMPLE * matchLen) {
      return fallback;
    }

    const d = this.decim;
    let fineLo = lo;
    let fineHi = hi;

    // Stage 1: box-filtered coarse search at ~6 kHz (well above speech F0 & formants)
    if (d > 1 && hi - lo > d * 2 && matchLen >= d * 8) {
      const cLen = Math.floor(matchLen / d);
      const maxCoarseShift = Math.floor((hi - lo) / d);
      const cSearchLen = maxCoarseShift + cLen;

      if (this.coarseTemplate.length < cLen) {
        this.coarseTemplate = new Float32Array(cLen);
      }
      if (this.coarseSearch.length < cSearchLen) {
        this.coarseSearch = new Float32Array(cSearchLen);
      }

      const cT = this.coarseTemplate;
      const cX = this.coarseSearch;
      let cEnergyT = 0;
      for (let k = 0; k < cLen; k++) {
        let sum = 0;
        const idx = tStart + k * d;
        for (let r = 0; r < d; r++) sum += signal[idx + r]!;
        cT[k] = sum;
        cEnergyT += sum * sum;
      }

      // Only trust coarse search if the signal has meaningful energy below coarse Nyquist
      const span = hi - lo + 1;
      if (cEnergyT > 0.05 * energyT) {
        for (let k = 0; k < cSearchLen; k++) {
          let sum = 0;
          const idx = lo + k * d;
          for (let r = 0; r < d; r++) sum += signal[idx + r]!;
          cX[k] = sum;
        }

        let bestCoarseOffset = fallback;
        let bestCoarseRank = -Infinity;

        for (let s = 0; s <= maxCoarseShift; s++) {
          let dot = 0;
          let cEnergyX = 0;
          for (let k = 0; k < cLen; k++) {
            const t = cT[k]!;
            const x = cX[s + k]!;
            dot += t * x;
            cEnergyX += x * x;
          }
          const score = (2 * dot) / (cEnergyT + cEnergyX + 1e-12);
          const offset = lo + s * d;
          // Tiny transitive tie-breaker toward fallback for identical periodic peaks
          const rank = score + 1e-4 * (1 - Math.abs(offset - fallback) / span);
          if (rank > bestCoarseRank) {
            bestCoarseRank = rank;
            bestCoarseOffset = offset;
          }
        }

        fineLo = Math.max(lo, bestCoarseOffset - d);
        fineHi = Math.min(hi, bestCoarseOffset + d);
      }
    }

    // Stage 2: exact single-sample refinement
    const span = hi - lo + 1;
    let bestOffset = fallback;
    let bestRank = -Infinity;

    for (let offset = fineLo; offset <= fineHi; offset++) {
      let dot = 0;
      let energyX = 0;
      for (let j = 0; j < matchLen; j++) {
        const t = signal[tStart + j]!;
        const x = signal[offset + j]!;
        dot += t * x;
        energyX += x * x;
      }
      const score = (2 * dot) / (energyT + energyX + 1e-12);
      const rank = score + 1e-4 * (1 - Math.abs(offset - fallback) / span);
      if (rank > bestRank) {
        bestRank = rank;
        bestOffset = offset;
      }
    }

    return bestOffset;
  }
}

/**
 * One-shot pitch-preserving time-stretch for a complete decoded audio buffer
 * (mono or stereo). Returns the input untouched when rate is effectively 1.0x.
 */
export function timeStretchAudio(
  channels: Float32Array[],
  sampleRate: number,
  rate: number
): Float32Array[] {
  if (channels.length === 0 || (channels[0]?.length ?? 0) === 0) {
    return channels.map((ch) => ch.slice());
  }
  const safeRate = clampStretchRate(rate);
  if (isUnityRate(safeRate)) {
    return channels;
  }

  const stretcher = new StreamingTimeStretcher(sampleRate, channels.length);
  const body = stretcher.process(channels, safeRate);
  const tail = stretcher.flush(safeRate);
  const bodyLen = body[0]?.length ?? 0;
  const tailLen = tail[0]?.length ?? 0;
  if (tailLen === 0) return body;
  if (bodyLen === 0) return tail;

  return channels.map((_, c) => {
    const merged = new Float32Array(bodyLen + tailLen);
    merged.set(body[c]!, 0);
    merged.set(tail[c]!, bodyLen);
    return merged;
  });
}
