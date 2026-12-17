// Episode duration formatting for the dashboard: m:ss (h:mm:ss from one hour),
// keeping one decimal digit when the rounded tenth of a second is non-zero so
// file lengths like 12:34.5 are not silently truncated.
export function formatEpisodeDuration(seconds: number): string | null {
  if (!Number.isFinite(seconds) || seconds <= 0) return null;
  const tenths = Math.round(seconds * 10);
  if (tenths <= 0) return null;
  const whole = Math.floor(tenths / 10);
  const fraction = tenths % 10;
  const hours = Math.floor(whole / 3600);
  const minutes = Math.floor((whole % 3600) / 60);
  const secs = whole % 60;
  const suffix = fraction > 0 ? `.${String(fraction)}` : "";
  if (hours > 0) {
    return `${String(hours)}:${String(minutes).padStart(2, "0")}:${String(secs).padStart(2, "0")}${suffix}`;
  }
  return `${String(minutes)}:${String(secs).padStart(2, "0")}${suffix}`;
}
