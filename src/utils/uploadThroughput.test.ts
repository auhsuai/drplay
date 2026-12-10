import { beforeEach, describe, expect, it } from "vitest";
import {
  UPLOAD_ETA_MAX_SECONDS,
  UPLOAD_SPEED_MIN_SPAN_MS,
  UPLOAD_SPEED_WINDOW_MS,
  forgetUploadThroughput,
  formatUploadEta,
  pushThroughputSample,
  resetUploadThroughputForTests,
  sampleUploadThroughput,
  slidingBytesPerSec,
  uploadAggregateBytesPerSec,
  type ThroughputSample,
} from "./uploadThroughput";

// Pure arithmetic over (at, uploaded) samples: no clock, no socket, no React.
// The invariants that matter are "a stall reads as 0, not as the speed it had
// four minutes ago", "one sample cannot produce a rate", and "no estimate is
// ever NaN or Infinity".

const T0 = 1_700_000_000_000;

function samples(...pairs: Array<[number, number]>): ThroughputSample[] {
  return pairs.map(([at, uploaded]) => ({ at, uploaded }));
}

describe("pushThroughputSample", () => {
  it("keeps the window bounded: samples older than the window are dropped", () => {
    const list = samples();
    pushThroughputSample(list, 0, T0);
    pushThroughputSample(list, 1000, T0 + 1000);
    // Exactly one window after the first sample: that one has aged out.
    pushThroughputSample(list, 2000, T0 + UPLOAD_SPEED_WINDOW_MS);

    expect(list).toEqual([
      { at: T0 + 1000, uploaded: 1000 },
      { at: T0 + UPLOAD_SPEED_WINDOW_MS, uploaded: 2000 },
    ]);
  });

  it("keeps at least one sample even when the clock jumps far ahead", () => {
    const list = samples();
    pushThroughputSample(list, 5, T0);
    pushThroughputSample(list, 6, T0 + UPLOAD_SPEED_WINDOW_MS * 10);
    expect(list).toHaveLength(1);
    expect(list[0]).toEqual({
      at: T0 + UPLOAD_SPEED_WINDOW_MS * 10,
      uploaded: 6,
    });
  });
});

describe("slidingBytesPerSec", () => {
  it("returns 0 when the window cannot answer yet", () => {
    expect(slidingBytesPerSec([])).toBe(0);
    // One sample: no span at all.
    expect(slidingBytesPerSec(samples([T0, 1024]))).toBe(0);
    // Two samples too close together: extrapolating them would swing wildly.
    expect(
      slidingBytesPerSec(
        samples([T0, 0], [T0 + UPLOAD_SPEED_MIN_SPAN_MS - 1, 4096]),
      ),
    ).toBe(0);
  });

  it("measures the slope across the retained window", () => {
    // 1 MiB over 2 s = 512 KiB/s.
    expect(slidingBytesPerSec(samples([T0, 0], [T0 + 2000, 1024 * 1024]))).toBe(
      512 * 1024,
    );
    // 2 MB over 4 s = 500 000 B/s (rounded, so the UI never shows a float).
    expect(slidingBytesPerSec(samples([T0, 0], [T0 + 4000, 2_000_000]))).toBe(
      500_000,
    );
  });

  it("reads a stalled transfer as 0 instead of its earlier speed", () => {
    // The byte counter did not move: the honest answer is "no throughput",
    // never the rate measured before the stall.
    expect(slidingBytesPerSec(samples([T0, 4096], [T0 + 3000, 4096]))).toBe(0);
    // A counter that moved backwards (a resumed session re-reading an offset)
    // is equally unusable.
    expect(slidingBytesPerSec(samples([T0, 4096], [T0 + 3000, 1024]))).toBe(0);
  });

  it("never divides by zero or returns a non-finite number", () => {
    const rate = slidingBytesPerSec(
      samples([T0, 0], [T0 + UPLOAD_SPEED_MIN_SPAN_MS, 2048]),
    );
    expect(Number.isFinite(rate)).toBe(true);
    expect(rate).toBeGreaterThan(0);
  });
});

describe("sampleUploadThroughput / uploadAggregateBytesPerSec", () => {
  beforeEach(() => {
    resetUploadThroughputForTests();
  });

  it("returns undefined until the window can answer, then the measured rate", () => {
    // ONE sample: no answer yet.
    expect(sampleUploadThroughput("up-a", 0, T0)).toBeUndefined();
    expect(sampleUploadThroughput("up-a", 1024, T0 + 1000)).toBe(1024);
    // A stall longer than the window reads as "unknown", not as the speed the
    // transfer had before it stopped: the old samples age out, and one retained
    // sample is not a rate.
    expect(
      sampleUploadThroughput("up-a", 1024, T0 + UPLOAD_SPEED_WINDOW_MS + 1000),
    ).toBeUndefined();
    // Once bytes move again the window answers from the fresh samples.
    expect(
      sampleUploadThroughput("up-a", 2048, T0 + UPLOAD_SPEED_WINDOW_MS + 2000),
    ).toBe(1024);
  });

  it("aggregates every transfer with a usable window", () => {
    sampleUploadThroughput("up-a", 0, T0);
    sampleUploadThroughput("up-a", 2000, T0 + 1000);
    sampleUploadThroughput("up-b", 0, T0);
    sampleUploadThroughput("up-b", 4000, T0 + 1000);

    expect(uploadAggregateBytesPerSec()).toBe(6000);

    // A finished upload stops contributing.
    forgetUploadThroughput("up-a");
    expect(uploadAggregateBytesPerSec()).toBe(4000);
  });

  it("reports 0 for an empty queue", () => {
    expect(uploadAggregateBytesPerSec()).toBe(0);
  });

  it("reset drops every measurement", () => {
    sampleUploadThroughput("up-a", 0, T0);
    sampleUploadThroughput("up-a", 1024, T0 + 1000);
    expect(uploadAggregateBytesPerSec()).toBeGreaterThan(0);

    resetUploadThroughputForTests();
    expect(uploadAggregateBytesPerSec()).toBe(0);
    // A fresh meter really starts over: one sample is not a rate.
    expect(sampleUploadThroughput("up-a", 0, T0)).toBeUndefined();
  });
});

describe("formatUploadEta", () => {
  it("returns null when there is no estimate to show", () => {
    expect(formatUploadEta(1024, 0)).toBeNull();
    expect(formatUploadEta(1024, -5)).toBeNull();
    expect(formatUploadEta(1024, Number.NaN)).toBeNull();
    expect(formatUploadEta(Number.POSITIVE_INFINITY, 1024)).toBeNull();
    // Beyond a day is noise, not information.
    expect(formatUploadEta(1024 * 1024 * 1024, 1)).toBeNull();
    expect(UPLOAD_ETA_MAX_SECONDS).toBe(24 * 60 * 60);
  });

  it("formats a clock the surrounding label can use", () => {
    // 1000 bytes at 100 B/s = 10 s.
    expect(formatUploadEta(1000, 100)).toBe("0:10");
    // 60 s stays `m:ss`; an hour and beyond grows to `h:mm:ss`.
    expect(formatUploadEta(60 * 1000, 1000)).toBe("1:00");
    expect(formatUploadEta(60 * 60 * 1000, 1000)).toBe("1:00:00");
    expect(
      formatUploadEta(2 * 60 * 60 * 1000 + 5 * 60 * 1000 + 3000, 1000),
    ).toBe("2:05:03");
  });

  it("clamps a finished transfer to 0:00 instead of a negative clock", () => {
    expect(formatUploadEta(0, 1024)).toBe("0:00");
    expect(formatUploadEta(-10, 1024)).toBe("0:00");
  });

  it("pins the boundary: one second under the cap still formats", () => {
    const justUnder = UPLOAD_ETA_MAX_SECONDS - 1;
    expect(formatUploadEta(justUnder, 1)).toBe("23:59:59");
  });
});
