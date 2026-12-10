// Transfer-speed and ETA arithmetic for the upload queue (P6, feeds P7).
//
// The engine already reports an EWMA speed on every `uploading` event, but the
// UI needs two things the engine cannot answer:
//
// * a speed for a job whose events arrive slowly (or whose engine does not
//   report one) — measured here, from the byte counters the queue already gets;
// * an aggregate speed and a per-job ETA for the queue header ("12 MB/s — 3 of
//   10 files, 2:41 left").
//
// Everything here is a pure function over `(at, uploaded)` samples, so the
// numbers are testable without a clock, a socket or React. The window is a
// sliding one rather than a lifetime average: an upload that stalls must report
// 0, not the speed it had four minutes ago.

/** Samples older than this are dropped: the window is "the last few seconds". */
export const UPLOAD_SPEED_WINDOW_MS = 5000;

/**
 * Two samples closer together than this cannot produce a usable rate: a few
 * milliseconds of progress extrapolated to a second would swing wildly (and a
 * zero span would divide by zero).
 */
export const UPLOAD_SPEED_MIN_SPAN_MS = 200;

/**
 * An estimate beyond a day is noise, not information: the rate is measured over
 * five seconds, so "17 days left" only reflects a momentarily slow link.
 */
export const UPLOAD_ETA_MAX_SECONDS = 24 * 60 * 60;

const MS_PER_SECOND = 1000;
const SECONDS_PER_MINUTE = 60;
const SECONDS_PER_HOUR = 60 * SECONDS_PER_MINUTE;

/** One byte count at one instant. `at` is epoch milliseconds. */
export interface ThroughputSample {
  at: number;
  uploaded: number;
}

/**
 * Appends one sample, keeping the window bounded: a sample older than
 * `UPLOAD_SPEED_WINDOW_MS` can never influence the next<｜begin▁of▁sentence｜># answer, so it is
 * dropped instead of accumulating for the life of the upload.
 */
export function pushThroughputSample(
  samples: ThroughputSample[],
  uploaded: number,
  at: number,
): void {
  samples.push({ at, uploaded });
  const cutoff = at - UPLOAD_SPEED_WINDOW_MS;
  while (samples.length > 1 && (samples[0]?.at ?? at) <= cutoff) {
    samples.shift();
  }
}

/**
 * Bytes per second across the retained window, or `0` when the window cannot
 * answer yet (one sample, a span too short, or no progress at all).
 *
 * `0` is the honest answer for "we do not know": callers that need "unknown"
 * (`formatUploadEta`) treat it as such, and no caller may read it as "stalled
 * forever".
 */
export function slidingBytesPerSec(samples: ThroughputSample[]): number {
  const first = samples[0];
  const last = samples[samples.length - 1];
  if (!first || !last) return 0;
  const spanMs = last.at - first.at;
  if (spanMs < UPLOAD_SPEED_MIN_SPAN_MS) return 0;
  const delta = last.uploaded - first.uploaded;
  if (delta <= 0) return 0;
  return Math.round((delta * MS_PER_SECOND) / spanMs);
}

/** uploadId -> the samples of the transfer running right now. */
const meters = new Map<string, ThroughputSample[]>();

/**
 * Records one byte count for a job and returns its measured speed, or
 * `undefined` when the window cannot answer yet. Called from the queue's
 * progress path, so the sample is the engine's own counter.
 */
export function sampleUploadThroughput(
  uploadId: string,
  uploaded: number,
  at: number = Date.now(),
): number | undefined {
  let samples = meters.get(uploadId);
  if (!samples) {
    samples = [];
    meters.set(uploadId, samples);
  }
  pushThroughputSample(samples, uploaded, at);
  const bytesPerSec = slidingBytesPerSec(samples);
  return bytesPerSec > 0 ? bytesPerSec : undefined;
}

/** Aggregate speed of every transfer with a usable window (0 when none is). */
export function uploadAggregateBytesPerSec(): number {
  let total = 0;
  for (const samples of meters.values()) {
    total += slidingBytesPerSec(samples);
  }
  return total;
}

/** A finished/cancelled upload no longer contributes to the aggregate. */
export function forgetUploadThroughput(uploadId: string): void {
  meters.delete(uploadId);
}

/** Test hook: forgets every measurement. */
export function resetUploadThroughputForTests(): void {
  meters.clear();
}

/**
 * `remainingBytes` at `bytesPerSec` as a clock string (`m:ss`, or `h:mm:ss`
 * past an hour), or `null` when there is no estimate to show: no speed yet, a
 * non-finite input, or an estimate too far out to mean anything.
 *
 * Deliberately locale-neutral: the surrounding label ("Time left", "Còn lại")
 * is the translatable part, so this string carries digits and separators only.
 */
export function formatUploadEta(
  remainingBytes: number,
  bytesPerSec: number,
): string | null {
  if (!Number.isFinite(remainingBytes) || !Number.isFinite(bytesPerSec)) {
    return null;
  }
  if (bytesPerSec <= 0) return null;
  const seconds = Math.max(0, Math.ceil(remainingBytes / bytesPerSec));
  if (seconds >= UPLOAD_ETA_MAX_SECONDS) return null;
  return formatClock(seconds);
}

function formatClock(totalSeconds: number): string {
  const hours = Math.floor(totalSeconds / SECONDS_PER_HOUR);
  const minutes = Math.floor(
    (totalSeconds % SECONDS_PER_HOUR) / SECONDS_PER_MINUTE,
  );
  const seconds = totalSeconds % SECONDS_PER_MINUTE;
  const pad = (value: number): string => String(value).padStart(2, "0");
  return hours > 0
    ? `${String(hours)}:${pad(minutes)}:${pad(seconds)}`
    : `${String(minutes)}:${pad(seconds)}`;
}
