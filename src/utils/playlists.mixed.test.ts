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

import type { Track } from "../types";
import {
  getPlaylistById,
  createPlaylist,
  updatePlaylist,
  addTrackToPlaylist,
  removeTrackFromPlaylist,
  removeTracksFromPlaylist,
} from "./playlists";

beforeEach(() => {
  store.clear();
  localStorage.clear();
  vi.clearAllMocks();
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
