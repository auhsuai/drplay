// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PlaylistRow } from "../db/db";
import {
  store,
  EMAIL_A,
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

beforeEach(() => {
  store.clear();
  localStorage.clear();
  vi.clearAllMocks();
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
