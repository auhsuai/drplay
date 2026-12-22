import { vi } from "vitest";
import type { CachedMetadata } from "../metadata";
import type { MetadataCacheRow } from "../../db/db";
import { CACHE_VERSION } from "../metadata/constants";

export * from "./bytes";
export * from "./mp3Fixtures";
export * from "./flacFixtures";
export * from "./videoFixtures";

export const memoryStore = new Map<string, MetadataCacheRow>();

export function makeEntry(): CachedMetadata {
  return {
    title: "t",
    artist: "a",
    duration: 1,
    durationEstimated: false,
    pictureData: new Uint8Array([1, 2, 3]),
    pictureDataFull: new Uint8Array([9, 9, 9, 9]),
    v: 9,
  };
}

export function makeRealEntry(
  overrides: Partial<CachedMetadata> = {},
): CachedMetadata {
  return {
    title: "Real Title",
    artist: "Real Artist",
    album: "Real Album",
    duration: 60,
    durationEstimated: false,
    pictureData: null,
    pictureDataFull: null,
    v: 8,
    ...overrides,
  };
}

export function putCacheRow(
  key: string,
  data: CachedMetadata,
  version = CACHE_VERSION,
  ts: number = Date.now(),
) {
  memoryStore.set(key, { key, entry: { version, data, ts } });
}

export function urlName(url: RequestInfo | URL): string {
  if (typeof url === "string") return url;
  if (url instanceof URL) return url.href;
  return "(Request)";
}

export function makeFetchMock(
  fileBytes: Uint8Array,
  opts: { forceStatus?: number; reject?: boolean; virtualSize?: number } = {},
) {
  const calls: Array<{ url: string; range: string | null }> = [];
  const mock = vi.fn((url: RequestInfo | URL, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    const range = headers.get("Range");
    calls.push({ url: urlName(url), range });
    if (opts.reject) throw new TypeError("Failed to fetch");
    if (opts.forceStatus !== undefined) {
      return {
        status: opts.forceStatus,
        ok: opts.forceStatus >= 200 && opts.forceStatus < 300,
        arrayBuffer: () => Promise.resolve(new ArrayBuffer(0)),
      };
    }
    const m = /bytes=(\d+)-(\d+)/.exec(range ?? "");
    if (!m) throw new Error(`missing Range header: ${String(range)}`);
    const start = Number(m[1]);
    // virtualSize: the fixture only materializes the head but claims a larger
    // file; ranges beyond the fixture serve zero-filled bytes (like a real
    // Drive file whose body was never materialized in the test).
    const end = Math.min(
      Number(m[2]),
      (opts.virtualSize ?? fileBytes.length) - 1,
    );
    const sliceLen = Math.max(0, end - start + 1);
    const slice = new Uint8Array(sliceLen);
    const available = Math.max(0, fileBytes.length - start);
    const copyLen = Math.min(sliceLen, available);
    if (copyLen > 0) {
      slice.set(fileBytes.subarray(start, start + copyLen), 0);
    }
    return {
      status: 206,
      ok: true,
      // Copy only the requested slice -- slice.buffer would hand back the WHOLE
      // underlying ArrayBuffer (fine for small fixtures, fatal for the >20MB
      // budget fixture where the tokenizer must fetch chunk by chunk).
      arrayBuffer: () => Promise.resolve(slice.slice(0).buffer),
    };
  });
  vi.stubGlobal("fetch", mock);
  return { mock, calls };
}

export function makeRangeIgnoredFetchMock(fileBytes: Uint8Array) {
  const calls: Array<{ url: string; range: string | null; canceled: boolean }> =
    [];
  const mock = vi.fn((url: RequestInfo | URL, init?: RequestInit) => {
    const range = new Headers(init?.headers).get("Range");
    const record = { url: urlName(url), range, canceled: false };
    calls.push(record);
    return Promise.resolve({
      status: 200,
      ok: true,
      body: {
        cancel: () => {
          record.canceled = true;
          return Promise.resolve();
        },
      },
      // Every 200 response carries the full file; only the non-Range request's
      // body is actually read.
      arrayBuffer: () => Promise.resolve(fileBytes.slice().buffer),
    });
  });
  vi.stubGlobal("fetch", mock);
  return { mock, calls };
}

export function totalFetchedBytes(
  calls: Array<{ range: string | null }>,
): number {
  const re = /bytes=(\d+)-(\d+)/;
  return calls.reduce((sum, c) => {
    const m = re.exec(c.range ?? "");
    if (!m) return sum;
    return sum + (Number(m[2]) - Number(m[1]) + 1);
  }, 0);
}
