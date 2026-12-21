import { beforeEach, describe, expect, it, vi } from "vitest";
import { FOLDER_MIME } from "./driveTypes";
import type { DriveFileItem } from "./driveTypes";
import {
  collectFolderTracks,
  MAX_ADD_TO_QUEUE_TRACKS,
  MAX_FOLDER_DEPTH,
  MAX_WALKED_FOLDERS,
} from "./folderTracks";

const listFolderAudioFilesMock = vi.hoisted(() => vi.fn());

vi.mock("./drivePagination", () => ({
  listFolderAudioFiles: listFolderAudioFilesMock,
}));

function audio(over: Partial<DriveFileItem> = {}): DriveFileItem {
  return { id: "audio-1", name: "Song.mp3", mimeType: "audio/mpeg", ...over };
}

function folder(id: string, name: string): DriveFileItem {
  return { id, name, mimeType: FOLDER_MIME };
}

// Route each listing call to its folder's fixture; unknown ids return [].
function entriesByFolder(map: Record<string, DriveFileItem[]>): void {
  listFolderAudioFilesMock.mockImplementation(
    (_token: string, folderId: string) => Promise.resolve(map[folderId] ?? []),
  );
}

function listedFolderIds(): string[] {
  return listFolderAudioFilesMock.mock.calls.map((call) => String(call[1]));
}

beforeEach(() => {
  listFolderAudioFilesMock.mockReset();
});

describe("collectFolderTracks", () => {
  it("maps flat folder audio into tracks with stripped titles and folder parent info", async () => {
    entriesByFolder({
      root: [
        audio({ id: "a1", name: "Alpha.mp3", size: "100" }),
        audio({ id: "a2", name: "Beta.flac", size: "200" }),
        audio({ id: "a3", name: "NoSize.ogg" }),
      ],
    });

    const result = await collectFolderTracks("tok", "root", "My Folder");

    expect(result.truncated).toBe(false);
    expect(result.tracks).toEqual([
      {
        id: "a1",
        title: "Alpha",
        artist: "",
        streamUrl: "",
        source: "google",
        size: 100,
        originalName: "Alpha.mp3",
        parentId: "root",
        parentName: "My Folder",
        folderGroupId: "root",
        folderGroupName: "My Folder",
      },
      {
        id: "a2",
        title: "Beta",
        artist: "",
        streamUrl: "",
        source: "google",
        size: 200,
        originalName: "Beta.flac",
        parentId: "root",
        parentName: "My Folder",
        folderGroupId: "root",
        folderGroupName: "My Folder",
      },
      {
        id: "a3",
        title: "NoSize",
        artist: "",
        streamUrl: "",
        source: "google",
        size: undefined,
        originalName: "NoSize.ogg",
        parentId: "root",
        parentName: "My Folder",
        folderGroupId: "root",
        folderGroupName: "My Folder",
      },
    ]);
    expect(
      result.tracks.map((t) => [t.folderGroupId, t.folderGroupName]),
    ).toEqual([
      ["root", "My Folder"],
      ["root", "My Folder"],
      ["root", "My Folder"],
    ]);
    expect(listFolderAudioFilesMock).toHaveBeenCalledWith(
      "tok",
      "root",
      undefined,
    );
  });

  it("walks nested folders breadth-first and tracks each parent folder", async () => {
    entriesByFolder({
      root: [audio({ id: "a1", name: "a1.mp3" }), folder("S1", "Sub One")],
      S1: [audio({ id: "s1", name: "s1.mp3" }), folder("S2", "Sub Two")],
      S2: [audio({ id: "s2", name: "s2.mp3" })],
    });

    const { tracks, truncated } = await collectFolderTracks(
      "tok",
      "root",
      "Root",
    );

    expect(truncated).toBe(false);
    expect(tracks.map((t) => t.id)).toEqual(["a1", "s1", "s2"]);
    expect(tracks.map((t) => [t.parentId, t.parentName])).toEqual([
      ["root", "Root"],
      ["S1", "Sub One"],
      ["S2", "Sub Two"],
    ]);
    // Every nested member carries the ROOT folder as its group, no matter how
    // deep it sits — that is what "add folder to queue" needs to collapse.
    expect(tracks.map((t) => [t.folderGroupId, t.folderGroupName])).toEqual([
      ["root", "Root"],
      ["root", "Root"],
      ["root", "Root"],
    ]);
  });

  it("carries the listing row's modifiedTime onto the queued Track", async () => {
    // The chapter cache keys on `[userEmail+trackId+fileSize+modifiedTime]`.
    // The listing that "add folder to queue" walks already returns the value
    // (files.list serves every field in the mask in ONE response), so dropping
    // it here would make a queued track cache its chapters under the "unknown"
    // key and serve stale ranges after a same-byte-count re-encode.
    entriesByFolder({
      root: [
        audio({
          id: "a1",
          name: "Versioned.mp3",
          size: "100",
          modifiedTime: "2026-05-01T00:00:00.000Z",
        }),
      ],
    });

    const { tracks } = await collectFolderTracks("tok", "root", "Root");

    expect(tracks[0]?.modifiedTime).toBe("2026-05-01T00:00:00.000Z");
    // The other half of the key still travels with it, unchanged.
    expect(tracks[0]?.size).toBe(100);
  });

  it("leaves modifiedTime absent when the listing row has no value", async () => {
    // A row from an older/partial response must stay legal: the cache collapses
    // an unknown version onto one key instead of refusing to cache the file.
    entriesByFolder({ root: [audio({ id: "a1", name: "Unknown.mp3" })] });

    const { tracks } = await collectFolderTracks("tok", "root", "Root");

    expect(tracks[0]?.modifiedTime).toBeUndefined();
  });

  it("carries the listing row's resourceKey onto the queued Track when present", async () => {
    entriesByFolder({
      root: [
        audio({ id: "a1", name: "Shared.mp3", resourceKey: "rk-1" }),
        audio({ id: "a2", name: "Plain.mp3" }),
      ],
    });

    const { tracks } = await collectFolderTracks("tok", "root", "Root");

    expect(tracks[0]?.resourceKey).toBe("rk-1");
    expect(tracks[1]?.resourceKey).toBeUndefined();
  });

  it("returns empty tracks for an empty folder", async () => {
    entriesByFolder({ root: [] });

    await expect(collectFolderTracks("tok", "root", "Root")).resolves.toEqual({
      tracks: [],
      truncated: false,
    });
  });

  it("caps at MAX_ADD_TO_QUEUE_TRACKS and stops listing further folders", async () => {
    // One queued subfolder plus 1000 root audio = 1001 files total: the cap
    // must be hit while walking root, and the subfolder must never be listed.
    entriesByFolder({
      root: [
        folder("S1", "Deep Folder"),
        ...Array.from({ length: MAX_ADD_TO_QUEUE_TRACKS }, (_, i) =>
          audio({ id: `f${String(i)}`, name: `s${String(i)}.mp3` }),
        ),
      ],
      S1: [audio({ id: "deep", name: "deep.mp3" })],
    });

    const result = await collectFolderTracks("tok", "root", "Root");

    expect(result.tracks).toHaveLength(MAX_ADD_TO_QUEUE_TRACKS);
    expect(result.truncated).toBe(true);
    expect(listFolderAudioFilesMock).toHaveBeenCalledTimes(1);
    expect(listFolderAudioFilesMock).toHaveBeenCalledWith(
      "tok",
      "root",
      undefined,
    );
  });

  it("caps the folder walk at MAX_WALKED_FOLDERS on a folder-only tree", async () => {
    // Each listing returns four fresh subfolders so the folder-only tree is
    // wide enough to exceed the cap within MAX_FOLDER_DEPTH levels. Bound the
    // mock like the cycle test: a buggy walk must fail with a clear rejection
    // instead of starving the event loop.
    let listing = 0;
    listFolderAudioFilesMock.mockImplementation(() => {
      listing++;
      if (listing > MAX_WALKED_FOLDERS + 5) {
        return Promise.reject(new Error("walk never terminated"));
      }
      return Promise.resolve(
        Array.from({ length: 4 }, (_, i) =>
          folder(`dir-${String(listing)}-${String(i)}`, "Dir"),
        ),
      );
    });

    const result = await collectFolderTracks("tok", "root", "Root");

    expect(result).toEqual({ tracks: [], truncated: true });
    expect(listing).toBe(MAX_WALKED_FOLDERS);
  });

  it("rejects with AbortError before listing when the signal is already aborted", async () => {
    const controller = new AbortController();
    controller.abort();

    await expect(
      collectFolderTracks("tok", "root", "Root", controller.signal),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(listFolderAudioFilesMock).not.toHaveBeenCalled();
  });

  it("re-throws the abort raised by a listing call", async () => {
    listFolderAudioFilesMock.mockRejectedValue(
      new DOMException("aborted", "AbortError"),
    );

    await expect(
      collectFolderTracks("tok", "root", "Root"),
    ).rejects.toMatchObject({ name: "AbortError" });
  });

  it("aborts instead of listing the next folder when the signal fires mid-walk", async () => {
    // fetchAllPages can resolve with partial data after an abort, so the
    // collector must re-check the signal after every await.
    const controller = new AbortController();
    listFolderAudioFilesMock.mockImplementation(() => {
      controller.abort();
      return Promise.resolve([folder("S1", "Sub One")]);
    });

    await expect(
      collectFolderTracks("tok", "root", "Root", controller.signal),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(listFolderAudioFilesMock).toHaveBeenCalledTimes(1);
  });

  it("propagates non-abort listing errors without swallowing them", async () => {
    listFolderAudioFilesMock.mockRejectedValue(new Error("network down"));

    await expect(collectFolderTracks("tok", "root", "Root")).rejects.toThrow(
      "network down",
    );
  });

  it("skips entries whose extension is not playable", async () => {
    // `.wvx` is a WavPack look-alike that is NOT in the allowlist.
    entriesByFolder({
      root: [
        audio({ id: "w1", name: "track.wvx", mimeType: "audio/x-wavpack" }),
        audio({ id: "m1", name: "ok.mp3" }),
      ],
    });

    const { tracks } = await collectFolderTracks("tok", "root", "Root");

    expect(tracks.map((t) => t.id)).toEqual(["m1"]);
  });

  it("drops a non-numeric size string instead of NaN", async () => {
    entriesByFolder({
      root: [audio({ id: "bad", name: "bad.mp3", size: "not-a-number" })],
    });

    const { tracks } = await collectFolderTracks("tok", "root", "Root");

    expect(tracks[0]?.size).toBeUndefined();
  });

  it("terminates on a folder cycle (A -> B -> A) instead of walking forever", async () => {
    // Bound the mock so a buggy walk fails this test with a clear rejection
    // instead of starving the event loop (an unbounded loop of instantly
    // resolved listings never yields to the test timeout).
    let listing = 0;
    const map: Record<string, DriveFileItem[]> = {
      root: [folder("A", "Folder A")],
      A: [folder("B", "Folder B")],
      B: [folder("A", "Folder A")],
    };
    listFolderAudioFilesMock.mockImplementation(
      (_token: string, folderId: string) => {
        listing++;
        if (listing > 5) {
          return Promise.reject(new Error("walk never terminated"));
        }
        return Promise.resolve(map[folderId] ?? []);
      },
    );

    await expect(collectFolderTracks("tok", "root", "Root")).resolves.toEqual({
      tracks: [],
      truncated: false,
    });
    expect(listing).toBe(3);
  });

  it("stops the folder walk at MAX_FOLDER_DEPTH and never lists deeper folders", async () => {
    expect(MAX_FOLDER_DEPTH).toBe(5);
    // Root is depth 0; files in the depth-5 folder are kept, depth-6 folders
    // must never be enqueued or listed.
    const map: Record<string, DriveFileItem[]> = {
      root: [folder("d1", "D1"), audio({ id: "t0", name: "t0.mp3" })],
    };
    for (let depth = 1; depth <= MAX_FOLDER_DEPTH; depth++) {
      map[`d${String(depth)}`] = [
        folder(`d${String(depth + 1)}`, `D${String(depth + 1)}`),
        audio({ id: `t${String(depth)}`, name: `t${String(depth)}.mp3` }),
      ];
    }
    map[`d${String(MAX_FOLDER_DEPTH + 1)}`] = [
      audio({ id: "too-deep", name: "too-deep.mp3" }),
    ];
    entriesByFolder(map);

    const result = await collectFolderTracks("tok", "root", "Root");

    expect(result.truncated).toBe(false);
    expect(result.tracks.map((t) => t.id)).toEqual([
      "t0",
      "t1",
      "t2",
      "t3",
      "t4",
      "t5",
    ]);
    expect(listedFolderIds()).toEqual(["root", "d1", "d2", "d3", "d4", "d5"]);
    expect(listFolderAudioFilesMock).not.toHaveBeenCalledWith(
      "tok",
      "d6",
      undefined,
    );
    expect(result.tracks[result.tracks.length - 1]).toMatchObject({
      id: "t5",
      parentId: "d5",
      parentName: "D5",
      folderGroupId: "root",
      folderGroupName: "Root",
    });
  });

  it("preserves BFS order with mixed files and subfolders under the depth cutoff", async () => {
    entriesByFolder({
      root: [
        folder("S1", "Sub One"),
        audio({ id: "r1", name: "r1.mp3" }),
        folder("S2", "Sub Two"),
        audio({ id: "r2", name: "r2.mp3" }),
      ],
      S1: [folder("S1a", "Sub 1a"), audio({ id: "s1", name: "s1.mp3" })],
      S2: [folder("S2a", "Sub 2a"), audio({ id: "s2", name: "s2.mp3" })],
      S1a: [folder("S1a1", "Sub 1a1"), audio({ id: "s1a", name: "s1a.mp3" })],
      S2a: [folder("S2a1", "Sub 2a1"), audio({ id: "s2a", name: "s2a.mp3" })],
      S1a1: [
        folder("S1a4", "Sub 1a4"),
        audio({ id: "s1a1", name: "s1a1.mp3" }),
      ],
      S2a1: [audio({ id: "s2a1", name: "s2a1.mp3" })],
      S1a4: [folder("S1a5", "Sub 1a5"), audio({ id: "d4", name: "d4.mp3" })],
      S1a5: [folder("S1a6", "Sub 1a6"), audio({ id: "d5", name: "d5.mp3" })],
      S1a6: [audio({ id: "d6", name: "d6.mp3" })],
    });

    const { tracks, truncated } = await collectFolderTracks(
      "tok",
      "root",
      "Root",
    );

    expect(truncated).toBe(false);
    expect(tracks.map((t) => t.id)).toEqual([
      "r1",
      "r2",
      "s1",
      "s2",
      "s1a",
      "s2a",
      "s1a1",
      "s2a1",
      "d4",
      "d5",
    ]);
    expect(tracks.map((t) => [t.parentId, t.parentName])).toEqual([
      ["root", "Root"],
      ["root", "Root"],
      ["S1", "Sub One"],
      ["S2", "Sub Two"],
      ["S1a", "Sub 1a"],
      ["S2a", "Sub 2a"],
      ["S1a1", "Sub 1a1"],
      ["S2a1", "Sub 2a1"],
      ["S1a4", "Sub 1a4"],
      ["S1a5", "Sub 1a5"],
    ]);
    expect(tracks.every((t) => t.folderGroupId === "root")).toBe(true);
    expect(listedFolderIds()).toEqual([
      "root",
      "S1",
      "S2",
      "S1a",
      "S2a",
      "S1a1",
      "S2a1",
      "S1a4",
      "S1a5",
    ]);
  });

  it("walks a repeated folder id only once (no duplicate tracks)", async () => {
    entriesByFolder({
      root: [folder("dup", "Dup"), folder("dup", "Dup")],
      dup: [audio({ id: "d1", name: "dup-song.mp3" })],
    });

    const { tracks } = await collectFolderTracks("tok", "root", "Root");

    expect(tracks.map((t) => t.id)).toEqual(["d1"]);
    expect(listFolderAudioFilesMock).toHaveBeenCalledTimes(2);
  });
});
