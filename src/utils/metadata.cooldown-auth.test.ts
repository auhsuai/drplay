import { expect, describe, it, vi, beforeEach, afterEach } from "vitest";
import type { MetadataCacheRow } from "../db/db";
import { clearAllMetadataCache, V_PLACEHOLDER } from "./metadata";
import { METADATA_AUTH_COOLDOWN_MS, METADATA_NETWORK_COOLDOWN_MS, REAL_METADATA_VERSION } from "./metadata/constants";
import { OP_DEADLINE_MS } from "./driveRangeTokenizer";
import { captureError } from "./errorLog";

import { memoryStore, buildMp3Fixture, makeFetchMock } from "./metadata.testUtils";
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
describe("getTrackMetadata cooldown policy (Phase A4)", () => {
  const fresh = () => import("./metadata");
  const cooldowns = () => import("./metadata/cooldown");
  it("circuit_open does NOT create a per-file cooldown (global gate only)", async () => {
    const { getTrackMetadata, metadataCache } = await fresh();
    const { networkCooldownUntil } = await cooldowns();
    const { resetDriveCircuitBreakerForTests, recordDriveFailure } =
      await import("./driveRangeTokenizer");
    resetDriveCircuitBreakerForTests();
    // Trip the global circuit with three logical throttle failures.
    for (let i = 0; i < 3; i += 1) recordDriveFailure("throttle");
    const { calls } = makeFetchMock(buildMp3Fixture("X", "Y", "Z"));
    const r1 = await getTrackMetadata("co-circuit", "tok", 2048, "c.mp3");
    expect(r1.v).toBe(V_PLACEHOLDER);
    expect(r1.outcome).toBe("circuit_open");
    expect(r1.provisional).toBe(true);
    expect(calls).toHaveLength(0); // rejected without touching the network
    // The global gate is the ONLY punishment: no per-file cooldown.
    expect(networkCooldownUntil.has("co-circuit")).toBe(false);
    // Nothing pinned: an immediate re-mount still tries (and is rejected).
    expect(metadataCache.get("co-circuit")).toBeUndefined();
    resetDriveCircuitBreakerForTests();
  });
  it("a transient network failure still pins the per-file cooldown", async () => {
    const { getTrackMetadata } = await fresh();
    const { networkCooldownUntil } = await cooldowns();
    const { calls } = makeFetchMock(new Uint8Array(0), { reject: true });
    await getTrackMetadata("co-transient", "tok", 2048, "t.mp3");
    expect(networkCooldownUntil.has("co-transient")).toBe(true);
    const before = calls.length;
    await getTrackMetadata("co-transient", "tok", 2048, "t.mp3");
    expect(calls.length).toBe(before); // served the placeholder, no fetch
  });
  it("a successful fetch CLEARS an existing cooldown for that file", async () => {
    const { getTrackMetadata } = await fresh();
    const { networkCooldownUntil, setNetworkCooldown } = await cooldowns();
    setNetworkCooldown("co-cleared", Date.now() + METADATA_NETWORK_COOLDOWN_MS);
    const { calls } = makeFetchMock(
      buildMp3Fixture("Clear Title", "Clear Artist", "Clear Album"),
    );
    // forceNetwork bypasses the cooldown and succeeds → the cooldown is removed.
    const r = await getTrackMetadata(
      "co-cleared",
      "tok",
      2048,
      "clear.mp3",
      undefined,
      true,
    );
    expect(r.v).toBe(REAL_METADATA_VERSION);
    expect(calls.length).toBeGreaterThan(0);
    expect(networkCooldownUntil.has("co-cleared")).toBe(false);
  });
  it("unsupported/parse failures pin the placeholder and never enter a retry loop", async () => {
    const { getTrackMetadata, metadataCache } = await fresh();
    const { calls } = makeFetchMock(new Uint8Array(512).fill(0xde));
    const r = await getTrackMetadata("co-garbage", "tok", 512, "g.mp3");
    expect(r.v).toBe(V_PLACEHOLDER);
    expect(r.outcome).toBe("unsupported");
    // Deterministic: pinned in memory, so a re-mount serves it with no fetch.
    expect(metadataCache.get("co-garbage")?.v).toBe(V_PLACEHOLDER);
    const before = calls.length;
    const r2 = await getTrackMetadata("co-garbage", "tok", 512, "g.mp3");
    expect(r2.v).toBe(V_PLACEHOLDER);
    expect(calls.length).toBe(before);
  });
  it("the cooldown expires and the file becomes retryable afterwards", async () => {
    vi.useFakeTimers();
    const { getTrackMetadata } = await fresh();
    const { networkCooldownUntil } = await cooldowns();
    makeFetchMock(new Uint8Array(0), { reject: true });
    await getTrackMetadata("co-expire", "tok", 2048, "e.mp3");
    expect(networkCooldownUntil.has("co-expire")).toBe(true);
    await vi.advanceTimersByTimeAsync(METADATA_NETWORK_COOLDOWN_MS + 1);
    const fixture = buildMp3Fixture("Back Title", "Back Artist", "Back Album");
    const { calls } = makeFetchMock(fixture);
    const r = await getTrackMetadata("co-expire", "tok", 2048, "e.mp3");
    expect(calls.length).toBeGreaterThan(0);
    expect(r.v).toBe(REAL_METADATA_VERSION);
    expect(r.title).toBe("Back Title");
    vi.useRealTimers();
  });
  it("metadata placeholders carry an explicit outcome + provisional flag", async () => {
    const { getTrackMetadata } = await fresh();
    makeFetchMock(new Uint8Array(0), { reject: true });
    const r = await getTrackMetadata("co-signal", "tok", 2048, "s.mp3");
    expect(r.v).toBe(V_PLACEHOLDER);
    expect(r.outcome).toBe("transient_failure");
    expect(r.provisional).toBe(true);
  });
  it("a real parsed entry is NEVER provisional", async () => {
    const { getTrackMetadata } = await fresh();
    makeFetchMock(buildMp3Fixture("Real T", "Real A", "Real L"));
    const r = await getTrackMetadata("co-real", "tok", 2048, "r.mp3");
    expect(r.v).toBe(REAL_METADATA_VERSION);
    expect(r.outcome).toBe("success");
    expect(r.provisional).toBeUndefined();
  });
  it("one file's timeout does NOT block unrelated files (no global lock)", async () => {
    const { getTrackMetadata } = await fresh();
    // File A times out (2 attempts) — one logical transient failure.
    makeFetchMock(new Uint8Array(0), { reject: true });
    const rA = await getTrackMetadata("co-slow-a", "tok", 2048, "a.mp3");
    expect(rA.v).toBe(V_PLACEHOLDER);
    expect(rA.outcome).toBe("transient_failure");
    // File B is served by a healthy Drive: it must fetch and parse normally.
    const fixture = buildMp3Fixture("Healthy B", "Healthy Artist", "Healthy");
    const { calls: bCalls } = makeFetchMock(fixture);
    const rB = await getTrackMetadata("co-slow-b", "tok", 2048, "b.mp3");
    expect(bCalls.length).toBeGreaterThan(0);
    expect(rB.v).toBe(REAL_METADATA_VERSION);
    expect(rB.title).toBe("Healthy B");
    // The breaker is still closed: nothing global happened.
    const { isDriveCircuitOpen } = await import("./driveRangeTokenizer");
    expect(isDriveCircuitOpen()).toBe(false);
  });
  it("the cooldown is keyed by fileId only (a different size/name is still blocked)", async () => {
    const { getTrackMetadata } = await fresh();
    const { networkCooldownUntil } = await cooldowns();
    makeFetchMock(new Uint8Array(0), { reject: true });
    await getTrackMetadata("co-key", "tok", 2048, "k.mp3");
    expect(networkCooldownUntil.has("co-key")).toBe(true);
    const { calls } = makeFetchMock(buildMp3Fixture("X", "Y", "Z"));
    // Same id, DIFFERENT size+name: still inside the cooldown (deliberate).
    const r = await getTrackMetadata("co-key", "tok", 4096, "other-name.mp3");
    expect(r.v).toBe(V_PLACEHOLDER);
    expect(calls).toHaveLength(0);
  });
});
describe("getTrackMetadata auth recovery (Slice A1)", () => {
  const fresh = () => import("./metadata");
  const cooldowns = () => import("./metadata/cooldown");
  // A fetch stub that answers 401 to the first `failures` requests and then
  // serves `fixture` bytes like the real Drive range endpoint.
  function installAuthBlipFetch(fixture: Uint8Array, failures: number) {
    const calls: Array<{ range: string | null }> = [];
    const mock = vi.fn((_url: RequestInfo | URL, init?: RequestInit) => {
      const range = new Headers(init?.headers).get("Range");
      calls.push({ range });
      if (calls.length <= failures) {
        return Promise.resolve({
          status: 401,
          ok: false,
          headers: new Headers(),
          arrayBuffer: () => Promise.resolve(new ArrayBuffer(0)),
          json: () => Promise.resolve(undefined),
          clone: () => ({ json: () => Promise.resolve(undefined) }),
        });
      }
      const m = /bytes=(\d+)-(\d+)/.exec(range ?? "");
      if (!m) throw new Error(`missing Range header: ${String(range)}`);
      const start = Number(m[1]);
      const end = Math.min(Number(m[2]), fixture.length - 1);
      const slice = fixture.subarray(start, end + 1);
      return Promise.resolve({
        status: 206,
        ok: true,
        headers: new Headers(),
        arrayBuffer: () => Promise.resolve(slice.slice(0).buffer),
      });
    });
    vi.stubGlobal("fetch", mock);
    return { mock, calls };
  }
  it("a 401 is TRANSIENT: it is cooldown-gated (never pinned) and the next window parses for real", async () => {
    vi.useFakeTimers();
    try {
      const { getTrackMetadata, metadataCache } = await fresh();
      const { networkCooldownUntil } = await cooldowns();
      const { calls } = installAuthBlipFetch(
        new Uint8Array(0),
        Number.MAX_SAFE_INTEGER,
      );
      const r1 = await getTrackMetadata("auth-401", "tok", 2048, "a.mp3");
      expect(r1.v).toBe(V_PLACEHOLDER);
      expect(r1.outcome).toBe("transient_failure");
      // NEVER pinned into the memory cache (that is what killed the track's
      // title/cover for the whole session before this slice).
      expect(metadataCache.get("auth-401")).toBeUndefined();
      // One upstream GET: no refresh produced a new token, so no retry.
      expect(calls).toHaveLength(1);
      expect(networkCooldownUntil.has("auth-401")).toBe(true);
      // Re-mount inside the SHORT auth cooldown: placeholder, zero network.
      const r2 = await getTrackMetadata("auth-401", "tok", 2048, "a.mp3");
      expect(calls).toHaveLength(1);
      expect(r2.v).toBe(V_PLACEHOLDER);
      // The auth cooldown (15s) expires: the natural re-fetch runs and the
      // recovered token yields real metadata — the blip did not cost the file
      // its metadata for the session.
      await vi.advanceTimersByTimeAsync(METADATA_AUTH_COOLDOWN_MS + 1);
      const fixture = buildMp3Fixture("Auth Back", "Auth Artist", "Auth Album");
      const { calls: okCalls } = installAuthBlipFetch(fixture, 0);
      const r3 = await getTrackMetadata("auth-401", "tok", 2048, "a.mp3");
      expect(okCalls.length).toBeGreaterThan(0);
      expect(r3.v).toBe(REAL_METADATA_VERSION);
      expect(r3.title).toBe("Auth Back");
    } finally {
      vi.useRealTimers();
    }
  });
  it("retries the range ONCE when the refresh returns a DIFFERENT token (blip recovered inside one op)", async () => {
    const { getTrackMetadata } = await fresh();
    refreshAccessTokenOnceMock.mockResolvedValue("fresh-token");
    const fixture = buildMp3Fixture(
      "Fresh Title",
      "Fresh Artist",
      "Fresh Album",
    );
    // First request 401, then real bytes: the page retry must land.
    const { mock } = installAuthBlipFetch(fixture, 1);
    const r = await getTrackMetadata(
      "auth-fresh",
      "tok",
      fixture.length,
      "fresh.mp3",
    );
    expect(r.v).toBe(REAL_METADATA_VERSION);
    expect(r.title).toBe("Fresh Title");
    expect(mock).toHaveBeenCalledTimes(2);
    expect(refreshAccessTokenOnceMock).toHaveBeenCalledTimes(1);
    expect(waitForSwTokenPushMock).toHaveBeenCalledTimes(1);
    // A recovered 401 is NOT a failure: no 'unsupported' outcome in the log.
    const messages = vi
      .mocked(captureError)
      .mock.calls.map(([arg]) => arg.message);
    expect(messages.some((m) => m.includes("unsupported"))).toBe(false);
  });
  it("does NOT retry when the refreshed token equals the one already in play (no doubled retry with the SW)", async () => {
    const { getTrackMetadata, metadataCache } = await fresh();
    // getValidToken(true) returns the SAME token the caller passed: the SW
    // already waited up to 10s and retried this exact token, so a page retry
    // would only double the upstream GETs.
    refreshAccessTokenOnceMock.mockResolvedValue("tok");
    const { calls } = installAuthBlipFetch(
      new Uint8Array(0),
      Number.MAX_SAFE_INTEGER,
    );
    const r = await getTrackMetadata("auth-same", "tok", 2048, "same.mp3");
    expect(calls).toHaveLength(1);
    expect(refreshAccessTokenOnceMock).toHaveBeenCalledTimes(1);
    expect(waitForSwTokenPushMock).not.toHaveBeenCalled();
    expect(r.v).toBe(V_PLACEHOLDER);
    expect(r.outcome).toBe("transient_failure");
    expect(metadataCache.get("auth-same")).toBeUndefined();
  });
  it("a rejected refresh falls back to the transient 401 path (no retry, no pin)", async () => {
    const { getTrackMetadata, metadataCache } = await fresh();
    refreshAccessTokenOnceMock.mockRejectedValue(new Error("refresh blew up"));
    const { calls } = installAuthBlipFetch(
      new Uint8Array(0),
      Number.MAX_SAFE_INTEGER,
    );
    const r = await getTrackMetadata("auth-throw", "tok", 2048, "throw.mp3");
    expect(calls).toHaveLength(1);
    expect(r.v).toBe(V_PLACEHOLDER);
    expect(r.outcome).toBe("transient_failure");
    expect(metadataCache.get("auth-throw")).toBeUndefined();
  });
});
describe("one logical metadata range op has a BOUNDED upstream attempt count", () => {
  const fresh = () => import("./metadata");
  it("a throttled metadata range issues at most 3 upstream GETs (page retry only, SW does not multiply)", async () => {
    const fixture = buildMp3Fixture("T", "A", "L");
    let headCalls = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn((_url: RequestInfo | URL, init?: RequestInit) => {
        const range = new Headers(init?.headers).get("Range");
        if (range?.startsWith("bytes=0-")) headCalls += 1;
        return Promise.resolve({
          status: 429,
          ok: false,
          headers: new Headers(),
          arrayBuffer: () => Promise.resolve(new ArrayBuffer(0)),
          json: () => Promise.resolve(undefined),
          clone: () => ({ json: () => Promise.resolve(undefined) }),
        });
      }),
    );
    const { getTrackMetadata } = await fresh();
    const r = await getTrackMetadata(
      "attempt-bound",
      "tok",
      fixture.length,
      "b.mp3",
    );
    expect(r.v).toBe(V_PLACEHOLDER);
    // ONE logical head range op = initial + MAX_RETRIES(2) = 3. The SW side
    // does not retry metadata-purpose requests, so there is no 3x multiplier.
    expect(headCalls).toBe(3);
    expect(headCalls).toBeLessThanOrEqual(3);
  });
});
describe("A4: ONE op deadline covers the semaphore queue wait", () => {
  const fresh = () => import("./metadata");
  // The fake clock MUST be dropped here: this file's global afterEach only
  // unstubs globals, so a leaked fake clock would freeze Date.now()/
  // performance.now() for every later describe.
  afterEach(() => {
    vi.useRealTimers();
  });
  it("a stalled range op ends as transient_failure with a cooldown instead of parking on the queue", async () => {
    vi.useFakeTimers();
    const fixture = buildMp3Fixture("T", "A", "L");
    // Answers only when the request signal aborts: models an op parked behind a
    // 25-40 fetch mount queue, where the old contract started its 45s timeout
    // only AFTER a slot was granted (i.e. never, until the queue drained).
    const mock = vi.fn(
      (_url: RequestInfo | URL, init?: RequestInit) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener(
            "abort",
            () => {
              reject(
                new DOMException("The operation was aborted", "AbortError"),
              );
            },
            { once: true },
          );
        }),
    );
    vi.stubGlobal("fetch", mock);
    const mod = await fresh();
    let settled = false;
    const pending = mod
      .getTrackMetadata("op-deadline", "tok", fixture.length, "dl.mp3")
      .then((r) => {
        settled = true;
        return r;
      });
    await vi.advanceTimersByTimeAsync(OP_DEADLINE_MS - 1);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    const r1 = await pending;
    // A deadline is TRANSIENT, never a deterministic pin: the placeholder stays
    // retryable (an "unsupported" outcome would be pinned for the session).
    expect(r1.v).toBe(V_PLACEHOLDER);
    expect(r1.outcome).toBe("transient_failure");
    expect(mod.metadataCache.has("op-deadline")).toBe(false);
    // The per-file network cooldown is in effect: a re-mount inside the window
    // issues ZERO new range requests.
    const fetchesAfterDeadline = mock.mock.calls.length;
    expect(fetchesAfterDeadline).toBeGreaterThan(0);
    const r2 = await mod.getTrackMetadata(
      "op-deadline",
      "tok",
      fixture.length,
      "dl.mp3",
    );
    expect(r2.outcome).toBe("transient_failure");
    expect(mock.mock.calls.length).toBe(fetchesAfterDeadline);
  });
});