import { db } from "../db/db";
import type { ErrorLogEntry } from "../db/db";
import { sanitizeArg, sanitizeString } from "./logRedaction";

// Single public redaction API stays on errorLog; the pure regex/scanner engine
// lives in logRedaction.ts so non-errorLog surfaces can import it without
// pulling Dexie (and without breaking partial errorLog test mocks).
export { sanitizeArg, sanitizeString };

export const initLogger = () => {
  const originalLog = console.log;
  const originalWarn = console.warn;
  const originalError = console.error;
  const originalInfo = console.info;
  const originalDebug = console.debug;

  // warn/error luôn được mã hóa link nhạy cảm (cả DEV lẫn PROD) để debug an toàn
  console.warn = (...args: unknown[]) => {
    originalWarn(...args.map(sanitizeArg));
  };
  console.error = (...args: unknown[]) => {
    originalError(...args.map(sanitizeArg));
  };

  // 1. Chế độ Môi trường Dev (Mã hóa đường link nhạy cảm)
  // console.debug cũng route qua sanitizeArg để không lộ link/secret ở dev.
  if (import.meta.env.DEV) {
    console.log = (...args: unknown[]) => {
      originalLog(...args.map(sanitizeArg));
    };
    console.info = (...args: unknown[]) => {
      originalInfo(...args.map(sanitizeArg));
    };
    console.debug = (...args: unknown[]) => {
      originalDebug(...args.map(sanitizeArg));
    };
  }

  // 2. Chế độ Sản phẩm - Production (Khóa mõm hoàn toàn Console)
  if (import.meta.env.PROD) {
    console.log = () => {};
    console.info = () => {};
    console.debug = () => {};
    // Chỉ giữ lại error nhưng đã bị mã hóa link để debug nghiêm trọng
  }
};

export const ERROR_LOG_MAX = 100;

// `ts` is a plain (non-unique) index, and IndexedDB breaks index-key ties by
// primary key — here a random UUID — so two entries captured in the same
// millisecond have an arbitrary relative order. The prune deletes the lowest
// `ts`, which would then sometimes discard a newer log and keep an older one.
// Making each capture strictly later than the previous one removes the ties
// entirely, without touching the schema or the prune query.
//
// Staying on the wall clock matters (report lines print `ts`): adding 1
// unconditionally would push a burst of N captures ~N ms into the future and
// that drift would accumulate on every burst. So only a tie pays +1.
//
// Clock-skew caveat: if the system clock jumps backwards, this deliberately
// keeps emitting `lastTs + 1` instead of following the clock back down, so
// entries captured after the jump still sort after the ones before it
// (ordering must never invert in a log). The extra drift is bounded by the
// number of captures made while the clock stays behind `lastTs`.
let lastTs = 0;

function nextTimestamp(): number {
  const now = Date.now();
  lastTs = now > lastTs ? now : lastTs + 1;
  return lastTs;
}

export type { ErrorLogEntry };

export async function captureError(input: {
  level?: ErrorLogEntry["level"];
  source: string;
  message: string;
  stack?: string | undefined;
  kind?: string | undefined;
}): Promise<void> {
  try {
    const entry: ErrorLogEntry = {
      id: crypto.randomUUID(),
      ts: nextTimestamp(),
      level: input.level ?? "error",
      source: sanitizeString(input.source),
      message: sanitizeString(input.message),
      stack: input.stack ? sanitizeString(input.stack) : undefined,
      ...(input.kind !== undefined ? { kind: sanitizeString(input.kind) } : {}),
    };

    // Add + count + prune trong 1 transaction để tránh race khi capture song song
    // (add rời + delete rời có thể xoá dư 1-2 entry vì count đọc giữa chừng).
    await db.transaction("rw", db.errorLogs, async () => {
      await db.errorLogs.add(entry);

      const count = await db.errorLogs.count();
      if (count > ERROR_LOG_MAX) {
        const excess = count - ERROR_LOG_MAX;
        const keys = await db.errorLogs
          .orderBy("ts")
          .limit(excess)
          .primaryKeys();
        await db.errorLogs.bulkDelete(keys);
      }
    });
  } catch (err) {
    logCaptureFailure("captureError", err);
  }
}

export async function getErrorLogs(): Promise<ErrorLogEntry[]> {
  try {
    return await db.errorLogs.orderBy("ts").reverse().toArray();
  } catch (err) {
    logCaptureFailure("getErrorLogs", err);
    return [];
  }
}

export async function clearErrorLogs(): Promise<void> {
  try {
    await db.errorLogs.clear();
  } catch (err) {
    logCaptureFailure("clearErrorLogs", err);
  }
}

// Sanitized copy for display/export: entries captured before the redaction
// upgrade may still hold raw source URLs/names in Dexie. Never mutates the DB.
export function sanitizeLogEntry(entry: ErrorLogEntry): ErrorLogEntry {
  return {
    ...entry,
    source: sanitizeString(entry.source),
    message: sanitizeString(entry.message),
    ...(entry.stack !== undefined
      ? { stack: sanitizeString(entry.stack) }
      : {}),
    ...(entry.kind !== undefined ? { kind: sanitizeString(entry.kind) } : {}),
  };
}

function formatLogsToReport(entries: ErrorLogEntry[]): string {
  if (entries.length === 0) return "";
  return entries
    .map((raw) => {
      const e = sanitizeLogEntry(raw);
      const lines = [
        `[${new Date(e.ts).toISOString()}] ${e.level} | ${e.source}`,
        e.message,
        e.stack ?? "",
      ];
      return lines.filter((l) => l !== "").join("\n");
    })
    .join("\n---\n");
}

export async function exportErrorLogsSanitized(): Promise<string> {
  try {
    const logs = await getErrorLogs();
    if (logs.length === 0) return "";
    return formatLogsToReport(logs);
  } catch (err) {
    logCaptureFailure("exportErrorLogsSanitized", err);
    return "";
  }
}

export interface LogDateGroup {
  dateKey: string;
  entries: ErrorLogEntry[];
}

export function groupLogsByDate(logs: ErrorLogEntry[]): LogDateGroup[] {
  // Pure function: never throws.
  // dateKey uses toLocaleDateString() in LOCAL timezone as BOTH the group
  // key and the display label. Using the same string for key+display keeps
  // grouping and rendering consistent and avoids timezone-mismatch bugs
  // (where an entry's key would not match the label it is shown under).
  // See MDN: Date.prototype.toLocaleDateString() returns the date portion
  // interpreted in the local timezone.
  const byDate = new Map<string, ErrorLogEntry[]>();

  for (const entry of logs) {
    const d = new Date(entry.ts);
    if (Number.isNaN(d.getTime())) continue;
    const dateKey = d.toLocaleDateString();
    const bucket = byDate.get(dateKey);
    if (bucket) {
      bucket.push(entry);
    } else {
      byDate.set(dateKey, [entry]);
    }
  }

  const groups: LogDateGroup[] = [];
  for (const [dateKey, entries] of byDate.entries()) {
    // Entries within a group sorted newest-first by ts.
    const sorted = [...entries].sort((a, b) => b.ts - a.ts);
    groups.push({ dateKey, entries: sorted });
  }

  // Groups sorted newest-first (largest ts on top).
  groups.sort((a, b) => {
    const aMax = a.entries.reduce((m, e) => Math.max(m, e.ts), 0);
    const bMax = b.entries.reduce((m, e) => Math.max(m, e.ts), 0);
    return bMax - aMax;
  });

  return groups;
}

export async function exportErrorLogsSanitizedForDate(
  dateKey: string,
): Promise<string> {
  try {
    const logs = await getErrorLogs();
    if (logs.length === 0) return "";

    const group = groupLogsByDate(logs).find((g) => g.dateKey === dateKey);
    if (!group || group.entries.length === 0) return "";

    return formatLogsToReport(group.entries);
  } catch (err) {
    logCaptureFailure(`exportErrorLogsSanitizedForDate:${dateKey}`, err);
    return "";
  }
}

// NEVER throw: a failed log capture must not crash the app.
function logCaptureFailure(scope: string, err: unknown): void {
  console.warn(
    `[${scope}] failed at ${new Date().toISOString()}: ${
      err instanceof Error ? err.message : String(err)
    }`,
  );
}
