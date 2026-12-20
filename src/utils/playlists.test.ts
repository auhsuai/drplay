// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { describe, it, expect, beforeEach, vi } from "vitest";
import type { PlaylistRow } from "../db/db";
import type { Track } from "../types";

class InMemoryPlaylists {
  private rows = new Map<string, PlaylistRow>();

  get(id: string): PlaylistRow | undefined {
    return this.rows.get(id);
  }

  put(row: PlaylistRow): void {
    this.rows.set(row.id, row);
  }

  bulkPut(rows: PlaylistRow[]): void {
    for (const r of rows) this.rows.set(r.id, r);
  }

  delete(id: string): void {
    this.rows.delete(id);
  }

  // Minimal Dexie transaction shim: executes the scope function directly.
  // IndexedDB-level serialization is not emulated — the real `db.transaction`
  // call is asserted separately via the spy test below.
  async transaction<T>(
    _mode: string,
    _tables: unknown,
    fn: () => Promise<T>,
  ): Promise<T> {
    return fn();
  }

  where(field: "userEmail") {
    const rows = this.rows;
    return {
      equals: (value: string) => ({
        toArray(): PlaylistRow[] {
          return [...rows.values()].filter((r) => r[field] === value);
        },
      }),
    };
  }

  clear() {
    this.rows.clear();
  }
}

const store = new InMemoryPlaylists();

const { showErrorToastMock } = vi.hoisted(() => ({
  showErrorToastMock: vi.fn(),
}));

// i18n util modules are not hooks — they call i18n.t() directly. The toast
// contract is the KEY (locale text lives in the translation JSONs, checked
// separately by the en/vi parity test), so t is stubbed to return the key.
vi.mock("../i18n", () => ({
  default: { t: (key: string) => key },
}));
vi.mock("./simpleToast", () => ({
  showErrorToast: showErrorToastMock,
}));
vi.mock("./errorLog", () => ({
  captureError: vi.fn(),
}));

vi.mock("../db/db", () => {
  const playlistsTable = {
    get: (id: string) => store.get(id),
    put: (row: PlaylistRow) => {
      store.put(row);
    },
    bulkPut: (rows: PlaylistRow[]) => {
      store.bulkPut(rows);
    },
    delete: (id: string) => {
      store.delete(id);
    },
    where: (field: "userEmail") => store.where(field),
  };
  return {
    db: {
      // Dexie's transaction() is a method on the db instance, not the table.
      transaction: (
        mode: string,
        tables: unknown,
        fn: () => Promise<unknown>,
      ) => store.transaction(mode, tables, fn),
      playlists: playlistsTable,
    },
  };
});

import {
  getPlaylists,
  createPlaylist,
  deletePlaylist,
  updatePlaylist,
  addTrackToPlaylist,
  removeTrackFromPlaylist,
  removeTracksFromPlaylist,
  getPlaylistById,
} from "./playlists";
import { db } from "../db/db";

const EMAIL_A = "a@example.com";
const EMAIL_B = "b@example.com";

function setUser(email: string | null) {
  if (email) localStorage.setItem("drplay_current_user_email", email);
  else localStorage.removeItem("drplay_current_user_email");
}

const track = (id: string): Track => ({
  id,
  title: `Track ${id}`,
  artist: "Artist",
  streamUrl: `https://stream/${id}`,
});

beforeEach(() => {
  store.clear();
  localStorage.clear();
  vi.clearAllMocks();
});

// Assert the optional value is present and return it narrowed — replaces the
// banned `!` after `expect(x).not.toBeNull()`.
function nonNull<T>(value: T | null, what: string): T {
  expect(value).not.toBeNull();
  if (value === null) throw new Error(`expected ${what}`);
  return value;
}

describe("playlists (Dexie-backed)", () => {
  it("createPlaylist persists a row scoped to the user", async () => {
    setUser(EMAIL_A);
    const created = nonNull(await createPlaylist("My Mix"), "playlist");
    expect(created.name).toBe("My Mix");
    expect(created.tracks).toEqual([]);

    const all = await getPlaylists();
    expect(all).toHaveLength(1);
    expect(all[0]?.userEmail).toBe(EMAIL_A);
  });

  it("getPlaylists returns empty for a user with no data", async () => {
    setUser(EMAIL_A);
    expect(await getPlaylists()).toEqual([]);
  });

  it("addTrackToPlaylist appends a track and dedupes", async () => {
    setUser(EMAIL_A);
    const p = nonNull(await createPlaylist("Liked"), "playlist");
    const okFirst = await addTrackToPlaylist(p.id, track("1"));
    await addTrackToPlaylist(p.id, track("1"));
    const okSecond = await addTrackToPlaylist(p.id, track("2"));
    expect(okFirst).toBe(true);
    expect(okSecond).toBe(true);

    const fetched = nonNull(await getPlaylistById(p.id), "playlist");
    expect(fetched.tracks).toHaveLength(2);
    expect(fetched.tracks.map((t) => t.id)).toEqual(["1", "2"]);
  });

  it("removeTrackFromPlaylist removes by track id", async () => {
    setUser(EMAIL_A);
    const p = nonNull(await createPlaylist("Liked"), "playlist");
    await addTrackToPlaylist(p.id, track("1"));
    await addTrackToPlaylist(p.id, track("2"));
    await removeTrackFromPlaylist(p.id, "1");

    const fetched = nonNull(await getPlaylistById(p.id), "playlist");
    expect(fetched.tracks.map((t) => t.id)).toEqual(["2"]);
  });

  it("removeTracksFromPlaylist removes multiple ids in one transaction and dispatches once", async () => {
    setUser(EMAIL_A);
    const p = nonNull(await createPlaylist("Liked"), "playlist");
    await addTrackToPlaylist(p.id, track("1"));
    await addTrackToPlaylist(p.id, track("2"));
    await addTrackToPlaylist(p.id, track("3"));
    const handler = vi.fn();
    window.addEventListener("playlists-updated", handler);
    const txnSpy = vi.spyOn(store, "transaction");

    const ok = await removeTracksFromPlaylist(p.id, ["1", "3"]);

    expect(ok).toBe(true);
    const fetched = nonNull(await getPlaylistById(p.id), "playlist");
    expect(fetched.tracks.map((t) => t.id)).toEqual(["2"]);
    expect(txnSpy).toHaveBeenCalledTimes(1);
    const firstCall = txnSpy.mock.calls[0];
    if (firstCall === undefined) throw new Error("expected txn call");
    expect(firstCall[0]).toBe("rw");
    expect(firstCall[1]).toBe(db.playlists);
    expect(handler).toHaveBeenCalledTimes(1);
    txnSpy.mockRestore();
    window.removeEventListener("playlists-updated", handler);
  });

  it("removeTracksFromPlaylist with an empty id list is a no-op (no transaction, no event)", async () => {
    setUser(EMAIL_A);
    const p = nonNull(await createPlaylist("Liked"), "playlist");
    await addTrackToPlaylist(p.id, track("1"));
    const handler = vi.fn();
    window.addEventListener("playlists-updated", handler);
    const txnSpy = vi.spyOn(store, "transaction");

    const ok = await removeTracksFromPlaylist(p.id, []);

    expect(ok).toBe(true);
    expect(txnSpy).not.toHaveBeenCalled();
    expect(handler).not.toHaveBeenCalled();
    const fetched = nonNull(await getPlaylistById(p.id), "playlist");
    expect(fetched.tracks.map((t) => t.id)).toEqual(["1"]);
    txnSpy.mockRestore();
    window.removeEventListener("playlists-updated", handler);
  });

  it("updatePlaylist merges updates", async () => {
    setUser(EMAIL_A);
    const p = nonNull(await createPlaylist("Liked"), "playlist");
    const updated = nonNull(
      await updatePlaylist(p.id, { coverImage: "data:img" }),
      "playlist",
    );
    expect(updated.coverImage).toBe("data:img");
    expect(updated.name).toBe("Liked");
  });

  it("updatePlaylist persists the pinned flag and getPlaylists surfaces it", async () => {
    setUser(EMAIL_A);
    const p = nonNull(await createPlaylist("Pin me"), "playlist");
    // Rows written before the flag existed read back as undefined (unpinned).
    expect((await getPlaylists())[0]?.pinned).toBeUndefined();

    const updated = nonNull(
      await updatePlaylist(p.id, { pinned: true }),
      "playlist",
    );
    expect(updated.pinned).toBe(true);
    expect(store.get(p.id)?.pinned).toBe(true);
    expect((await getPlaylists())[0]?.pinned).toBe(true);

    // Unpin writes the flag back down (never deletes/recreates the row).
    await updatePlaylist(p.id, { pinned: false });
    expect((await getPlaylists())[0]?.pinned).toBe(false);
    expect(await getPlaylists()).toHaveLength(1);
  });

  it("deletePlaylist removes the row", async () => {
    setUser(EMAIL_A);
    const p = nonNull(await createPlaylist("Temp"), "playlist");
    await deletePlaylist(p.id);
    expect(await getPlaylistById(p.id)).toBeNull();
    expect(await getPlaylists()).toHaveLength(0);
  });

  it("isolates playlists per userEmail", async () => {
    setUser(EMAIL_A);
    await createPlaylist("A1");
    await createPlaylist("A2");
    setUser(EMAIL_B);
    await createPlaylist("B1");

    setUser(EMAIL_A);
    const a = await getPlaylists();
    expect(a).toHaveLength(2);
    expect(a.map((p) => p.name).sort()).toEqual(["A1", "A2"]);

    setUser(EMAIL_B);
    const b = await getPlaylists();
    expect(b).toHaveLength(1);
    expect(b[0]?.name).toBe("B1");
  });

  it("dispatches a playlists-updated event on mutations", async () => {
    setUser(EMAIL_A);
    const handler = vi.fn();
    window.addEventListener("playlists-updated", handler);

    await createPlaylist("Evt");
    const lists = await getPlaylists();
    const first = lists[0];
    if (first === undefined) throw new Error("expected playlist");
    await deletePlaylist(first.id);
    expect(handler).toHaveBeenCalledTimes(2);
    window.removeEventListener("playlists-updated", handler);
  });

  it("addTrackToPlaylist concurrently preserves both tracks (lost-update guard)", async () => {
    setUser(EMAIL_A);
    const p = nonNull(await createPlaylist("Race"), "playlist");
    await Promise.all([
      addTrackToPlaylist(p.id, track("1")),
      addTrackToPlaylist(p.id, track("2")),
    ]);
    const fetched = nonNull(await getPlaylistById(p.id), "playlist");
    expect(fetched.tracks.map((t) => t.id).sort()).toEqual(["1", "2"]);
  });

  it("addTrackToPlaylist wraps the read-modify-write in a readwrite transaction", async () => {
    setUser(EMAIL_A);
    const p = nonNull(await createPlaylist("Txn"), "playlist");
    const spy = vi.spyOn(store, "transaction");
    await addTrackToPlaylist(p.id, track("1"));
    expect(spy).toHaveBeenCalledTimes(1);
    const firstCall = spy.mock.calls[0];
    if (firstCall === undefined) throw new Error("expected txn call");
    expect(firstCall[0]).toBe("rw");
    expect(firstCall[1]).toBe(db.playlists);
    spy.mockRestore();
  });

  it("createPlaylist shows the localized toast key when the write fails (no hardcoded language)", async () => {
    setUser(EMAIL_A);
    // Spy on the mocked table method (not the store) — the db mock's put
    // closure does not forward the returned promise, so a store-level
    // rejection would be swallowed.
    const putSpy = vi
      .spyOn(db.playlists, "put")
      .mockRejectedValueOnce(new Error("boom"));

    const result = await createPlaylist("My Mix");

    expect(result).toBeNull();
    expect(showErrorToastMock).toHaveBeenCalledTimes(1);
    expect(showErrorToastMock).toHaveBeenCalledWith(
      "sidebar.create_playlist_error",
    );
    putSpy.mockRestore();
  });

  it("deletePlaylist shows the localized toast key when the delete fails (no hardcoded language)", async () => {
    setUser(EMAIL_A);
    const p = nonNull(await createPlaylist("Temp"), "playlist");
    const deleteSpy = vi
      .spyOn(db.playlists, "delete")
      .mockRejectedValueOnce(new Error("boom"));

    await deletePlaylist(p.id);

    expect(showErrorToastMock).toHaveBeenCalledTimes(1);
    expect(showErrorToastMock).toHaveBeenCalledWith("playlist.delete_error");
    deleteSpy.mockRestore();
  });

  it("updatePlaylist shows the localized toast key when the write fails (no hardcoded language)", async () => {
    setUser(EMAIL_A);
    const p = nonNull(await createPlaylist("Liked"), "playlist");
    const txnSpy = vi
      .spyOn(store, "transaction")
      .mockRejectedValueOnce(new Error("boom"));

    const result = await updatePlaylist(p.id, { name: "Renamed" });

    expect(result).toBeNull();
    expect(showErrorToastMock).toHaveBeenCalledTimes(1);
    expect(showErrorToastMock).toHaveBeenCalledWith("playlist.update_error");
    txnSpy.mockRestore();
  });

  it("addTrackToPlaylist shows the localized toast key when the write fails (no hardcoded language)", async () => {
    setUser(EMAIL_A);
    const p = nonNull(await createPlaylist("Liked"), "playlist");
    const txnSpy = vi
      .spyOn(store, "transaction")
      .mockRejectedValueOnce(new Error("boom"));

    const ok = await addTrackToPlaylist(p.id, track("1"));

    expect(ok).toBe(false);
    expect(showErrorToastMock).toHaveBeenCalledTimes(1);
    expect(showErrorToastMock).toHaveBeenCalledWith("playlist.add_track_error");
    txnSpy.mockRestore();
  });

  it("removeTrackFromPlaylist shows the localized toast key when the write fails (no hardcoded language)", async () => {
    setUser(EMAIL_A);
    const p = nonNull(await createPlaylist("Liked"), "playlist");
    const txnSpy = vi
      .spyOn(store, "transaction")
      .mockRejectedValueOnce(new Error("boom"));

    await removeTrackFromPlaylist(p.id, "1");

    expect(showErrorToastMock).toHaveBeenCalledTimes(1);
    expect(showErrorToastMock).toHaveBeenCalledWith(
      "playlist.remove_track_error",
    );
    txnSpy.mockRestore();
  });

  it("removeTracksFromPlaylist shows the localized toast key when the write fails (no hardcoded language)", async () => {
    setUser(EMAIL_A);
    const p = nonNull(await createPlaylist("Liked"), "playlist");
    const txnSpy = vi
      .spyOn(store, "transaction")
      .mockRejectedValueOnce(new Error("boom"));

    const ok = await removeTracksFromPlaylist(p.id, ["1"]);

    expect(ok).toBe(false);
    expect(showErrorToastMock).toHaveBeenCalledTimes(1);
    expect(showErrorToastMock).toHaveBeenCalledWith(
      "playlist.remove_track_error",
    );
    txnSpy.mockRestore();
  });
});

// Sync gate (same contract as favorites): a delete becomes a TOMBSTONE while
// sync is ON and stays a real delete while it is OFF (default).
describe("playlists with sync enabled (tombstones + updatedAt stamps)", () => {
  function enableSync(): void {
    localStorage.setItem("drplay_sync_enabled", "true");
  }

  it("deletePlaylist leaves a tombstone that the reads hide", async () => {
    setUser(EMAIL_A);
    const p = nonNull(await createPlaylist("Temp"), "playlist");
    enableSync();

    await deletePlaylist(p.id);

    const row = store.get(p.id);
    expect(row).toBeDefined();
    expect(row?.deleted).toBe(true);
    expect(await getPlaylists()).toEqual([]);
    expect(await getPlaylistById(p.id)).toBeNull();
  });

  it("updatePlaylist refuses to resurrect a tombstone", async () => {
    setUser(EMAIL_A);
    const p = nonNull(await createPlaylist("Temp"), "playlist");
    enableSync();
    await deletePlaylist(p.id);

    const updated = await updatePlaylist(p.id, { name: "Renamed" });

    expect(updated).toBeNull();
    expect(store.get(p.id)?.deleted).toBe(true);
    expect(store.get(p.id)?.name).toBe("Temp");
  });

  it("deletePlaylist still removes the row when sync is OFF (unchanged behaviour)", async () => {
    setUser(EMAIL_A);
    const p = nonNull(await createPlaylist("Temp"), "playlist");

    await deletePlaylist(p.id);

    expect(store.get(p.id)).toBeUndefined();
  });

  it("stamps a strictly increasing updatedAt on every write", async () => {
    setUser(EMAIL_A);
    const p = nonNull(await createPlaylist("Stamps"), "playlist");
    const created = store.get(p.id)?.updatedAt;
    expect(created).toEqual(expect.any(Number));

    // Each write must move the stamp forward so the LWW merge picks the newest.
    await updatePlaylist(p.id, { name: "Renamed" });
    const afterUpdate = store.get(p.id)?.updatedAt;
    expect(afterUpdate).toEqual(expect.any(Number));
    expect(afterUpdate ?? 0).toBeGreaterThan(created ?? 0);

    await addTrackToPlaylist(p.id, track("1"));
    const afterAdd = store.get(p.id)?.updatedAt;
    expect(afterAdd ?? 0).toBeGreaterThan(afterUpdate ?? 0);

    await removeTrackFromPlaylist(p.id, "1");
    const afterRemove = store.get(p.id)?.updatedAt;
    expect(afterRemove ?? 0).toBeGreaterThan(afterAdd ?? 0);

    await removeTracksFromPlaylist(p.id, []);
    // An empty batch stays a no-op: no write, so the stamp must not move.
    expect(store.get(p.id)?.updatedAt).toBe(afterRemove);
  });
});

// Regression (B08-1): rows written before `tracks` existed lack it at runtime
// (see getPlaylistTracks in playlists.ts), so the mutation paths must
// normalize — and heal the stored row — instead of throwing a TypeError that
// the catch turns into a permanent "operation failed" toast.
describe("playlists legacy rows missing `tracks`", () => {
  const LEGACY_ID = "legacy-1";

  function seedLegacyRow(): void {
    setUser(EMAIL_A);
    // The Playlist interface claims tracks is always present; the cast is the
    // only way to seed the legacy runtime shape this regression targets.
    store.put({
      id: LEGACY_ID,
      userEmail: EMAIL_A,
      name: "Legacy",
      createdAt: 1,
    } as unknown as PlaylistRow);
  }

  it("addTrackToPlaylist adds the track, heals the stored row and shows no error toast", async () => {
    seedLegacyRow();

    await addTrackToPlaylist(LEGACY_ID, track("1"));
    await addTrackToPlaylist(LEGACY_ID, track("1"));

    expect(showErrorToastMock).not.toHaveBeenCalled();
    expect(store.get(LEGACY_ID)?.tracks.map((t) => t.id)).toEqual(["1"]);
  });

  it("removeTrackFromPlaylist heals the stored row and shows no error toast", async () => {
    seedLegacyRow();

    await removeTrackFromPlaylist(LEGACY_ID, "1");

    expect(showErrorToastMock).not.toHaveBeenCalled();
    expect(store.get(LEGACY_ID)?.tracks).toEqual([]);
  });

  it("removeTracksFromPlaylist heals the stored row and shows no error toast", async () => {
    seedLegacyRow();

    await removeTracksFromPlaylist(LEGACY_ID, ["1", "2"]);

    expect(showErrorToastMock).not.toHaveBeenCalled();
    expect(store.get(LEGACY_ID)?.tracks).toEqual([]);
  });

  it("updatePlaylist heals the stored row and returns normalized tracks (no error toast)", async () => {
    seedLegacyRow();

    const updated = await updatePlaylist(LEGACY_ID, { name: "Renamed" });

    expect(showErrorToastMock).not.toHaveBeenCalled();
    expect(updated).not.toBeNull();
    expect(updated?.name).toBe("Renamed");
    expect(updated?.tracks).toEqual([]);
    expect(store.get(LEGACY_ID)?.name).toBe("Renamed");
    expect(store.get(LEGACY_ID)?.tracks).toEqual([]);
  });
});

describe("playlists mixed sources + stable identity", () => {
  const sourceTrack = (
    id: string,
    source: Track["source"],
    title = `Track ${id}`,
  ): Track => ({
    ...track(id),
    title,
    ...(source === undefined ? {} : { source }),
  });

  it("stores Drive, shared and Telegram tracks and keeps source through reorder/persist", async () => {
    setUser(EMAIL_A);
    const p = nonNull(await createPlaylist("Mixed"), "playlist");
    const drive = sourceTrack("drive-1", "google", "Drive");
    const shared = sourceTrack("shared-1", "shared", "Shared");
    const tg = sourceTrack("-1001:7", "telegram", "Telegram");
    await addTrackToPlaylist(p.id, drive);
    await addTrackToPlaylist(p.id, shared);
    await addTrackToPlaylist(p.id, tg);

    const reordered = [tg, drive, shared];
    await updatePlaylist(p.id, { tracks: reordered });
    const fetched = nonNull(await getPlaylistById(p.id), "playlist");
    expect(fetched.tracks).toEqual(reordered);
    expect(fetched.tracks.map((t) => t.source)).toEqual([
      "telegram",
      "google",
      "shared",
    ]);
  });

  it("dedupes by source-aware identity and treats old no-source tracks as google", async () => {
    setUser(EMAIL_A);
    const p = nonNull(await createPlaylist("Dedupe"), "playlist");
    const legacy = sourceTrack("same", undefined, "Legacy");
    const google = sourceTrack("same", "google", "Google");
    const shared = sourceTrack("same", "shared", "Shared");
    const telegram = sourceTrack("same", "telegram", "Telegram");
    await addTrackToPlaylist(p.id, legacy);
    await addTrackToPlaylist(p.id, google);
    await addTrackToPlaylist(p.id, shared);
    await addTrackToPlaylist(p.id, telegram);
    await addTrackToPlaylist(p.id, sourceTrack("same", "telegram", "TG dup"));

    const fetched = nonNull(await getPlaylistById(p.id), "playlist");
    expect(fetched.tracks.map((t) => [t.id, t.source, t.title])).toEqual([
      ["same", undefined, "Legacy"],
      ["same", "telegram", "Telegram"],
    ]);
  });

  it("shared tracks use the raw Drive identity and legacy shared: removal keys still resolve", async () => {
    setUser(EMAIL_A);
    const p = nonNull(await createPlaylist("Collision"), "playlist");
    const drive = sourceTrack("same", "google", "Drive");
    const sharedSame = sourceTrack("same", "shared", "Shared same id");
    const sharedOnly = sourceTrack("shared-1", "shared", "Shared other id");
    const telegram = sourceTrack("same", "telegram", "Telegram");
    await addTrackToPlaylist(p.id, drive);
    await addTrackToPlaylist(p.id, sharedSame);
    await addTrackToPlaylist(p.id, sharedOnly);
    await addTrackToPlaylist(p.id, telegram);

    let fetched = nonNull(await getPlaylistById(p.id), "playlist");
    expect(fetched.tracks.map((t) => [t.id, t.source])).toEqual([
      ["same", "google"],
      ["shared-1", "shared"],
      ["same", "telegram"],
    ]);

    await removeTrackFromPlaylist(p.id, "same");
    fetched = nonNull(await getPlaylistById(p.id), "playlist");
    expect(fetched.tracks.map((t) => t.source)).toEqual(["shared", "telegram"]);

    await removeTracksFromPlaylist(p.id, ["telegram:same"]);
    fetched = nonNull(await getPlaylistById(p.id), "playlist");
    expect(fetched.tracks.map((t) => t.source)).toEqual(["shared"]);

    await removeTrackFromPlaylist(p.id, "shared:shared-1");
    fetched = nonNull(await getPlaylistById(p.id), "playlist");
    expect(fetched.tracks).toEqual([]);
  });

  it("still removes a Telegram track when a legacy caller passes only its raw id", async () => {
    setUser(EMAIL_A);
    const p = nonNull(await createPlaylist("TelegramRaw"), "playlist");
    await addTrackToPlaylist(p.id, sourceTrack("-1001:7", "telegram"));
    await removeTrackFromPlaylist(p.id, "-1001:7");
    const fetched = nonNull(await getPlaylistById(p.id), "playlist");
    expect(fetched.tracks).toEqual([]);
  });
});
