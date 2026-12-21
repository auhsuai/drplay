// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PlaylistRow } from "../db/db";
import {
  store,
  EMAIL_A,
  EMAIL_B,
  setUser,
  track,
  nonNull,
} from "./playlists.testUtils";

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

beforeEach(() => {
  store.clear();
  localStorage.clear();
  vi.clearAllMocks();
});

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
