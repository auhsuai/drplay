import { afterEach, describe, expect, it, vi } from "vitest";
import { makeFakeIndexedDb, makeSw, roundtrip, flush, patternBody, corsFiltered, callsFor } from "./swByteCache.testUtils";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("sw.js byte-range cache (IndexedDB) — Slice 1 contract", () => {
  it("contract 1: a fully covered range is served from IDB with zero Drive fetches", async () => {
    vi.stubGlobal("indexedDB", makeFakeIndexedDb());
    const sw = makeSw();
    const fetchMock = vi
      .fn()
      .mockResolvedValue(corsFiltered(300, patternBody(300)));
    vi.stubGlobal("fetch", fetchMock);

    await roundtrip(sw, "abc", "bytes=0-"); // miss → Drive, learns total
    await flush(); // background write-through lands

    const cached = await roundtrip(sw, "abc", "bytes=0-299");
    expect(fetchMock).toHaveBeenCalledTimes(1); // RED if cache never serves
    expect(cached.status).toBe(206);
    expect(cached.headers.get("Content-Range")).toBe("bytes 0-299/300");
    expect(cached.headers.get("Content-Type")).toBe("audio/mpeg");
    expect(await cached.text()).toBe(patternBody(300));
  });

  it("contract 2: misses fetch Drive exactly as before (legacy headers + no-store); mid-chunk heads are discarded, not cached", async () => {
    vi.stubGlobal("indexedDB", makeFakeIndexedDb());
    const sw = makeSw();
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(corsFiltered(262144, patternBody(262144)))
      .mockResolvedValue(corsFiltered(100, patternBody(100)));
    vi.stubGlobal("fetch", fetchMock);

    const warm = await roundtrip(sw, "abc", "bytes=0-"); // chunk0 full, learns total
    expect(warm.headers.get("Content-Range")).toBe("bytes 0-262143/262144");
    await flush();
    // Beyond chunk0 (chunk1 absent) → miss; the mock's 100-byte body starts
    // mid-chunk (head skip 100) and ends inside it → nothing storeable.
    const missed = await roundtrip(sw, "abc", "bytes=262244-262343");
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(missed.status).toBe(206);
    expect(missed.headers.get("Content-Range")).toBeNull(); // end ≥ total → legacy untouched
    expect(missed.headers.get("Content-Type")).toBe("audio/mpeg");
    const driveRequest = fetchMock.mock.calls[1]?.[0] as Request;
    expect(driveRequest.cache).toBe("no-store"); // Chromium bug 1026876 guard
    expect(driveRequest.headers.get("Authorization")).toBe("Bearer tok");
    await flush();
    const again = await roundtrip(sw, "abc", "bytes=262244-262343");
    expect(fetchMock).toHaveBeenCalledTimes(3); // discarded head never fakes a hit
    expect(again.headers.get("Content-Range")).toBeNull();
  });

  it("contract 3: total size persists to IDB — seek still annotated after the in-memory LRU evicts", async () => {
    vi.stubGlobal("indexedDB", makeFakeIndexedDb());
    const sw = makeSw();
    // contentLength 300000 vs a 300-byte body: exactly the partial-cache shape
    // (total learned + persisted; only chunk0's 300-byte prefix is stored).
    // Fresh Response per call: a real network never reuses a consumed body,
    // and tee() locks the shared mock object on the second call.
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(corsFiltered(300000, patternBody(300)))
      .mockImplementation(() =>
        Promise.resolve(corsFiltered(100, patternBody(100))),
      );
    vi.stubGlobal("fetch", fetchMock);

    await roundtrip(sw, "abc", "bytes=0-"); // learns total 300000, persists it
    await flush();
    // Flood the 1000-entry in-memory LRU so 'abc' is evicted from the Map.
    for (let i = 0; i <= 1000; i++) {
      await roundtrip(sw, `f${String(i)}`, "bytes=0-");
    }
    await flush();

    const seek = await roundtrip(sw, "abc", "bytes=256000-256099");
    expect(callsFor(fetchMock, "abc")).toBe(2); // 1 warm-up + 1 seek (miss)
    expect(seek.status).toBe(206);
    // RED if the total was only in-memory: Content-Range would be null and
    // Chromium would refuse to decode this 206 (SRC_NOT_SUPPORTED).
    expect(seek.headers.get("Content-Range")).toBe(
      "bytes 256000-256099/300000",
    );
  });

  it("contract 4a: IDB open failure degrades to the legacy pass-through with a warn log", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.stubGlobal(
      "indexedDB",
      makeFakeIndexedDb({
        openError: { name: "InvalidStateError", message: "db locked" },
      }),
    );
    const sw = makeSw();
    // Fresh Response per call — a real network never reuses a consumed body,
    // and tee() on a shared mock object locks/disturbs it on the second call.
    const fetchMock = vi
      .fn()
      .mockImplementation(() =>
        Promise.resolve(corsFiltered(300, patternBody(300))),
      );
    vi.stubGlobal("fetch", fetchMock);

    const response = await roundtrip(sw, "abc", "bytes=0-");
    expect(response.status).toBe(206);
    expect(response.headers.get("Content-Range")).toBe("bytes 0-299/300");
    expect(response.headers.get("Content-Type")).toBe("audio/mpeg");
    expect(await response.text()).toBe(patternBody(300));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await flush();
    expect(warnSpy).toHaveBeenCalled(); // classified warn, never silent

    const second = await roundtrip(sw, "abc", "bytes=0-299");
    expect(fetchMock).toHaveBeenCalledTimes(2); // nothing was cached
    expect(second.headers.get("Content-Range")).toBe("bytes 0-299/300");
  });

  it("contract 4b: QuotaExceededError on write keeps the response intact and logs a classified warning", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.stubGlobal(
      "indexedDB",
      makeFakeIndexedDb({
        failPut: { name: "QuotaExceededError", message: "quota exceeded" },
      }),
    );
    const sw = makeSw();
    const fetchMock = vi
      .fn()
      .mockImplementation(() =>
        Promise.resolve(corsFiltered(300, patternBody(300))),
      );
    vi.stubGlobal("fetch", fetchMock);

    const response = await roundtrip(sw, "abc", "bytes=0-");
    expect(response.status).toBe(206);
    expect(response.headers.get("Content-Type")).toBe("audio/mpeg");
    expect(await response.text()).toBe(patternBody(300));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await flush();
    expect(warnSpy).toHaveBeenCalled();
    const write = await roundtrip(sw, "abc", "bytes=0-299");
    expect(fetchMock).toHaveBeenCalledTimes(2); // failed writes never fake a hit
    expect(await write.text()).toBe(patternBody(300));
  });

  it("contract 5: the byte cap evicts least-recently-accessed chunks first (named constant, test seam)", async () => {
    vi.stubGlobal("indexedDB", makeFakeIndexedDb());
    const sw = makeSw(400); // 400-byte cap seam instead of 512MB
    // Fresh Response per call — tee() locks a shared mock body on call 2.
    const fetchMock = vi
      .fn()
      .mockImplementation(() =>
        Promise.resolve(corsFiltered(300, patternBody(300))),
      );
    vi.stubGlobal("fetch", fetchMock);

    await roundtrip(sw, "aaa", "bytes=0-"); // 300 bytes cached
    await flush();
    await roundtrip(sw, "bbb", "bytes=0-"); // 600 > 400 → evict 'aaa' (older LRU)
    await flush();

    const kept = await roundtrip(sw, "bbb", "bytes=0-299");
    expect(callsFor(fetchMock, "bbb")).toBe(1); // 'bbb' survived (newer access)
    expect(await kept.text()).toBe(patternBody(300));
    const evicted = await roundtrip(sw, "aaa", "bytes=0-299");
    expect(callsFor(fetchMock, "aaa")).toBe(2); // 'aaa' was evicted → refetch
    expect(await evicted.text()).toBe(patternBody(300));
  });

  it("contract 7: a shorter later write never shrinks a stored chunk prefix (extend-only merge)", async () => {
    vi.stubGlobal("indexedDB", makeFakeIndexedDb());
    const sw = makeSw();
    // Fresh Response per call — tee() locks a shared mock body on call 2.
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(corsFiltered(100, patternBody(100)))
      .mockImplementation(() =>
        Promise.resolve(corsFiltered(300, patternBody(300))),
      );
    vi.stubGlobal("fetch", fetchMock);

    const partial = await roundtrip(sw, "abc", "bytes=0-99"); // chunk0 prefix 100
    expect(partial.headers.get("Content-Range")).toBeNull(); // total unknown yet
    await flush();
    const full = await roundtrip(sw, "abc", "bytes=0-"); // miss → extend chunk0 to 300
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(full.headers.get("Content-Range")).toBe("bytes 0-299/300");
    await flush();
    const extended = await roundtrip(sw, "abc", "bytes=0-150");
    expect(fetchMock).toHaveBeenCalledTimes(2); // chunk0 kept the LONGER prefix
    expect(await extended.text()).toBe(patternBody(151));
    expect(extended.headers.get("Content-Range")).toBe("bytes 0-150/300");
  });

  // ---- Phase B3: metadata-purpose requests never touch drplay-bytes --------
  it("metadata-purpose ranges write NOTHING to drplay-bytes (and later audio ranges still miss)", async () => {
    vi.stubGlobal("indexedDB", makeFakeIndexedDb());
    const sw = makeSw();
    const fetchMock = vi
      .fn()
      .mockImplementation(() =>
        Promise.resolve(corsFiltered(256, patternBody(256))),
      );
    vi.stubGlobal("fetch", fetchMock);

    const meta = await roundtrip(sw, "meta-f", "bytes=0-65535", "metadata");
    expect(meta.status).toBe(206);
    expect(await meta.text()).toBe(patternBody(256));
    await flush();

    // A second metadata range still hits Drive (nothing was cached).
    await roundtrip(sw, "meta-f", "bytes=0-65535", "metadata");
    await flush();
    expect(callsFor(fetchMock, "meta-f")).toBe(2);

    // A later playback range for the same file is still a MISS.
    await roundtrip(sw, "meta-f", "bytes=0-255");
    await flush();
    expect(callsFor(fetchMock, "meta-f")).toBe(3);
  });

  it("metadata-purpose requests also SKIP reads: a warm playback cache is not served to the parser", async () => {
    vi.stubGlobal("indexedDB", makeFakeIndexedDb());
    const sw = makeSw();
    const fetchMock = vi
      .fn()
      .mockImplementation(() =>
        Promise.resolve(corsFiltered(300, patternBody(300))),
      );
    vi.stubGlobal("fetch", fetchMock);

    // Warm the playback cache for the file.
    await roundtrip(sw, "both-f", "bytes=0-");
    await flush();
    const warmHits = callsFor(fetchMock, "both-f");

    // A cached-servable metadata range must NOT be answered from the cache.
    const meta = await roundtrip(sw, "both-f", "bytes=0-299", "metadata");
    expect(meta.status).toBe(206);
    expect(callsFor(fetchMock, "both-f")).toBe(warmHits + 1);
  });

  it("an audio (unmarked) request still write-throughs and serves from cache", async () => {
    vi.stubGlobal("indexedDB", makeFakeIndexedDb());
    const sw = makeSw();
    const fetchMock = vi
      .fn()
      .mockImplementation(() =>
        Promise.resolve(corsFiltered(300, patternBody(300))),
      );
    vi.stubGlobal("fetch", fetchMock);

    await roundtrip(sw, "audio-f", "bytes=0-");
    await flush();
    const hit = await roundtrip(sw, "audio-f", "bytes=0-299");
    expect(await hit.text()).toBe(patternBody(300));
    expect(callsFor(fetchMock, "audio-f")).toBe(1); // served from cache
  });

  it("a multi-chunk playback body runs ONE eviction sweep after the batch, not one per chunk", async () => {
    let getAllCalls = 0;
    vi.stubGlobal(
      "indexedDB",
      makeFakeIndexedDb({
        onGetAll: (storeName) => {
          if (storeName === "meta") getAllCalls += 1;
        },
      }),
    );
    const sw = makeSw(1_000_000); // generous cap: no eviction needed
    // 3 x 256KB chunks worth of body.
    const bodyLen = 3 * 256 * 1024;
    const fetchMock = vi
      .fn()
      .mockImplementation(() =>
        Promise.resolve(corsFiltered(bodyLen, patternBody(300))),
      );
    vi.stubGlobal("fetch", fetchMock);

    await roundtrip(sw, "batch-f", "bytes=0-");
    await flush();
    await flush();

    // 3 chunks stored -> exactly ONE eviction sweep (was 3 before Phase B3).
    expect(getAllCalls).toBe(1);
  });

  it("metadata-purpose responses keep auth, Range and Content-Range semantics", async () => {
    vi.stubGlobal("indexedDB", makeFakeIndexedDb());
    const sw = makeSw();
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(corsFiltered(300, patternBody(300)))
      .mockImplementation(() =>
        Promise.resolve(corsFiltered(100, patternBody(100))),
      );
    vi.stubGlobal("fetch", fetchMock);

    // Learn the total via an open-ended playback request.
    await roundtrip(sw, "sem-f", "bytes=0-");
    await flush();
    const response = await roundtrip(sw, "sem-f", "bytes=100-199", "metadata");
    expect(response.status).toBe(206);
    expect(response.headers.get("Content-Range")).toBe("bytes 100-199/300");
    expect(response.headers.get("Content-Type")).toBe("audio/mpeg");
    // The upstream request still carries the caller's Range + injected auth.
    const lastRequest = fetchMock.mock.calls[
      fetchMock.mock.calls.length - 1
    ]?.[0] as Request;
    expect(lastRequest.headers.get("Range")).toBe("bytes=100-199");
    expect(lastRequest.headers.get("Authorization")).toBe("Bearer tok");
  });
});
