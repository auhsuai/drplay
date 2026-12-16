import { describe, expect, it } from "vitest";
import {
  PEAKS_HEADER_BYTES,
  PEAKS_MAGIC,
  PeaksFormatError,
  buildPeaks,
  decodePeaks,
  encodePeaks,
} from "./peaks";

describe("BBC-style peaks binary format", () => {
  it("builds min/max/RMS buckets from samples", () => {
    const samples = new Float32Array([0, 0.5, -0.5, 0, 1, -1, 0.25, 0]);
    const peaks = buildPeaks(samples, 4, 48000);
    expect(peaks.bucketCount).toBe(2);
    expect(peaks.channels.length).toBe(1);
    expect(peaks.channels[0]?.[0]?.min).toBe(-16384);
    expect(peaks.channels[0]?.[0]?.max).toBe(16384);
    expect(peaks.channels[0]?.[1]?.min).toBe(-32767);
    expect(peaks.channels[0]?.[1]?.max).toBe(32767);
    expect(peaks.channels[0]?.[0]?.rms).toBeGreaterThan(0);
    expect(peaks.channels[0]?.[0]?.rms).toBeLessThanOrEqual(65535);
  });

  it("encodes header + int16 min/max + RMS and round-trips", () => {
    const peaks = {
      sampleRate: 44100,
      framesPerBucket: 256,
      bucketCount: 2,
      channels: [
        [
          { min: -100, max: 200, rms: 300 },
          { min: -32768, max: 32767, rms: 65535 },
        ],
      ],
    };
    const buffer = encodePeaks(peaks);
    expect(buffer.byteLength).toBe(PEAKS_HEADER_BYTES + 2 * 6);
    const bytes = new Uint8Array(buffer);
    expect(String.fromCharCode(...bytes.slice(0, 4))).toBe(PEAKS_MAGIC);
    expect(decodePeaks(buffer)).toEqual(peaks);
  });

  it("supports multiple channels", () => {
    const peaks = {
      sampleRate: 48000,
      framesPerBucket: 128,
      bucketCount: 1,
      channels: [
        [{ min: -10, max: 20, rms: 100 }],
        [{ min: -30, max: 40, rms: 200 }],
      ],
    };
    expect(decodePeaks(encodePeaks(peaks))).toEqual(peaks);
  });

  it("rejects bad magic, unsupported version and truncated data", () => {
    const peaks = buildPeaks(new Float32Array([0.1, 0.2]), 2, 48000);
    const buffer = encodePeaks(peaks);
    const badMagic = buffer.slice(0);
    new Uint8Array(badMagic)[0] = 0;
    expect(() => decodePeaks(badMagic)).toThrow(PeaksFormatError);

    const badVersion = buffer.slice(0);
    new DataView(badVersion).setUint16(4, 99, true);
    expect(() => decodePeaks(badVersion)).toThrow(PeaksFormatError);

    expect(() => decodePeaks(buffer.slice(0, 10))).toThrow(PeaksFormatError);
    expect(() => decodePeaks(buffer.slice(0, buffer.byteLength - 1))).toThrow(
      PeaksFormatError,
    );
  });
});
