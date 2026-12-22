import { expect, describe, it, vi, beforeEach, afterEach } from "vitest";
import type { MetadataCacheRow } from "../db/db";
import { clearAllMetadataCache, V_PLACEHOLDER } from "./metadata";
import { METADATA_NETWORK_COOLDOWN_MS } from "./metadata/constants";
import { captureError } from "./errorLog";
import { compressCoverVariants, FULL_MAX_SIZE } from "./coverCompress";
import {
  memoryStore,
  buildMp3Fixture,
  buildMinimalMkv,
  makeJpeg,
  buildHugeTagMp3,
  makeFetchMock,
} from "./metadata.testUtils";
const { filesUpdate, postCoverToCacheMock } = vi.hoisted(() => ({
  filesUpdate: vi.fn(() => 1),
  postCoverToCacheMock: vi.fn(() => Promise.resolve()),
}));
const tokenizerConstructions = vi.hoisted(
  () =>
    [] as Array<{
      budgetBytes: number | undefined;
      budgetUsedBytes: number | undefined;
    }>,
);
vi.mock("./coverStore", () => ({
  postCoverToCache: postCoverToCacheMock,
}));
vi.mock("../db/db", () => ({
  db: {
    metadataCache: {
      get: (key: string) => Promise.resolve(memoryStore.get(key)),
      put: (row: MetadataCacheRow) => {
        memoryStore.set(row.key, row);
        return Promise.resolve();
      },
      delete: (key: string) => {
        memoryStore.delete(key);
        return Promise.resolve();
      },
    },
    files: {
      update: filesUpdate,
    },
  },
}));
vi.mock("./errorLog", () => ({
  captureError: vi.fn(() => undefined),
}));
vi.mock("./coverCompress", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./coverCompress")>();
  return { ...actual, compressCoverVariants: vi.fn() };
});
vi.mock("./driveRangeTokenizer", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./driveRangeTokenizer")>();
  return {
    ...actual,
    DriveRangeTokenizer: class extends actual.DriveRangeTokenizer {
      constructor(
        fileId: string,
        size: number,
        options?: {
          budgetBytes?: number;
          budgetUsedBytes?: number;
          abortSignal?: AbortSignal;
        },
      ) {
        super(fileId, size, options);
        tokenizerConstructions.push({
          budgetBytes: options?.budgetBytes,
          budgetUsedBytes: options?.budgetUsedBytes,
        });
      }
    },
  };
});
const { refreshAccessTokenOnceMock, waitForSwTokenPushMock } = vi.hoisted(
  () => ({
    refreshAccessTokenOnceMock: vi.fn<() => Promise<string | null>>(() =>
      Promise.resolve(null),
    ),
    waitForSwTokenPushMock: vi.fn<() => Promise<void>>(() => Promise.resolve()),
  }),
);
vi.mock("./metadata/authRecovery", () => ({
  AUTH_TOKEN_PUSH_SETTLE_MS: 250,
  refreshAccessTokenOnce: refreshAccessTokenOnceMock,
  waitForSwTokenPush: waitForSwTokenPushMock,
}));
vi.mock("music-metadata", async (importOriginal) => {
  const actual = await importOriginal<typeof import("music-metadata")>();
  return { ...actual, parseFromTokenizer: vi.fn(actual.parseFromTokenizer) };
});
beforeEach(async () => {
  memoryStore.clear();
  filesUpdate.mockClear();
  tokenizerConstructions.length = 0;
  vi.mocked(captureError).mockClear();
  // Slice A1: default auth recovery = "no new token", so every test that does
  // not opt in keeps the historical 401 behavior (single attempt, no retry).
  refreshAccessTokenOnceMock.mockReset();
  refreshAccessTokenOnceMock.mockImplementation(() => Promise.resolve(null));
  waitForSwTokenPushMock.mockReset();
  waitForSwTokenPushMock.mockImplementation(() => Promise.resolve());
  clearAllMetadataCache();
  // Fix H: the Drive throttle breaker is module-level, and these tests share
  // ONE tokenizer module instance across describe blocks (fresh() is a cached
  // dynamic import) — failures from unrelated scenarios would otherwise
  // accumulate and trip the circuit mid-file (every later test would fail
  // fast into a v:9 placeholder). Importing here (not statically) resolves
  // the same registry instance the tests' fresh() imports use, even after
  // vi.resetModules() in the dedup describe.
  const { resetDriveCircuitBreakerForTests } =
    await import("./driveRangeTokenizer");
  resetDriveCircuitBreakerForTests();
});
afterEach(() => {
  vi.unstubAllGlobals();
});
describe("Phase 8: video header enrichment vs unsupported containers", () => {
  const fresh = () => import("./metadata");
  // Phase 8: parseable containers (MKV/MP4/WebM/MOV/3GP) go through the
  // range-read header pipeline for codec/resolution/subtitle extraction.
  // Containers music-metadata cannot parse (.avi/.wmv/...) keep the
  // zero-network filename-titled placeholder.
  it(".avi is served a filename-titled placeholder with zero network work", async () => {
    const tokenizersBefore = tokenizerConstructions.length;
    const { mock } = makeFetchMock(new Uint8Array(512).fill(0xde));
    const { getTrackMetadata } = await fresh();
    const r = await getTrackMetadata(
      "video-avi",
      "tok",
      2048,
      "Big Buck Bunny.avi",
    );
    expect(r.v).toBe(V_PLACEHOLDER);
    expect(r.title).toBe("Big Buck Bunny");
    expect(r.artist).toBe("Unknown Artist");
    expect(r.duration).toBe(0);
    expect(r.durationEstimated).toBe(true);
    expect(r.size).toBe(2048);
    expect(r.pictureData).toBeNull();
    expect(r.pictureDataFull).toBeNull();
    expect(mock).not.toHaveBeenCalled();
    expect(tokenizerConstructions.length).toBe(tokenizersBefore);
    expect(vi.mocked(captureError)).not.toHaveBeenCalled();
  });
  it(".mkv and .mp4 (uppercase preserved) enter the range-read header pipeline", async () => {
    const mkv = buildMinimalMkv();
    makeFetchMock(mkv);
    const { getTrackMetadata } = await fresh();
    const r = await getTrackMetadata(
      "video-mkv-ok",
      "tok",
      mkv.length,
      "Clip.mkv",
    );
    expect(r.v).toBe(8);
    expect(r.codec).toBe("hevc");
    expect(r.videoWidth).toBe(1920);
    expect(r.videoHeight).toBe(1080);
    // Garbage MP4 bytes: the network path is attempted, then the deterministic
    // placeholder renders the filename with no crash.
    const { mock } = makeFetchMock(new Uint8Array(512).fill(0xde));
    for (const name of ["Clip.mp4", "Clip.MP4"]) {
      const bad = await getTrackMetadata(`video-${name}`, "tok", 2048, name);
      expect(bad.v, name).toBe(V_PLACEHOLDER);
      expect(bad.title, name).toBe("Clip");
      expect(bad.artist, name).toBe("Unknown Artist");
    }
    expect(mock).toHaveBeenCalled();
  });
  it("regression: audio still goes through the real parse", async () => {
    makeFetchMock(buildMp3Fixture("Song Title", "Song Artist", "Song Album"));
    const { getTrackMetadata } = await fresh();
    const r = await getTrackMetadata("audio-ok", "tok", 2048, "song.mp3");
    expect(r.v).toBe(8);
    expect(r.title).toBe("Song Title");
    expect(r.artist).toBe("Song Artist");
  });
});
describe("getTrackMetadata head fetch + transient network failures", () => {
  const fresh = () => import("./metadata");
  beforeEach(() => {
    vi.mocked(compressCoverVariants).mockReset();
    vi.mocked(compressCoverVariants).mockImplementation(
      (_data, _fmt, variants) =>
        Promise.resolve(
          variants.map((v) => ({
            ok: true as const,
            result: {
              data:
                v.maxSize >= FULL_MAX_SIZE
                  ? new Uint8Array([9, 8, 7])
                  : new Uint8Array([1, 2, 3]),
              format: "image/jpeg",
              keptOriginal: false,
            },
          })),
        ),
    );
  });
  it("fetches the whole sub-1.5MB file in a single blind head request (140KB tag)", async () => {
    // SLICE 2 CONTRACT CHANGE: the blind head fetch (1.5MB, clamped to the
    // file size) covers the ENTIRE file — one request, no byte-0 tag
    // refetch. (Old contract: 128KB head + a byte-0 tag-region refetch = 2
    // requests for this same fixture.)
    const fixture = buildHugeTagMp3(140 * 1024, {
      title: "Head Song",
      artist: "Head Artist",
      album: "Head Album",
      image: makeJpeg(),
    });
    const { calls } = makeFetchMock(fixture);
    const { getTrackMetadata } = await fresh();
    const r = await getTrackMetadata(
      "head-1",
      "tok",
      fixture.length,
      "head.mp3",
    );
    expect(r.v).toBe(8);
    expect(calls[0]?.range).toBe(`bytes=0-${String(fixture.length - 1)}`);
    expect(calls).toHaveLength(1);
  });
  it("recovers from a transient timeout on the head request and parses", async () => {
    const fixture = buildMp3Fixture(
      "Retry Title",
      "Retry Artist",
      "Retry Album",
    );
    const mock = vi
      .fn()
      .mockRejectedValueOnce(
        new DOMException("The operation timed out", "TimeoutError"),
      )
      .mockImplementation((_url: RequestInfo | URL, init?: RequestInit) => {
        const headers = new Headers(init?.headers);
        const range = headers.get("Range");
        const m = /bytes=(\d+)-(\d+)/.exec(range ?? "");
        if (!m) throw new Error(`missing Range header: ${String(range)}`);
        const start = Number(m[1]);
        const end = Math.min(Number(m[2]), fixture.length - 1);
        const slice = fixture.subarray(start, end + 1);
        return {
          status: 206,
          ok: true,
          arrayBuffer: () => Promise.resolve(slice.slice(0).buffer),
        };
      });
    vi.stubGlobal("fetch", mock);
    const { getTrackMetadata } = await fresh();
    const r = await getTrackMetadata("retry-1", "tok", 2048, "retry.mp3");
    expect(r.v).toBe(8);
    expect(r.title).toBe("Retry Title");
    expect(mock).toHaveBeenCalledTimes(2);
  });
  it("does not lock the placeholder after a transient network failure (forceNetwork retry succeeds)", async () => {
    const { getTrackMetadata } = await fresh();
    // First call: network failure -> placeholder is returned (v:9) but must
    // NOT be pinned into the memory cache (it also starts the 60s per-file
    // cooldown, so a plain re-mount would stay a placeholder by design).
    makeFetchMock(new Uint8Array(0), { reject: true });
    const r1 = await getTrackMetadata("net-fail", "tok", 2048, "nf.mp3");
    expect(r1.v).toBe(V_PLACEHOLDER);
    // Second call: the manual retry (forceNetwork, e.g. the RefreshCw button)
    // bypasses the cooldown -> the fetch MUST run again and return real
    // metadata, not the stuck placeholder.
    const fixture = buildMp3Fixture(
      "Recovered",
      "Recovered Artist",
      "Recovered Album",
    );
    const { mock } = makeFetchMock(fixture);
    const r2 = await getTrackMetadata(
      "net-fail",
      "tok",
      2048,
      "nf.mp3",
      undefined,
      true,
    );
    expect(r2.v).toBe(8);
    expect(r2.title).toBe("Recovered");
    expect(mock).toHaveBeenCalled();
  });
});
describe("getTrackMetadata per-file network cooldown", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.resetModules();
  });
  afterEach(() => {
    vi.useRealTimers();
  });
  it("re-mount inside the cooldown returns the placeholder without a new fetch", async () => {
    const { getTrackMetadata } = await import("./metadata");
    // First call: network failure -> placeholder, ONE fetch attempt.
    const { calls } = makeFetchMock(new Uint8Array(0), { reject: true });
    const r1 = await getTrackMetadata("cd-a", "tok", 2048, "cd.mp3");
    expect(r1.v).toBe(V_PLACEHOLDER);
    const callsAfterFail = calls.length;
    expect(callsAfterFail).toBeGreaterThan(0);
    // Re-mount (scroll/filter re-render) inside the 60s cooldown: no new
    // fetch (call count unchanged), placeholder returned, nothing cached.
    const r2 = await getTrackMetadata("cd-a", "tok", 2048, "cd.mp3");
    expect(calls.length).toBe(callsAfterFail);
    expect(r2.v).toBe(V_PLACEHOLDER);
  });
  it("forceNetwork bypasses the cooldown and re-fetches", async () => {
    const { getTrackMetadata } = await import("./metadata");
    const { calls } = makeFetchMock(new Uint8Array(0), { reject: true });
    await getTrackMetadata("cd-b", "tok", 2048, "cd.mp3");
    const callsAfterFail = calls.length;
    // Manual retry (RefreshCw) bypasses the cooldown -> fetch runs again.
    const r = await getTrackMetadata(
      "cd-b",
      "tok",
      2048,
      "cd.mp3",
      undefined,
      true,
    );
    expect(calls.length).toBeGreaterThan(callsAfterFail);
    expect(r.v).toBe(V_PLACEHOLDER);
  });
  it("a failing fileId does not put other fileIds into cooldown", async () => {
    const { getTrackMetadata } = await import("./metadata");
    const { calls } = makeFetchMock(new Uint8Array(0), { reject: true });
    await getTrackMetadata("cd-c", "tok", 2048, "cd.mp3");
    const callsAfterFirst = calls.length;
    // A DIFFERENT fileId is unaffected by cd-c's cooldown -> fetch runs.
    const rOther = await getTrackMetadata("cd-d", "tok", 2048, "cd.mp3");
    expect(calls.length).toBeGreaterThan(callsAfterFirst);
    expect(rOther.v).toBe(V_PLACEHOLDER);
    const callsAfterSecond = calls.length;
    // cd-c is still inside ITS OWN cooldown -> still no new fetch.
    await getTrackMetadata("cd-c", "tok", 2048, "cd.mp3");
    expect(calls.length).toBe(callsAfterSecond);
  });
  it("after the cooldown expires the natural re-fetch runs and can succeed", async () => {
    vi.useFakeTimers();
    const { getTrackMetadata } = await import("./metadata");
    const { calls } = makeFetchMock(new Uint8Array(0), { reject: true });
    await getTrackMetadata("cd-e", "tok", 2048, "cd.mp3");
    expect(calls.length).toBeGreaterThan(0);
    // Cooldown (60s) expires.
    await vi.advanceTimersByTimeAsync(METADATA_NETWORK_COOLDOWN_MS + 1);
    // Drive recovered: the natural re-fetch runs and parses real metadata —
    // proving the failure placeholder was never pinned into the cache.
    const fixture = buildMp3Fixture("Back Song", "Back Artist", "Back Album");
    const { calls: okCalls } = makeFetchMock(fixture);
    const r = await getTrackMetadata("cd-e", "tok", 2048, "cd.mp3");
    expect(okCalls.length).toBeGreaterThan(0);
    expect(r.v).toBe(8);
    expect(r.title).toBe("Back Song");
  });
  it("caller abort mid-fetch does NOT pin the cooldown (immediate re-mount re-fetches)", async () => {
    const { getTrackMetadata } = await import("./metadata");
    // A fetch that stays pending until the caller signal aborts (card
    // unmounted by a scroll) — then rejects with AbortError exactly like a
    // real browser fetch would through the merged timeout signal.
    let abortedFetchCalls = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn((_url: RequestInfo | URL, init?: RequestInit) => {
        abortedFetchCalls += 1;
        const signal = init?.signal;
        return new Promise<never>((_resolve, reject) => {
          if (signal?.aborted) {
            reject(
              new DOMException("This operation was aborted", "AbortError"),
            );
            return;
          }
          signal?.addEventListener(
            "abort",
            () => {
              reject(
                new DOMException("This operation was aborted", "AbortError"),
              );
            },
            { once: true },
          );
        });
      }),
    );
    const controller = new AbortController();
    const r1Promise = getTrackMetadata(
      "cd-abort",
      "tok",
      2048,
      "cd.mp3",
      controller.signal,
    );
    // Abort only once the head request is actually in flight.
    await vi.waitFor(() => {
      expect(abortedFetchCalls).toBeGreaterThan(0);
    });
    controller.abort();
    // B09-1: the aborting caller escapes immediately via raceWithAbortSignal
    // instead of waiting for the shared work's placeholder.
    await expect(r1Promise).rejects.toMatchObject({ name: "AbortError" });
    // Immediate re-mount with a FRESH controller (every real re-mount creates
    // its own AbortController — see useTrackMetadata): Drive is healthy, so
    // the fetch MUST run again and parse real metadata — an abort must never
    // have pinned the 60s cooldown or cached the placeholder.
    const fixture = buildMp3Fixture(
      "Abort Recovery",
      "Recover Artist",
      "Recover Album",
    );
    const { calls: okCalls } = makeFetchMock(fixture);
    const r2 = await getTrackMetadata(
      "cd-abort",
      "tok",
      2048,
      "cd.mp3",
      new AbortController().signal,
    );
    expect(okCalls.length).toBeGreaterThan(0);
    expect(r2.v).toBe(8);
    expect(r2.title).toBe("Abort Recovery");
  });
  it("a deliberate abort logs NO metadata-fetch-failed noise (B09-3)", async () => {
    const { getTrackMetadata } = await import("./metadata");
    // A fetch that stays pending until the caller signal aborts (scroll
    // unmount) — then rejects with AbortError exactly like a real browser
    // fetch would through the merged timeout signal.
    let fetchCalls = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn((_url: RequestInfo | URL, init?: RequestInit) => {
        fetchCalls += 1;
        const signal = init?.signal;
        return new Promise<never>((_resolve, reject) => {
          if (signal?.aborted) {
            reject(
              new DOMException("This operation was aborted", "AbortError"),
            );
            return;
          }
          signal?.addEventListener(
            "abort",
            () => {
              reject(
                new DOMException("This operation was aborted", "AbortError"),
              );
            },
            { once: true },
          );
        });
      }),
    );
    const controller = new AbortController();
    const p = getTrackMetadata(
      "cd-abort-silent",
      "tok",
      2048,
      "cd.mp3",
      controller.signal,
    );
    await vi.waitFor(() => {
      expect(fetchCalls).toBeGreaterThan(0);
    });
    controller.abort();
    // The aborting caller is dropped either way — the observable under test
    // is the error log below (deliberate aborts are not failures).
    await p.catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 0));
    const fetchFailedLogs = vi
      .mocked(captureError)
      .mock.calls.filter(([args]) =>
        args.message.includes("metadata-fetch-failed"),
      );
    expect(fetchFailedLogs).toHaveLength(0);
  });
  it("a REAL network failure still pins the cooldown (no immediate re-fetch)", async () => {
    const { getTrackMetadata } = await import("./metadata");
    const { calls } = makeFetchMock(new Uint8Array(0), { reject: true });
    const r1 = await getTrackMetadata(
      "cd-real-net",
      "tok",
      2048,
      "cd.mp3",
      new AbortController().signal,
    );
    expect(r1.v).toBe(V_PLACEHOLDER);
    const callsAfterFail = calls.length;
    expect(callsAfterFail).toBeGreaterThan(0);
    // Immediate re-mount with a live (non-aborted) signal while Drive is
    // genuinely failing: the 60s cooldown MUST hold — no new fetch.
    const r2 = await getTrackMetadata(
      "cd-real-net",
      "tok",
      2048,
      "cd.mp3",
      new AbortController().signal,
    );
    expect(calls.length).toBe(callsAfterFail);
    expect(r2.v).toBe(V_PLACEHOLDER);
  });
  it("clearAllMetadataCache also drops the per-file network cooldown", async () => {
    const { getTrackMetadata, clearAllMetadataCache } =
      await import("./metadata");
    const { calls } = makeFetchMock(new Uint8Array(0), { reject: true });
    // First mount: real network failure pins the 60s per-file cooldown.
    const r1 = await getTrackMetadata("cd-clear", "tok", 2048, "cd.mp3");
    expect(r1.v).toBe(V_PLACEHOLDER);
    const callsAfterFail = calls.length;
    expect(callsAfterFail).toBeGreaterThan(0);
    // Re-mount inside the cooldown is blocked by design (sanity guard).
    await getTrackMetadata("cd-clear", "tok", 2048, "cd.mp3");
    expect(calls.length).toBe(callsAfterFail);
    // Clearing the whole metadata cache must restore a CLEAN state — the
    // cooldown map included — so the next mount re-fetches immediately.
    clearAllMetadataCache();
    await getTrackMetadata("cd-clear", "tok", 2048, "cd.mp3");
    expect(calls.length).toBeGreaterThan(callsAfterFail);
  });
  it("setNetworkCooldown sweeps expired entries on write (a never-re-read fileId cannot leak forever)", async () => {
    vi.useFakeTimers();
    const { getTrackMetadata } = await import("./metadata");
    const { networkCooldownUntil } = await import("./metadata/cooldown");
    const { calls } = makeFetchMock(new Uint8Array(0), { reject: true });
    // First file fails once and is NEVER re-read afterwards, so the lazy
    // prune on read never runs for it.
    await getTrackMetadata("sweep-old", "tok", 2048, "sweep.mp3");
    expect(networkCooldownUntil.has("sweep-old")).toBe(true);
    // Its cooldown expires while the file stays unread.
    await vi.advanceTimersByTimeAsync(METADATA_NETWORK_COOLDOWN_MS + 1);
    // A later failure for a DIFFERENT file must sweep the expired entry.
    await getTrackMetadata("sweep-new", "tok", 2048, "sweep.mp3");
    expect(networkCooldownUntil.has("sweep-old")).toBe(false);
    expect(networkCooldownUntil.has("sweep-new")).toBe(true);
    expect(calls.length).toBeGreaterThan(0);
  });
});
