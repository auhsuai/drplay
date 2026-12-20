/**
 * The engine: one sync cycle, driven against a FAKE Worker.
 *
 * `fetch` is always stubbed with an in-memory Worker that honours the same wire
 * contract as `sync-worker/src/index.ts` — quoted `ETag` on every 200,
 * `If-None-Match` → 304, `If-Match`/`If-None-Match: *` → 412, 404 for a
 * document that does not exist. That way the tests assert the real HTTP
 * conversation (how many GETs, how many PUTs, what the published document
 * actually contains) instead of a mocked client's calls.
 *
 * IndexedDB is the real Dexie schema on `fake-indexeddb`, so the row-level
 * assertions ("the remote row reached the local table") are real DB reads.
 */

// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

interface CapturedError {
  level?: string;
  source: string;
  message: string;
}

const { captureErrorMock } = vi.hoisted(() => ({
  captureErrorMock: vi.fn<(input: CapturedError) => Promise<void>>(
    async () => {},
  ),
}));

vi.mock("../../errorLog", () => ({ captureError: captureErrorMock }));

import type { Track } from "../../../types";
import { db } from "../../../db/db";
import { __setSyncWorkerUrlForTests } from "../syncClient";
import { runSyncCycle } from "./index";
import type { SyncDirection, SyncRunOptions } from "./index";
import {
  parseCollectionsDoc,
  parseSettingsDoc,
  parseWatchDoc,
  toSyncedTrack,
} from "../syncDocs";
import type {
  HistoryCollectionsDoc,
  HistoryWatchDoc,
  SettingEntry,
  SettingsDoc,
} from "../syncDocs";
import {
  EPOCH_ISO,
  markDirty,
  readDirtyFlags,
  readSettingsMeta,
  readSettingsSnapshot,
  readSyncStatus,
  writeSettingsMeta,
  writeSettingsSnapshot,
} from "../syncState";

const WORKER = "https://fake.workers.dev";
const TOKEN = "test-access-token-value";
const EMAIL = "a@example.com";

type DocKey = "settings" | "history-watch" | "history-collections";

interface FakeDoc {
  body: string;
  etag: string;
}

function jsonResponse(status: number, body: unknown, etag?: string): Response {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
  };
  if (etag !== undefined) headers["ETag"] = etag;
  return new Response(JSON.stringify(body), { status, headers });
}

function emptyResponse(status: number, etag?: string): Response {
  const headers: Record<string, string> = {};
  if (etag !== undefined) headers["ETag"] = etag;
  return new Response(null, { status, headers });
}

/** Same normalisation the client does: drop the weak prefix and the quotes. */
function bare(raw: string): string {
  let value = raw.trim();
  if (value.toLowerCase().startsWith("w/")) value = value.slice(2).trim();
  if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
    value = value.slice(1, -1);
  }
  return value;
}

function docKeyFor(url: URL): DocKey | null {
  if (url.pathname === "/v1/settings") return "settings";
  if (url.pathname === "/v1/history") {
    const part = url.searchParams.get("part");
    if (part === "watch") return "history-watch";
    if (part === "collections") return "history-collections";
  }
  return null;
}

/** In-memory stand-in for the deployed Worker. */
class FakeWorker {
  docs = new Map<DocKey, FakeDoc>();
  seq = 0;
  getCalls = 0;
  putCalls = 0;
  urls: string[] = [];
  /** `keepalive` of every request, in call order (false when unset). */
  keepaliveFlags: boolean[] = [];
  /** Statuses the next PUTs answer with, before the real contract applies. */
  forcedPutStatuses: number[] = [];
  /** When set, EVERY request answers with this status (auth tests). */
  forcedStatus: number | null = null;
  /** When true, every request rejects like a transport error. */
  failTransport = false;

  seed(key: DocKey, body: unknown): void {
    const etag = `e${String(++this.seq)}`;
    this.docs.set(key, { body: JSON.stringify(body), etag });
  }

  /** The stored document, or `null` when it does not exist. */
  doc(key: DocKey): unknown {
    const stored = this.docs.get(key);
    if (stored === undefined) return null;
    return JSON.parse(stored.body) as unknown;
  }

  etagOf(key: DocKey): string | null {
    return this.docs.get(key)?.etag ?? null;
  }

  urlsMatching(fragment: string): string[] {
    return this.urls.filter((url) => url.includes(fragment));
  }

  handleGet(key: DocKey, headers: Headers): Response {
    const stored = this.docs.get(key);
    if (stored === undefined) return emptyResponse(404);
    const ifNoneMatch = headers.get("If-None-Match");
    if (ifNoneMatch !== null && bare(ifNoneMatch) === stored.etag) {
      return emptyResponse(304, stored.etag);
    }
    return jsonResponse(200, JSON.parse(stored.body) as unknown, stored.etag);
  }

  handlePut(key: DocKey, headers: Headers, body: string): Response {
    const forced = this.forcedPutStatuses.shift();
    if (forced !== undefined) return emptyResponse(forced);
    const stored = this.docs.get(key);
    const ifMatch = headers.get("If-Match");
    if (ifMatch !== null) {
      if (stored === undefined || bare(ifMatch) !== stored.etag) {
        return emptyResponse(412);
      }
    }
    if (headers.get("If-None-Match") === "*" && stored !== undefined) {
      return emptyResponse(412);
    }
    const etag = `e${String(++this.seq)}`;
    this.docs.set(key, { body, etag });
    return jsonResponse(200, { ok: true, etag }, etag);
  }

  fetch = (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const raw =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.href
          : input.url;
    this.urls.push(raw);
    this.keepaliveFlags.push(init?.keepalive === true);
    const method = init?.method ?? "GET";
    if (method === "PUT") this.putCalls += 1;
    else this.getCalls += 1;

    if (this.failTransport) {
      return Promise.reject(new TypeError("Failed to fetch"));
    }
    if (this.forcedStatus !== null) {
      return Promise.resolve(emptyResponse(this.forcedStatus));
    }

    const key = docKeyFor(new URL(raw));
    if (key === null) return Promise.resolve(emptyResponse(404));
    const headers = new Headers(init?.headers);
    if (method === "PUT") {
      const body = typeof init?.body === "string" ? init.body : "";
      return Promise.resolve(this.handlePut(key, headers, body));
    }
    return Promise.resolve(this.handleGet(key, headers));
  };
}

let worker: FakeWorker;

const CATEGORIES_ALL = { settings: true, history: true, collections: true };
const SETTINGS_ONLY = { settings: true, history: false, collections: false };
const HISTORY_ONLY = { settings: false, history: true, collections: false };
const COLLECTIONS_ONLY = { settings: false, history: false, collections: true };

function options(
  direction: SyncDirection = "both",
  categories: Record<
    "settings" | "history" | "collections",
    boolean
  > = CATEGORIES_ALL,
): SyncRunOptions {
  return {
    token: TOKEN,
    email: EMAIL,
    direction,
    categories: { ...categories },
  };
}

const TRACK: Track = {
  id: "t1",
  title: "Song One",
  artist: "Artist A",
  streamUrl: "/drive-stream/t1",
  size: 1234,
};

const TRACK2: Track = {
  id: "t2",
  title: "Song Two",
  artist: "Artist B",
  streamUrl: "/drive-stream/t2",
};

function requireSettingsDoc(source: FakeWorker): SettingsDoc {
  const doc = parseSettingsDoc(source.doc("settings"));
  if (doc === null) throw new Error("expected a parsable remote settings doc");
  return doc;
}

function requireWatchDoc(source: FakeWorker): HistoryWatchDoc {
  const doc = parseWatchDoc(source.doc("history-watch"));
  if (doc === null) throw new Error("expected a parsable remote watch doc");
  return doc;
}

function requireCollectionsDoc(source: FakeWorker): HistoryCollectionsDoc {
  const doc = parseCollectionsDoc(source.doc("history-collections"));
  if (doc === null) {
    throw new Error("expected a parsable remote collections doc");
  }
  return doc;
}

function requireEntry(doc: SettingsDoc, key: string): SettingEntry {
  const entry = doc.settings[key];
  if (entry === undefined)
    throw new Error(`expected a synced entry for ${key}`);
  return entry;
}

async function clearDb(): Promise<void> {
  await db.recentTracks.clear();
  await db.playCounts.clear();
  await db.folderVisits.clear();
  await db.favorites.clear();
  await db.playlists.clear();
  await db.pins.clear();
}

beforeEach(async () => {
  localStorage.clear();
  await clearDb();
  vi.clearAllMocks();
  worker = new FakeWorker();
  vi.stubGlobal("fetch", worker.fetch);
  __setSyncWorkerUrlForTests(WORKER);
});

afterEach(() => {
  __setSyncWorkerUrlForTests("");
  vi.unstubAllGlobals();
});

describe("not configured", () => {
  it("reports not-configured for the whole cycle without a single request", async () => {
    __setSyncWorkerUrlForTests("");

    const outcome = await runSyncCycle(options());

    expect(outcome).toEqual({
      status: "not-configured",
      parts: {
        settings: "skipped",
        history: "skipped",
        collections: "skipped",
      },
    });
    expect(worker.getCalls).toBe(0);
    expect(worker.putCalls).toBe(0);
    expect(worker.urls).toHaveLength(0);
  });
});

describe("settings", () => {
  it("lets the cloud win on a first sync (no local stamp ⇒ EPOCH)", async () => {
    localStorage.setItem("drplay_theme", "light");
    const remoteStamp = "2026-12-12T00:00:00.000Z";
    worker.seed("settings", {
      v: 1,
      updatedAt: remoteStamp,
      settings: { drplay_theme: { value: "dark", updatedAt: remoteStamp } },
    });

    const outcome = await runSyncCycle(options("both", SETTINGS_ONLY));

    expect(outcome).toEqual({
      status: "ok",
      parts: { settings: "pulled", history: "skipped", collections: "skipped" },
    });
    expect(localStorage.getItem("drplay_theme")).toBe("dark");
    expect(readSettingsSnapshot()["drplay_theme"]).toBe("dark");
    expect(readSettingsMeta()["drplay_theme"]).toBe(remoteStamp);
    // A value that came FROM the cloud must not be echoed straight back.
    expect(worker.putCalls).toBe(0);
    // The access token never travels in a URL.
    expect(worker.urls.every((url) => !url.includes(TOKEN))).toBe(true);
    // The engine reports the status; persisting it is the caller's job.
    expect(readSyncStatus()).toEqual({ at: null, result: null });
  });

  it("stamps a locally changed setting with now and publishes it", async () => {
    localStorage.setItem("drplay_theme", "dark");
    writeSettingsSnapshot({ drplay_theme: "light" });
    writeSettingsMeta({ drplay_theme: "2026-01-01T00:00:00.000Z" });

    const outcome = await runSyncCycle(options("both", SETTINGS_ONLY));

    expect(outcome.parts.settings).toBe("pushed");
    expect(outcome.status).toBe("ok");
    expect(worker.putCalls).toBe(1);

    const entry = requireEntry(requireSettingsDoc(worker), "drplay_theme");
    expect(entry.value).toBe("dark");
    // The old stamp would lose the merge against a concurrent edit elsewhere.
    expect(entry.updatedAt).not.toBe(EPOCH_ISO);
    expect(entry.updatedAt).not.toBe("2026-01-01T00:00:00.000Z");
    expect(Number.isFinite(Date.parse(entry.updatedAt))).toBe(true);

    // Snapshot/stamps now describe what the cloud holds, so the next cycle is a
    // no-op (this is the "no setter hook" bookkeeping).
    expect(readSettingsSnapshot()["drplay_theme"]).toBe("dark");
    expect(readSettingsMeta()["drplay_theme"]).toBe(entry.updatedAt);
    expect(readDirtyFlags().settings).toBe(false);
  });

  it("does not write when neither side changed", async () => {
    localStorage.setItem("drplay_theme", "dark");
    writeSettingsSnapshot({ drplay_theme: "dark" });
    writeSettingsMeta({ drplay_theme: "2026-01-01T00:00:00.000Z" });

    await runSyncCycle(options());
    const putsAfterFirstCycle = worker.putCalls;
    const getsAfterFirstCycle = worker.getCalls;

    const second = await runSyncCycle(options());

    expect(worker.putCalls).toBe(putsAfterFirstCycle);
    // The second cycle only revalidates: the ETag cache turns every read into a
    // 304 with no body to parse.
    expect(worker.getCalls).toBe(getsAfterFirstCycle + 3);
    expect(second.parts).toEqual({
      settings: "unchanged",
      history: "unchanged",
      collections: "unchanged",
    });
  });

  it("does not apply a remote value when the direction is push-only", async () => {
    localStorage.setItem("drplay_theme", "dark");
    writeSettingsSnapshot({ drplay_theme: "dark" });
    // A pending edit is what makes a push-only cycle write at all.
    markDirty("settings");
    worker.seed("settings", {
      v: 1,
      updatedAt: "2026-12-12T00:00:00.000Z",
      settings: {
        drplay_language: {
          value: "vi",
          updatedAt: "2026-12-12T00:00:00.000Z",
        },
      },
    });

    const outcome = await runSyncCycle(options("push", SETTINGS_ONLY));

    expect(outcome.parts.settings).toBe("pushed");
    // The cloud value was MERGED (so the write cannot destroy it) but never
    // written into this machine's settings.
    expect(localStorage.getItem("drplay_language")).toBeNull();
    expect(localStorage.getItem("drplay_theme")).toBe("dark");

    const published = requireSettingsDoc(worker);
    expect(requireEntry(published, "drplay_theme").value).toBe("dark");
    expect(requireEntry(published, "drplay_language").value).toBe("vi");
    expect(readDirtyFlags().settings).toBe(false);
  });

  it("never PUTs in pull-only mode", async () => {
    localStorage.setItem("drplay_theme", "dark");
    writeSettingsSnapshot({ drplay_theme: "dark" });
    markDirty("settings");
    worker.seed("settings", {
      v: 1,
      updatedAt: "2026-12-12T00:00:00.000Z",
      settings: {
        drplay_theme: { value: "light", updatedAt: "2026-12-12T00:00:00.000Z" },
      },
    });

    const outcome = await runSyncCycle(options("pull", SETTINGS_ONLY));

    expect(worker.putCalls).toBe(0);
    expect(localStorage.getItem("drplay_theme")).toBe("light");
    expect(outcome.parts.settings).toBe("pulled");
    // A pending push is not lost by a pull-only cycle.
    expect(readDirtyFlags().settings).toBe(true);
  });

  it("retries the CAS once after a 412", async () => {
    localStorage.setItem("drplay_theme", "dark");
    writeSettingsSnapshot({ drplay_theme: "light" });
    worker.forcedPutStatuses.push(412);

    const outcome = await runSyncCycle(options("both", SETTINGS_ONLY));

    expect(outcome.status).toBe("ok");
    expect(worker.putCalls).toBe(2);
    expect(requireEntry(requireSettingsDoc(worker), "drplay_theme").value).toBe(
      "dark",
    );
  });

  it("reports unauthorized without touching the dirty flag", async () => {
    localStorage.setItem("drplay_theme", "dark");
    writeSettingsSnapshot({ drplay_theme: "light" });
    markDirty("settings");
    worker.forcedStatus = 401;

    const outcome = await runSyncCycle(options("both", SETTINGS_ONLY));

    expect(outcome).toEqual({
      status: "unauthorized",
      parts: { settings: "failed", history: "skipped", collections: "skipped" },
    });
    expect(worker.putCalls).toBe(0);
    expect(readDirtyFlags().settings).toBe(true);
  });

  it("reports offline on a transport error and keeps the dirty flag", async () => {
    localStorage.setItem("drplay_theme", "dark");
    writeSettingsSnapshot({ drplay_theme: "light" });
    markDirty("settings");
    worker.failTransport = true;

    const outcome = await runSyncCycle(options("both", SETTINGS_ONLY));

    expect(outcome.status).toBe("offline");
    expect(outcome.parts.settings).toBe("failed");
    // The edit is still pending: the next cycle must try again.
    expect(readDirtyFlags().settings).toBe(true);
    expect(localStorage.getItem("drplay_theme")).toBe("dark");
  });

  it("leaves local settings alone when the remote document has an unknown shape", async () => {
    localStorage.setItem("drplay_theme", "light");
    writeSettingsSnapshot({ drplay_theme: "light" });
    worker.seed("settings", {
      v: 2,
      updatedAt: "2026-12-12T00:00:00.000Z",
      settings: {
        drplay_theme: { value: "dark", updatedAt: "2026-12-12T00:00:00.000Z" },
      },
    });

    const outcome = await runSyncCycle(options("both", SETTINGS_ONLY));

    expect(outcome.parts.settings).toBe("failed");
    expect(outcome.status).toBe("error");
    // Nothing was applied, nothing was published over the newer document.
    expect(localStorage.getItem("drplay_theme")).toBe("light");
    expect(readSettingsSnapshot()["drplay_theme"]).toBe("light");
    expect(worker.putCalls).toBe(0);
    expect(worker.doc("settings")).toMatchObject({ v: 2 });
  });
});

describe("category switches", () => {
  it("skips a disabled category without reading or writing it", async () => {
    const outcome = await runSyncCycle(
      options("both", { settings: true, history: false, collections: true }),
    );

    expect(outcome.parts.history).toBe("skipped");
    expect(worker.urlsMatching("/v1/history?part=watch")).toHaveLength(0);
    // The other two categories still ran.
    expect(worker.urlsMatching("/v1/settings").length).toBeGreaterThan(0);
    expect(
      worker.urlsMatching("/v1/history?part=collections").length,
    ).toBeGreaterThan(0);
  });
});

describe("watch history", () => {
  it("pushes a newer local row and adopts a newer remote one", async () => {
    await db.recentTracks.put({
      id: "t1",
      userEmail: EMAIL,
      track: TRACK,
      createdAt: 1000,
      watchUpdatedAt: 2000,
      watchPosition: 42,
    });
    await db.recentTracks.put({
      id: "t2",
      userEmail: EMAIL,
      track: TRACK2,
      createdAt: 500,
      watchUpdatedAt: 5000,
      watchPosition: 3,
    });
    worker.seed("history-watch", {
      v: 1,
      updatedAt: "2026-12-12T00:00:00.000Z",
      recentTracks: [
        {
          id: "t1",
          watchUpdatedAt: 1000,
          createdAt: 1000,
          watchPosition: 5,
          track: toSyncedTrack(TRACK),
        },
        {
          id: "t2",
          watchUpdatedAt: 9000,
          createdAt: 500,
          watchPosition: 77,
          track: toSyncedTrack(TRACK2),
        },
      ],
      playCounts: [],
      folderVisits: [],
    });

    const outcome = await runSyncCycle(options("both", HISTORY_ONLY));

    expect(outcome.parts.history).toBe("synced");
    const remote = requireWatchDoc(worker);
    const remoteT1 = remote.recentTracks.find((row) => row.id === "t1");
    const remoteT2 = remote.recentTracks.find((row) => row.id === "t2");
    // Local row was newer (2000 > 1000) ⇒ its position reached the cloud.
    expect(remoteT1?.watchPosition).toBe(42);
    // Remote row was newer (9000 > 5000) ⇒ the cloud keeps it.
    expect(remoteT2?.watchPosition).toBe(77);

    // …and the newer remote row was written into the local table.
    const localT2 = await db.recentTracks.get([EMAIL, "t2"]);
    expect(localT2?.watchPosition).toBe(77);
    expect(localT2?.watchUpdatedAt).toBe(9000);
    // The local-newer row was not rewritten locally.
    const localT1 = await db.recentTracks.get([EMAIL, "t1"]);
    expect(localT1?.watchPosition).toBe(42);
  });
});

describe("collections", () => {
  it("propagates the newer tombstone and deletes the row it defeats", async () => {
    const now = Date.now();
    await db.playlists.put({
      id: "p1",
      userEmail: EMAIL,
      name: "Mix",
      createdAt: now - 10_000,
      updatedAt: now - 1000,
      deleted: true,
      tracks: [],
    });
    await db.playlists.put({
      id: "p2",
      userEmail: EMAIL,
      name: "Gone",
      createdAt: now - 10_000,
      updatedAt: now - 4000,
      tracks: [],
    });
    worker.seed("history-collections", {
      v: 1,
      updatedAt: new Date(now - 6000).toISOString(),
      favorites: [],
      playlists: [
        {
          id: "p1",
          updatedAt: now - 5000,
          createdAt: now - 10_000,
          name: "Mix",
          tracks: [],
        },
        {
          id: "p2",
          updatedAt: now - 500,
          createdAt: now - 10_000,
          name: "Gone",
          tracks: [],
          deleted: true,
        },
      ],
    });

    const outcome = await runSyncCycle(options("both", COLLECTIONS_ONLY));

    expect(outcome.parts.collections).toBe("synced");
    const remote = requireCollectionsDoc(worker);
    const remoteP1 = remote.playlists.find((row) => row.id === "p1");
    // Local tombstone was newer ⇒ the deletion travels as `deleted: true`.
    expect(remoteP1?.deleted).toBe(true);
    // …and the local tombstone itself survives (not pushed away).
    expect((await db.playlists.get("p1"))?.deleted).toBe(true);

    // Remote tombstone was newer ⇒ this machine's live row is gone from the DB.
    expect(await db.playlists.get("p2")).toBeUndefined();
  });

  it("never prunes a tombstone when the push did not go through", async () => {
    const now = Date.now();
    const dayMs = 24 * 60 * 60 * 1000;
    // Older than TOMBSTONE_MAX_AGE_MS (30 days): prune-eligible…
    await db.playlists.put({
      id: "p1",
      userEmail: EMAIL,
      name: "Old Mix",
      createdAt: now - 40 * dayMs,
      updatedAt: now - 31 * dayMs,
      deleted: true,
      tracks: [],
    });
    // …but the cloud does not carry the deletion yet, and the PUT fails.
    worker.seed("history-collections", {
      v: 1,
      updatedAt: new Date(now - 6000).toISOString(),
      favorites: [],
      playlists: [],
    });
    worker.forcedPutStatuses.push(500);

    const outcome = await runSyncCycle(options("both", COLLECTIONS_ONLY));

    expect(outcome.parts.collections).toBe("failed");
    expect(outcome.status).toBe("error");
    // Pruning now would resurrect the playlist on the other device's next push.
    const row = await db.playlists.get("p1");
    expect(row?.deleted).toBe(true);
  });

  it("prunes the local tombstone once the cloud carries the deletion", async () => {
    const now = Date.now();
    const dayMs = 24 * 60 * 60 * 1000;
    // Old enough to expire AND already on the cloud: the one state in which the
    // local row may be dropped (see the failure case below).
    await db.playlists.put({
      id: "p1",
      userEmail: EMAIL,
      name: "Old Mix",
      createdAt: now - 40 * dayMs,
      updatedAt: now - 31 * dayMs,
      deleted: true,
      tracks: [],
    });
    worker.seed("history-collections", {
      v: 1,
      updatedAt: new Date(now - 6000).toISOString(),
      favorites: [],
      playlists: [
        {
          id: "p1",
          updatedAt: now - 31 * dayMs,
          createdAt: now - 40 * dayMs,
          name: "Old Mix",
          tracks: [],
          deleted: true,
        },
      ],
    });

    const outcome = await runSyncCycle(options("both", COLLECTIONS_ONLY));

    // The accepted write is what licenses the prune.
    expect(outcome.parts.collections).toBe("pushed");
    expect(await db.playlists.get("p1")).toBeUndefined();
    // …and the published document no longer advertises the tombstone either.
    expect(requireCollectionsDoc(worker).playlists).toEqual([]);
  });

  it("leaves local collections alone when the remote document has an unknown version", async () => {
    const now = Date.now();
    await db.playlists.put({
      id: "p1",
      userEmail: EMAIL,
      name: "Mix",
      createdAt: now - 10_000,
      updatedAt: now - 1000,
      tracks: [],
    });
    worker.seed("history-collections", {
      v: 2,
      updatedAt: new Date(now - 6000).toISOString(),
      favorites: [],
      playlists: [],
    });

    const outcome = await runSyncCycle(options("both", COLLECTIONS_ONLY));

    expect(outcome.parts.collections).toBe("failed");
    expect(outcome.status).toBe("error");
    // Neither side is rewritten: the local row survives and the newer document
    // is not published over.
    expect((await db.playlists.get("p1"))?.name).toBe("Mix");
    expect(worker.putCalls).toBe(0);
    expect(worker.doc("history-collections")).toMatchObject({ v: 2 });
  });

  it("adopts a newer remote pin and reports pulled when only pins changed", async () => {
    const now = Date.now();
    worker.seed("history-collections", {
      v: 1,
      updatedAt: new Date(now - 6000).toISOString(),
      favorites: [],
      playlists: [],
      pins: [{ id: "pin1", updatedAt: now - 1000, createdAt: now - 2000 }],
    });

    const outcome = await runSyncCycle(options("both", COLLECTIONS_ONLY));

    expect(outcome.parts.collections).toBe("pulled");
    expect(await db.pins.get([EMAIL, "pin1"])).toEqual({
      id: "pin1",
      userEmail: EMAIL,
      createdAt: now - 2000,
      updatedAt: now - 1000,
    });
  });

  it("accepts an old cloud document without pins and publishes local pins", async () => {
    const now = Date.now();
    await db.pins.put({
      id: "pin1",
      userEmail: EMAIL,
      createdAt: now - 2000,
      updatedAt: now - 1000,
    });
    worker.seed("history-collections", {
      v: 1,
      updatedAt: new Date(now - 6000).toISOString(),
      favorites: [],
      playlists: [],
    });

    const outcome = await runSyncCycle(options("both", COLLECTIONS_ONLY));

    expect(outcome.parts.collections).toBe("pushed");
    const remote = requireCollectionsDoc(worker);
    expect(remote.pins.map((row) => row.id)).toEqual(["pin1"]);
  });

  it("prunes an expired pin tombstone only after the push succeeds", async () => {
    const now = Date.now();
    const dayMs = 24 * 60 * 60 * 1000;
    await db.pins.put({
      id: "pin-old",
      userEmail: EMAIL,
      createdAt: now - 40 * dayMs,
      updatedAt: now - 31 * dayMs,
      deleted: true,
    });
    const emptyDoc = {
      v: 1,
      updatedAt: new Date(now - 6000).toISOString(),
      favorites: [],
      playlists: [],
      pins: [],
    };
    worker.seed("history-collections", emptyDoc);
    worker.forcedPutStatuses.push(500);

    const failedOutcome = await runSyncCycle(options("both", COLLECTIONS_ONLY));
    expect(failedOutcome.parts.collections).toBe("failed");
    expect((await db.pins.get([EMAIL, "pin-old"]))?.deleted).toBe(true);

    // The next push carries the tombstone and only then may local pruning run.
    worker.seed("history-collections", {
      ...emptyDoc,
      pins: [
        {
          id: "pin-old",
          updatedAt: now - 31 * dayMs,
          createdAt: now - 40 * dayMs,
          deleted: true,
        },
      ],
    });
    const successOutcome = await runSyncCycle(
      options("both", COLLECTIONS_ONLY),
    );
    expect(successOutcome.parts.collections).toBe("pushed");
    expect(await db.pins.get([EMAIL, "pin-old"])).toBeUndefined();
    expect(requireCollectionsDoc(worker).pins).toEqual([]);
  });

  it("keeps this machine's cover image when a remote row wins", async () => {
    const now = Date.now();
    const cover = "data:image/png;base64,AAAA";
    await db.playlists.put({
      id: "p1",
      userEmail: EMAIL,
      name: "Local Mix",
      createdAt: now - 10_000,
      updatedAt: now - 8000,
      coverImage: cover,
      tracks: [],
    });
    worker.seed("history-collections", {
      v: 1,
      updatedAt: new Date(now - 6000).toISOString(),
      favorites: [],
      playlists: [
        {
          id: "p1",
          updatedAt: now - 1000,
          createdAt: now - 10_000,
          name: "Remote Mix",
          tracks: [],
        },
      ],
    });

    await runSyncCycle(options("both", COLLECTIONS_ONLY));

    const row = await db.playlists.get("p1");
    // The remote row won (name), but it carries no cover…
    expect(row?.name).toBe("Remote Mix");
    // …so the local cover must survive: the document never had one.
    expect(row?.coverImage).toBe(cover);
    const remoteRow = requireCollectionsDoc(worker).playlists.find(
      (entry) => entry.id === "p1",
    );
    expect(remoteRow).not.toHaveProperty("coverImage");
  });
});

describe("robustness", () => {
  it("never rejects, and logs a classified failure", async () => {
    worker.failTransport = true;

    await expect(runSyncCycle(options())).resolves.toMatchObject({
      status: "offline",
    });
    const messages = captureErrorMock.mock.calls.map((call) => call[0].message);
    expect(
      messages.some((message) => message.includes("sync-get-failed")),
    ).toBe(true);
    // No token in any logged line.
    expect(messages.every((message) => !message.includes(TOKEN))).toBe(true);
  });
});

/**
 * The "app is closing" cycle.
 *
 * A `keepalive` request that carries more than ~64 KiB is turned into a NETWORK
 * ERROR by the Fetch standard (§ HTTP-network-or-cache fetch: "if the sum of
 * contentLength and inflightKeepaliveBytes is greater than 64 kibibytes, then
 * return a network error"), i.e. `fetch()` rejects and the document silently
 * never leaves the device. MDN documents the same 64 KiB cap on
 * `RequestInit.keepalive`
 * (https://developer.mozilla.org/en-US/docs/Web/API/RequestInit#keepalive).
 * So the engine refuses an oversized document BEFORE the request: the part
 * reports `unchanged`, the dirty flag stays, and the next ordinary cycle pushes
 * it properly.
 */
describe("keepalive (the app is closing)", () => {
  /** The one allowlisted setting big enough to blow the keepalive quota. */
  const BIG_KEY = "drplay_skip_actions_v1";

  it("13. refuses a document over the keepalive quota, keeping it dirty", async () => {
    localStorage.setItem(BIG_KEY, "x".repeat(70_000));
    writeSettingsSnapshot({ [BIG_KEY]: "small" });
    markDirty("settings");

    const outcome = await runSyncCycle({
      ...options("push", SETTINGS_ONLY),
      keepalive: true,
    });

    expect(outcome.parts.settings).toBe("unchanged");
    expect(worker.putCalls).toBe(0);
    // The edit was NOT lost: the flag survives for the next real cycle.
    expect(readDirtyFlags().settings).toBe(true);
    const messages = captureErrorMock.mock.calls.map((call) => call[0].message);
    expect(
      messages.some((message) =>
        message.includes(`keepalive-skip-large-doc: kind=settings`),
      ),
    ).toBe(true);
  });

  it("still pushes a small document, and marks the request keepalive", async () => {
    localStorage.setItem("drplay_theme", "dark");
    writeSettingsSnapshot({ drplay_theme: "light" });

    const outcome = await runSyncCycle({
      ...options("both", SETTINGS_ONLY),
      keepalive: true,
    });

    expect(outcome.parts.settings).toBe("pushed");
    expect(worker.putCalls).toBe(1);
    expect(worker.keepaliveFlags.every((flag) => flag)).toBe(true);
  });

  it("does not gate anything when keepalive is not requested", async () => {
    localStorage.setItem(BIG_KEY, "x".repeat(70_000));
    writeSettingsSnapshot({ [BIG_KEY]: "small" });
    markDirty("settings");

    const outcome = await runSyncCycle(options("push", SETTINGS_ONLY));

    expect(outcome.parts.settings).toBe("pushed");
    expect(worker.putCalls).toBe(1);
    expect(readDirtyFlags().settings).toBe(false);
  });
});

describe("outcome branches (characterization)", () => {
  it("reports conflict when a settings push loses two CAS attempts", async () => {
    localStorage.setItem("drplay_theme", "dark");
    writeSettingsSnapshot({ drplay_theme: "light" });
    worker.forcedPutStatuses.push(412, 412, 412);

    const outcome = await runSyncCycle(options("both", SETTINGS_ONLY));

    expect(outcome).toEqual({
      status: "conflict",
      parts: { settings: "failed", history: "skipped", collections: "skipped" },
    });
    const messages = captureErrorMock.mock.calls.map((call) => call[0].message);
    expect(
      messages.some((message) =>
        message.includes("sync-push-conflict: kind=settings"),
      ),
    ).toBe(true);
  });

  it("reports conflict when a history push loses two CAS attempts", async () => {
    await db.recentTracks.put({
      id: "t1",
      userEmail: EMAIL,
      track: TRACK,
      createdAt: 1000,
      watchUpdatedAt: 2000,
      watchPosition: 42,
    });
    worker.seed("history-watch", {
      v: 1,
      updatedAt: "2026-12-12T00:00:00.000Z",
      recentTracks: [],
      playCounts: [],
      folderVisits: [],
    });
    worker.forcedPutStatuses.push(412, 412, 412);

    const outcome = await runSyncCycle(options("both", HISTORY_ONLY));

    expect(outcome).toEqual({
      status: "conflict",
      parts: { settings: "skipped", history: "failed", collections: "skipped" },
    });
    const messages = captureErrorMock.mock.calls.map((call) => call[0].message);
    expect(
      messages.some((message) =>
        message.includes("sync-push-conflict: kind=history-watch"),
      ),
    ).toBe(true);
  });

  it("reports unchanged when a pushed settings document equals remote", async () => {
    localStorage.setItem("drplay_theme", "dark");
    writeSettingsSnapshot({ drplay_theme: "dark" });
    markDirty("settings");
    const remoteStamp = "2026-12-12T00:00:00.000Z";
    worker.seed("settings", {
      v: 1,
      updatedAt: remoteStamp,
      settings: { drplay_theme: { value: "dark", updatedAt: remoteStamp } },
    });

    const outcome = await runSyncCycle(options("push", SETTINGS_ONLY));

    expect(outcome).toEqual({
      status: "ok",
      parts: {
        settings: "unchanged",
        history: "skipped",
        collections: "skipped",
      },
    });
    expect(worker.putCalls).toBe(0);
    expect(readDirtyFlags().settings).toBe(true);
  });

  it("reports synced when a settings cycle both adopts and publishes", async () => {
    localStorage.setItem("drplay_theme", "dark");
    writeSettingsSnapshot({ drplay_theme: "light" });
    worker.seed("settings", {
      v: 1,
      updatedAt: "2026-12-12T00:00:00.000Z",
      settings: {
        drplay_language: {
          value: "vi",
          updatedAt: "2026-12-12T00:00:00.000Z",
        },
      },
    });

    const outcome = await runSyncCycle(options("both", SETTINGS_ONLY));

    expect(outcome).toEqual({
      status: "ok",
      parts: { settings: "synced", history: "skipped", collections: "skipped" },
    });
    expect(localStorage.getItem("drplay_language")).toBe("vi");
    expect(requireEntry(requireSettingsDoc(worker), "drplay_theme").value).toBe(
      "dark",
    );
  });

  it("maps a too-large response to the error status", async () => {
    worker.forcedStatus = 413;

    const outcome = await runSyncCycle(options("both", SETTINGS_ONLY));

    expect(outcome).toEqual({
      status: "error",
      parts: { settings: "failed", history: "skipped", collections: "skipped" },
    });
  });

  it("publishes nothing over an unreadable remote on a push", async () => {
    localStorage.setItem("drplay_theme", "dark");
    writeSettingsSnapshot({ drplay_theme: "light" });
    markDirty("settings");
    worker.seed("settings", { v: 2, updatedAt: "2026-12-12T00:00:00.000Z" });

    const outcome = await runSyncCycle(options("push", SETTINGS_ONLY));

    expect(outcome.parts.settings).toBe("unchanged");
    expect(worker.putCalls).toBe(0);
    expect(worker.doc("settings")).toMatchObject({ v: 2 });
  });
});
