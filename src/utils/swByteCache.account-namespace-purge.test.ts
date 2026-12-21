import { afterEach, describe, expect, it, vi } from "vitest";
import { makeFakeIndexedDb, makeSw, emitToken, roundtrip, flush, patternBody, corsFiltered } from "./swByteCache.testUtils";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("sw.js byte-cache account namespace + purge", () => {
  it("RED #5: an account switch purges the cache — the old account's bytes are never served", async () => {
    const idb = makeFakeIndexedDb();
    vi.stubGlobal("indexedDB", idb);
    const sw = makeSw();
    const bodyA = "a".repeat(300);
    const bodyB = "b".repeat(300);
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(corsFiltered(300, bodyA))
      .mockImplementation(() => Promise.resolve(corsFiltered(300, bodyB)));
    vi.stubGlobal("fetch", fetchMock);

    const warm = await roundtrip(
      sw,
      "abc",
      "bytes=0-",
      undefined,
      "a@example.com",
    );
    expect(await warm.text()).toBe(bodyA);
    await flush();

    // Same account: the warm range is a cache HIT (namespace unchanged).
    const accountAHit = await roundtrip(
      sw,
      "abc",
      "bytes=0-299",
      undefined,
      "a@example.com",
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(await accountAHit.text()).toBe(bodyA);

    // Account switch: UPDATE_TOKEN carries a different account → purge.
    emitToken(sw, "tok-b", "b@example.com");
    await flush();

    const afterSwitch = await roundtrip(
      sw,
      "abc",
      "bytes=0-299",
      undefined,
      "b@example.com",
    );
    // RED pre-fix: still served from A's cache (fetch called once), so both the
    // call count and the body assertion fail.
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(await afterSwitch.text()).toBe(bodyB);
    expect(idb.deleteCalls).toContain("drplay-bytes");
  });

  it("RED #12: PURGE_BYTE_CACHE wipes the durable cache — the same range misses afterwards", async () => {
    const idb = makeFakeIndexedDb();
    vi.stubGlobal("indexedDB", idb);
    const sw = makeSw();
    const fetchMock = vi
      .fn()
      .mockImplementation(() =>
        Promise.resolve(corsFiltered(300, patternBody(300))),
      );
    vi.stubGlobal("fetch", fetchMock);

    await roundtrip(sw, "purge-f", "bytes=0-");
    await flush();
    const hit = await roundtrip(sw, "purge-f", "bytes=0-299");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(await hit.text()).toBe(patternBody(300));

    sw.emit("message", { data: { type: "PURGE_BYTE_CACHE" } });
    await flush();
    await flush();

    const afterPurge = await roundtrip(sw, "purge-f", "bytes=0-299");
    // RED pre-fix: the message was ignored → served from cache (fetch count 1)
    // and deleteDatabase was never called.
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(await afterPurge.text()).toBe(patternBody(300));
    expect(idb.deleteCalls).toContain("drplay-bytes");
  });

  it("backward compat: a token-only UPDATE_TOKEN keeps the legacy namespace and the cache", async () => {
    vi.stubGlobal("indexedDB", makeFakeIndexedDb());
    const sw = makeSw();
    const fetchMock = vi
      .fn()
      .mockImplementation(() =>
        Promise.resolve(corsFiltered(300, patternBody(300))),
      );
    vi.stubGlobal("fetch", fetchMock);

    await roundtrip(sw, "legacy-f", "bytes=0-");
    await flush();

    // No account field — legacy/tests. Must NOT purge and must NOT change the
    // namespace, so the warm range keeps serving from IDB.
    emitToken(sw, "tok-2");
    await flush();

    const hit = await roundtrip(sw, "legacy-f", "bytes=0-299");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(await hit.text()).toBe(patternBody(300));
  });
});
