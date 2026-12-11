// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DriveFileItem } from "./driveTypes";
import { collectFolderTracks } from "./folderTracks";
import { loadChaptersForTrack } from "./chapters/reader";
import { db } from "../db/db";
import { USER_EMAIL_KEY } from "./storageKeys";

/**
 * The joint this suite pins: "add folder to queue" and the chapter cache.
 *
 * `collectFolderTracks` builds the queued `Track`; `loadChaptersForTrack` keys
 * its cache row on `[userEmail+trackId+fileSize+modifiedTime]`. If the walk
 * drops `modifiedTime`, every queued track lands on the "unknown" component of
 * the key, so a re-encode that keeps the byte count hits the PREVIOUS file's row
 * and serves chapter ranges pointing at different content. Neither module alone
 * can catch that: only the pair, with the real key and a real (fake) IndexedDB,
 * shows the queued version actually reaching the cache.
 *
 * Mocks are the same two edges `chapters/reader.test.ts` mocks — the listing
 * (network) and the Tauri invoke — so everything between them is real code.
 */
const { listFolderAudioFilesMock, invokeMock, audioMock } = vi.hoisted(() => ({
  listFolderAudioFilesMock: vi.fn(),
  invokeMock: vi.fn(),
  audioMock: { getProxyPort: vi.fn(), getProxyCapability: vi.fn() },
}));

vi.mock("./drivePagination", () => ({
  listFolderAudioFiles: listFolderAudioFilesMock,
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke: invokeMock }));
vi.mock("../lib/AudioController", () => ({
  AudioController: { getInstance: () => audioMock },
}));

const EMAIL = "listener@example.com";
const TRACK_ID = "queued-track-1";
/** Identical byte count on purpose: only `modifiedTime` can tell the two apart. */
const SAME_SIZE = 4096;
const OLD_VERSION = "2026-01-01T00:00:00.000Z";
const NEW_VERSION = "2026-06-06T00:00:00.000Z";
const CACHED_AT = 1_700_000_000_000;

/** One listing row, as the folder walk sees it. */
function row(modifiedTime: string): DriveFileItem {
  return {
    id: TRACK_ID,
    name: "Episode.mp3",
    mimeType: "audio/mpeg",
    size: String(SAME_SIZE),
    modifiedTime,
  };
}

/** A chapter as the Rust command serialises it, differing per file version. */
function dto(title: string) {
  return {
    title,
    start: 0,
    end: 90,
    duration: 1400,
    titles: [{ title, language: "eng" }],
  };
}

/** One queued track, produced by the real walk against a one-row listing. */
async function queuedTrack(modifiedTime: string) {
  listFolderAudioFilesMock.mockResolvedValue([row(modifiedTime)]);
  const { tracks } = await collectFolderTracks("tok", "root", "Root");
  const track = tracks[0];
  if (track === undefined) throw new Error("expected one queued track");
  return track;
}

/** Play the queued track, the way the player hands its identity to the reader. */
function play(
  track: Awaited<ReturnType<typeof queuedTrack>>,
  cachedAt: number,
) {
  return loadChaptersForTrack({
    trackId: track.id,
    fileSize: track.size,
    modifiedTime: track.modifiedTime,
    containerHint: "mp3",
    locale: "en",
    cachedAt,
  });
}

beforeEach(async () => {
  listFolderAudioFilesMock.mockReset();
  invokeMock.mockReset();
  audioMock.getProxyPort.mockReset();
  audioMock.getProxyPort.mockResolvedValue(45678);
  audioMock.getProxyCapability.mockReset();
  audioMock.getProxyCapability.mockResolvedValue("test-capability");
  localStorage.setItem(USER_EMAIL_KEY, EMAIL);
  await db.chapters.clear();
});

afterEach(async () => {
  await db.chapters.clear();
  localStorage.removeItem(USER_EMAIL_KEY);
});

describe("a queued track's chapter cache key", () => {
  it("misses after a re-encode that kept the byte count", async () => {
    // Before this fix the walk dropped `modifiedTime`, so BOTH plays below
    // produced the key [..., SAME_SIZE, ""] and the second one was a cache HIT
    // serving the old chapter list. The carried version is what makes the two
    // keys differ, so the behavioural assertion comes first: it is the symptom
    // a user saw, not just a missing field.
    invokeMock.mockResolvedValueOnce([dto("Old intro")]);
    const oldTrack = await queuedTrack(OLD_VERSION);

    const first = await play(oldTrack, CACHED_AT);
    expect(invokeMock).toHaveBeenCalledTimes(1);
    if (first.status === "chapters") {
      expect(first.chapters.map((chapter) => chapter.title)).toEqual([
        "Old intro",
      ]);
    }

    invokeMock.mockResolvedValueOnce([dto("New intro")]);
    const newTrack = await queuedTrack(NEW_VERSION);
    // Same file id, same byte count — only the version stamp moved.
    expect(newTrack.id).toBe(oldTrack.id);
    expect(newTrack.size).toBe(oldTrack.size);

    const second = await play(newTrack, CACHED_AT + 1);

    // THE assertion this fix exists for: a second read, not a stale hit.
    expect(invokeMock).toHaveBeenCalledTimes(2);
    if (second.status === "chapters") {
      expect(second.chapters.map((chapter) => chapter.title)).toEqual([
        "New intro",
      ]);
    }
    // The version the walk carried is what reached the key.
    expect(oldTrack.modifiedTime).toBe(OLD_VERSION);
    expect(newTrack.modifiedTime).toBe(NEW_VERSION);
    // One row per file version: the superseded row is replaced, never kept
    // alongside (so the stale answer cannot resurface on an even later play).
    expect(await db.chapters.count()).toBe(1);
  });

  it("still hits when the same version is played twice from the queue", async () => {
    // The fix must not turn every play into a read: the SAME version still
    // collapses onto one row.
    invokeMock.mockResolvedValue([dto("Opening")]);
    const track = await queuedTrack(OLD_VERSION);

    await play(track, CACHED_AT);
    const again = await play(track, CACHED_AT + 1);

    expect(invokeMock).toHaveBeenCalledTimes(1);
    expect(again.status).toBe("chapters");
  });
});
