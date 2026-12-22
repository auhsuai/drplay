/**
 * Runtime narrowing/parsing of raw mpv IPC payloads (property data, cache
 * ranges, stream-proxy error payloads) plus the throttled protocol warning.
 */

import { captureError } from "../../utils/errorLog";

export type MpvRange = { start: number; end: number };

/** Highest end among cache ranges; null when no range is known. */
export function maxRangeEnd(ranges: MpvRange[]): number | null {
  let max: number | null = null;
  for (const range of ranges) {
    if (max === null || range.end > max) max = range.end;
  }
  return max;
}

export function describeError(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

export function asString(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

export function asNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export function asBoolean(value: unknown): boolean | null {
  return typeof value === "boolean" ? value : null;
}

/** Narrow one `stream-proxy-error` payload (R05: {fileId,status}); null when
 *  malformed. Status memory only — never a display channel. */
export function parseProxyError(
  payload: unknown,
): { fileId: string; status: number } | null {
  if (!isRecord(payload)) return null;
  const fileId = asString(payload["fileId"]);
  const status = asNumber(payload["status"]);
  if (fileId === null || status === null) return null;
  return { fileId, status };
}

const WARN_THROTTLE_MS = 30000;
let lastWarnAt = -Infinity;

export function warnThrottled(message: string): void {
  const now = Date.now();
  if (now - lastWarnAt < WARN_THROTTLE_MS) return;
  lastWarnAt = now;
  void captureError({ level: "warn", source: "mpvProtocol", message });
}
export function resetWarnThrottleForTest(): void {
  lastWarnAt = -Infinity;
}

export function truncateRaw(raw: unknown): string {
  const text = typeof raw === "string" ? raw : String(raw);
  return text.length > 40 ? `${text.slice(0, 40)}...` : text;
}

export function extractCacheRanges(data: unknown): MpvRange[] {
  if (!isRecord(data) || !Array.isArray(data["seekable-ranges"])) return [];
  const ranges: MpvRange[] = [];
  for (const entry of data["seekable-ranges"]) {
    if (!isRecord(entry)) continue;
    const start = asNumber(entry["start"]);
    const end = asNumber(entry["end"]);
    if (start === null || end === null) continue;
    ranges.push({ start, end });
  }
  return ranges;
}

export function toTimeRanges(ranges: MpvRange[]): TimeRanges {
  return {
    length: ranges.length,
    start: (offset: number) => ranges[offset]?.start ?? 0,
    end: (offset: number) => ranges[offset]?.end ?? 0,
  };
}
