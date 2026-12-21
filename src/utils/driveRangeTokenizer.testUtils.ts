import { vi } from "vitest";

export type FetchCall = { url: string; range: string | null };

export function urlName(url: RequestInfo | URL): string {
  if (typeof url === "string") return url;
  if (url instanceof URL) return url.href;
  return "(Request)";
}

// A status entry is either a plain status code or a code + JSON error body
// (403 rate-limit responses need a body for driveHttp.isRateLimit403Response).
export type StatusSpec = number | { status: number; body?: unknown };

export function installVirtualFile(
  size: number,
  byteAt: (i: number) => number,
  statuses?: Array<StatusSpec>,
) {
  const calls: FetchCall[] = [];
  let active = 0;
  let maxActive = 0;
  let statusCursor = 0;
  const mock = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
    active += 1;
    maxActive = Math.max(maxActive, active);
    const headers = new Headers(init?.headers);
    const range = headers.get("Range");
    calls.push({ url: urlName(_url), range });
    const spec =
      statuses && statuses.length > 0
        ? (statuses[Math.min(statusCursor++, statuses.length - 1)] ?? 206)
        : 206;
    const status = typeof spec === "number" ? spec : spec.status;
    if (status !== 206) {
      active -= 1;
      // The responder mirrors a real Response's clone().json() surface so the
      // 403 rate-limit detector can read the body off a clone (the original
      // object is never consumed).
      const jsonBody = typeof spec === "number" ? undefined : spec.body;
      const json = () => Promise.resolve(jsonBody);
      return {
        status,
        ok: status >= 200 && status < 300,
        headers: new Headers(),
        arrayBuffer: () => Promise.resolve(new ArrayBuffer(0)),
        json,
        clone: () => ({ status, json }),
      };
    }
    const m = /bytes=(\d+)-(\d+)/.exec(range ?? "");
    if (!m) throw new Error(`missing Range header: ${String(range)}`);
    const start = Number(m[1]);
    const end = Number(m[2]);
    const len = Math.max(0, Math.min(end, size - 1) - start + 1);
    const data = new Uint8Array(len);
    for (let i = 0; i < len; i += 1) data[i] = byteAt(start + i);
    await new Promise((r) => setTimeout(r, 1));
    active -= 1;
    return {
      status: 206,
      ok: true,
      arrayBuffer: () => Promise.resolve(data.buffer),
    };
  });
  vi.stubGlobal("fetch", mock);
  return {
    mock,
    calls,
    maxActive: () => maxActive,
  };
}

// Runs the fake-clock retry-backoff timers to completion and returns the
// settled outcome of `promise` (the resolved value or the caught rejection).
export async function settleWithTimers(promise: Promise<unknown>): Promise<unknown> {
  const guarded = promise.then(
    (v) => v,
    (e: unknown) => e,
  );
  await vi.advanceTimersByTimeAsync(5_000);
  return guarded;
}

export function timeoutMock(): ReturnType<typeof vi.fn> {
  return vi.fn(() =>
    Promise.reject(new DOMException("The operation timed out", "TimeoutError")),
  );
}
