/**
 * Pure PCM / WAV / Base64 DSP utilities (no DOM dependencies, fully unit-testable).
 */

export function clampSample(sample: number): number {
  if (sample > 1) return 1;
  if (sample < -1) return -1;
  return sample;
}

export function floatToInt16Sample(sample: number): number {
  const clamped = clampSample(sample);
  return clamped < 0 ? Math.round(clamped * 0x8000) : Math.round(clamped * 0x7fff);
}

/**
 * Downsample (or resample) mono Float32 PCM to Int16 PCM.
 * Uses box-averaging when downsampling to reduce aliasing before quantization.
 */
export function resampleToInt16(
  input: Float32Array,
  inputSampleRate: number,
  targetSampleRate: number
): Int16Array {
  if (input.length === 0) return new Int16Array(0);

  if (inputSampleRate === targetSampleRate) {
    const out = new Int16Array(input.length);
    for (let i = 0; i < input.length; i++) {
      out[i] = floatToInt16Sample(input[i] ?? 0);
    }
    return out;
  }

  const ratio = inputSampleRate / targetSampleRate;
  const outputLength = Math.max(1, Math.round(input.length / ratio));
  const out = new Int16Array(outputLength);

  if (ratio > 1) {
    // Downsampling: average over each input window to reduce high-frequency aliasing.
    let offsetBuffer = 0;
    for (let i = 0; i < outputLength; i++) {
      const nextOffsetBuffer = Math.min(
        input.length,
        Math.round((i + 1) * ratio)
      );
      let accum = 0;
      let count = 0;
      for (let j = offsetBuffer; j < nextOffsetBuffer; j++) {
        accum += input[j] ?? 0;
        count++;
      }
      const avg = count > 0 ? accum / count : (input[Math.min(offsetBuffer, input.length - 1)] ?? 0);
      out[i] = floatToInt16Sample(avg);
      offsetBuffer = nextOffsetBuffer;
    }
  } else {
    // Upsampling: linear interpolation.
    for (let i = 0; i < outputLength; i++) {
      const pos = i * ratio;
      const idx = Math.floor(pos);
      const frac = pos - idx;
      const s0 = input[Math.min(idx, input.length - 1)] ?? 0;
      const s1 = input[Math.min(idx + 1, input.length - 1)] ?? s0;
      out[i] = floatToInt16Sample(s0 + (s1 - s0) * frac);
    }
  }

  return out;
}

export function int16ToFloat32(pcm: Int16Array): Float32Array {
  const out = new Float32Array(pcm.length);
  for (let i = 0; i < pcm.length; i++) {
    const s = pcm[i] ?? 0;
    out[i] = s < 0 ? s / 0x8000 : s / 0x7fff;
  }
  return out;
}

export function computeRmsFloat32(samples: Float32Array): number {
  if (samples.length === 0) return 0;
  let sumSq = 0;
  for (let i = 0; i < samples.length; i++) {
    const s = samples[i] ?? 0;
    sumSq += s * s;
  }
  return Math.sqrt(sumSq / samples.length);
}

export function computeRmsInt16(samples: Int16Array): number {
  if (samples.length === 0) return 0;
  let sumSq = 0;
  for (let i = 0; i < samples.length; i++) {
    const s = (samples[i] ?? 0) / 0x8000;
    sumSq += s * s;
  }
  return Math.sqrt(sumSq / samples.length);
}

/**
 * Converts linear RMS (0..1) into dBFS and a logarithmic 0..1 UI meter level
 * (-60 dBFS -> 0%, -6 dBFS -> 100%) so quiet web videos remain clearly visible.
 */
export function rmsToMeterLevel(rms: number): { level: number; db: number } {
  if (rms <= 1e-6) return { level: 0, db: -96 };
  const db = 20 * Math.log10(rms);
  const level = Math.max(0, Math.min(1, (db + 60) / 54));
  return { level, db: Math.round(db) };
}

/**
 * Gently normalizes quiet Int16 speech clips (e.g. from low-volume YouTube players)
 * up toward targetPeak (default 0.72, max +24dB gain) so ASR / multimodal models
 * receive crisp speech without clipping.
 */
export function normalizePcm16ForSpeech(
  samples: Int16Array,
  targetPeak = 0.72,
  maxGain = 16
): Int16Array {
  if (samples.length === 0) return samples;
  let maxAbs = 0;
  for (let i = 0; i < samples.length; i++) {
    const abs = Math.abs(samples[i] ?? 0);
    if (abs > maxAbs) maxAbs = abs;
  }
  if (maxAbs < 16) return samples; // Pure digital silence

  const currentPeak = maxAbs / 0x8000;
  if (currentPeak >= targetPeak * 0.65) {
    return samples; // Already loud enough
  }

  const gain = Math.min(maxGain, targetPeak / currentPeak);
  const out = new Int16Array(samples.length);
  for (let i = 0; i < samples.length; i++) {
    const scaled = Math.round((samples[i] ?? 0) * gain);
    out[i] = Math.max(-32768, Math.min(32767, scaled));
  }
  return out;
}

export function concatInt16(chunks: Int16Array[]): Int16Array {
  let total = 0;
  for (const chunk of chunks) total += chunk.length;
  const result = new Int16Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.length;
  }
  return result;
}

export function bytesToBase64(bytes: Uint8Array): string {
  const CHUNK_SIZE = 0x8000;
  const parts: string[] = [];
  for (let i = 0; i < bytes.length; i += CHUNK_SIZE) {
    const slice = bytes.subarray(i, Math.min(i + CHUNK_SIZE, bytes.length));
    let str = '';
    for (let j = 0; j < slice.length; j++) {
      str += String.fromCharCode(slice[j] ?? 0);
    }
    parts.push(str);
  }
  return btoa(parts.join(''));
}

export function base64ToBytes(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export function int16ToBase64(pcm: Int16Array): string {
  const bytes = new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength);
  return bytesToBase64(bytes);
}

export function base64ToInt16(base64: string): Int16Array {
  const bytes = base64ToBytes(base64);
  const alignedLen = bytes.byteLength - (bytes.byteLength % 2);
  const copy = new Uint8Array(alignedLen);
  copy.set(bytes.subarray(0, alignedLen));
  return new Int16Array(copy.buffer);
}

/**
 * Encodes little-endian 16-bit PCM into a standard RIFF/WAVE file buffer
 * suitable for OpenAI-compatible /v1/audio/transcriptions endpoints.
 */
export function encodeWavFromInt16(
  samples: Int16Array,
  sampleRate: number,
  numChannels = 1
): ArrayBuffer {
  const bitsPerSample = 16;
  const byteRate = (sampleRate * numChannels * bitsPerSample) / 8;
  const blockAlign = (numChannels * bitsPerSample) / 8;
  const dataByteLength = samples.length * 2;
  const buffer = new ArrayBuffer(44 + dataByteLength);
  const view = new DataView(buffer);

  writeAscii(view, 0, 'RIFF');
  view.setUint32(4, 36 + dataByteLength, true);
  writeAscii(view, 8, 'WAVE');
  writeAscii(view, 12, 'fmt ');
  view.setUint32(16, 16, true); // PCM chunk size
  view.setUint16(20, 1, true); // PCM format = 1
  view.setUint16(22, numChannels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, byteRate, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, bitsPerSample, true);
  writeAscii(view, 36, 'data');
  view.setUint32(40, dataByteLength, true);

  let offset = 44;
  for (let i = 0; i < samples.length; i++) {
    view.setInt16(offset, samples[i] ?? 0, true);
    offset += 2;
  }

  return buffer;
}

function writeAscii(view: DataView, offset: number, text: string): void {
  for (let i = 0; i < text.length; i++) {
    view.setUint8(offset + i, text.charCodeAt(i));
  }
}
