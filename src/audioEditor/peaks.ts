// BBC-style binary peaks format: fixed header followed by per-bucket
// min/max int16 + RMS uint16 samples. The same layout is what a worker will
// write in phase 2; the cache/UI only consume decoded buckets.

export const PEAKS_MAGIC = "BBCP";
export const PEAKS_VERSION = 1;
export const PEAKS_HEADER_BYTES = 20;
export const PEAKS_BYTES_PER_BUCKET_PER_CHANNEL = 6;
const PEAK_FULL_SCALE = 32767;
const RMS_FULL_SCALE = 65535;

export interface PeakBucket {
  min: number;
  max: number;
  rms: number;
}

export interface PeaksFile {
  sampleRate: number;
  framesPerBucket: number;
  bucketCount: number;
  channels: PeakBucket[][];
}

export class PeaksFormatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PeaksFormatError";
  }
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

export function buildPeaks(
  samples: Float32Array,
  framesPerBucket: number,
  sampleRate: number,
): PeaksFile {
  if (!Number.isInteger(framesPerBucket) || framesPerBucket < 1) {
    throw new PeaksFormatError("framesPerBucket must be a positive integer");
  }
  const bucketCount = Math.ceil(samples.length / framesPerBucket);
  const buckets: PeakBucket[] = [];
  for (let b = 0; b < bucketCount; b++) {
    const start = b * framesPerBucket;
    const end = Math.min(samples.length, start + framesPerBucket);
    let min = 0;
    let max = 0;
    let sumSquares = 0;
    for (let i = start; i < end; i++) {
      const sample = samples[i] ?? 0;
      if (sample < min) min = sample;
      if (sample > max) max = sample;
      sumSquares += sample * sample;
    }
    const toInt16 = (v: number) =>
      clamp(
        v < 0
          ? Math.floor(v * PEAK_FULL_SCALE)
          : Math.round(v * PEAK_FULL_SCALE),
        -PEAK_FULL_SCALE,
        PEAK_FULL_SCALE,
      );
    const rms = Math.sqrt(sumSquares / Math.max(1, end - start));
    buckets.push({
      min: toInt16(min),
      max: toInt16(max),
      rms: clamp(Math.round(rms * RMS_FULL_SCALE), 0, RMS_FULL_SCALE),
    });
  }
  return {
    sampleRate,
    framesPerBucket,
    bucketCount,
    channels: [buckets],
  };
}

export function encodePeaks(peaks: PeaksFile): ArrayBuffer {
  const channels = peaks.channels.length;
  const expectedBuckets = peaks.bucketCount;
  for (const channel of peaks.channels) {
    if (channel.length !== expectedBuckets) {
      throw new PeaksFormatError("Channel bucket count mismatch");
    }
  }
  const byteLength =
    PEAKS_HEADER_BYTES +
    channels * peaks.bucketCount * PEAKS_BYTES_PER_BUCKET_PER_CHANNEL;
  const buffer = new ArrayBuffer(byteLength);
  const view = new DataView(buffer);
  for (let i = 0; i < PEAKS_MAGIC.length; i++) {
    view.setUint8(i, PEAKS_MAGIC.charCodeAt(i));
  }
  view.setUint16(4, PEAKS_VERSION, true);
  view.setUint16(6, channels, true);
  view.setUint32(8, peaks.sampleRate, true);
  view.setUint32(12, peaks.framesPerBucket, true);
  view.setUint32(16, peaks.bucketCount, true);

  let offset = PEAKS_HEADER_BYTES;
  for (let b = 0; b < peaks.bucketCount; b++) {
    for (let c = 0; c < channels; c++) {
      const bucket = peaks.channels[c]?.[b];
      if (!bucket) throw new PeaksFormatError("Missing peak bucket");
      view.setInt16(offset, bucket.min, true);
      view.setInt16(offset + 2, bucket.max, true);
      view.setUint16(offset + 4, bucket.rms, true);
      offset += PEAKS_BYTES_PER_BUCKET_PER_CHANNEL;
    }
  }
  return buffer;
}

export function decodePeaks(buffer: ArrayBuffer): PeaksFile {
  if (buffer.byteLength < PEAKS_HEADER_BYTES) {
    throw new PeaksFormatError("Peaks buffer shorter than header");
  }
  const view = new DataView(buffer);
  let magic = "";
  for (let i = 0; i < PEAKS_MAGIC.length; i++) {
    magic += String.fromCharCode(view.getUint8(i));
  }
  if (magic !== PEAKS_MAGIC) {
    throw new PeaksFormatError("Invalid peaks magic");
  }
  const version = view.getUint16(4, true);
  if (version !== PEAKS_VERSION) {
    throw new PeaksFormatError(`Unsupported peaks version: ${String(version)}`);
  }
  const channels = view.getUint16(6, true);
  const sampleRate = view.getUint32(8, true);
  const framesPerBucket = view.getUint32(12, true);
  const bucketCount = view.getUint32(16, true);
  if (channels < 1 || framesPerBucket < 1) {
    throw new PeaksFormatError("Invalid peaks header values");
  }
  const expectedLength =
    PEAKS_HEADER_BYTES +
    channels * bucketCount * PEAKS_BYTES_PER_BUCKET_PER_CHANNEL;
  if (buffer.byteLength !== expectedLength) {
    throw new PeaksFormatError("Peaks payload length mismatch");
  }
  const result: PeakBucket[][] = Array.from(
    { length: channels },
    () => [] as PeakBucket[],
  );
  let offset = PEAKS_HEADER_BYTES;
  for (let b = 0; b < bucketCount; b++) {
    for (let c = 0; c < channels; c++) {
      const min = view.getInt16(offset, true);
      const max = view.getInt16(offset + 2, true);
      const rms = view.getUint16(offset + 4, true);
      result[c]?.push({ min, max, rms });
      offset += PEAKS_BYTES_PER_BUCKET_PER_CHANNEL;
    }
  }
  return { sampleRate, framesPerBucket, bucketCount, channels: result };
}
