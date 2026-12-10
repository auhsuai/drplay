// ETA arithmetic for the upload queue (P6, feeds P7).
//
// The engine already reports an EWMA speed on every `uploading` event, and that
// is the ONLY speed the queue uses: an earlier version of this module also kept
// a second estimator (a sliding window over the byte counters, plus a per-job
// meter map). It was removed — two numbers for one fact drift apart, the engine's
// own figure is the one measured against the socket, and `uploadAggregateBytesPerSec`
// had no production caller. If smoothing is ever needed it belongs in the
// presentation layer, with its own tests.
//
// What is left is the part the engine cannot answer: turning "this many bytes
// left at that rate" into the clock string the panel shows. It is a pure
// function, so the formatting is testable without a clock, a socket or React.

/**
 * An estimate beyond a day is noise, not information: the rate is measured over
 * a few seconds, so "17 days left" only reflects a momentarily slow link.
 */
export const UPLOAD_ETA_MAX_SECONDS = 24 * 60 * 60;

const SECONDS_PER_MINUTE = 60;
const SECONDS_PER_HOUR = 60 * SECONDS_PER_MINUTE;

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
