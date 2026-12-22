import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  appendTracksToQueue,
  persistQueue,
  removeTracksByDriveIds,
  removeTracksByFolderFromQueue,
  removeTracksFromQueue,
} from "./queueOps";
import { usePlayerStore } from "./playerStore";
import type { PlayMode, Track } from "../types";
import { set as idbSet } from "../db/kv";
import { captureError } from "../utils/errorLog";
import { PLAYER_PERSISTENCE_KEYS } from "../utils/playerPersistence";

vi.mock("../db/kv", () => ({
  set: vi.fn(() => Promise.resolve()),
  del: vi.fn(() => Promise.resolve()),
}));

vi.mock("../utils/errorLog", () => ({
  captureError: vi.fn(),
}));

const baseTrack: Track = {
  id: "t1",
  title: "Title",
  artist: "Artist",
  streamUrl: "https://stream.example/t1",
};

const makeTrack = (id: string, extra: Partial<Track> = {}): Track => ({
  ...baseTrack,
  id,
  ...extra,
});

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface Seed {
  originalQueue?: Track[];
  playbackQueue?: Track[];
  currentTrack?: Track | null;
  playMode?: PlayMode;
}

function seed(partial: Seed): void {
  usePlayerStore.setState({
    originalQueue: partial.originalQueue ?? [],
    playbackQueue: partial.playbackQueue ?? [],
    currentTrack: partial.currentTrack ?? null,
    playMode: partial.playMode ?? "normal",
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  seed({});
});

describe("appendTracksToQueue", () => {
  it("queue rỗng → cả 2 queue = đúng tracks, mỗi track có queueItemId UUID, persist queueKv, return count", () => {
    const added = appendTracksToQueue([makeTrack("t1"), makeTrack("t2")]);

    expect(added).toBe(2);
    const state = usePlayerStore.getState();
    expect(state.originalQueue.map((t) => t.id)).toEqual(["t1", "t2"]);
    expect(state.playbackQueue.map((t) => t.id)).toEqual(["t1", "t2"]);
    for (const track of state.originalQueue) {
      expect(track.queueItemId).toMatch(UUID_RE);
    }
    expect(vi.mocked(idbSet)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(idbSet)).toHaveBeenCalledWith(
      PLAYER_PERSISTENCE_KEYS.queue,
      { v: 2, tracks: state.originalQueue },
    );
  });

  it("đã có queue (normal) → thứ tự cũ giữ nguyên, bài mới nối đuôi CẢ 2 queue", () => {
    seed({
      originalQueue: [makeTrack("a")],
      playbackQueue: [makeTrack("a")],
    });

    const added = appendTracksToQueue([makeTrack("b")]);

    expect(added).toBe(1);
    const state = usePlayerStore.getState();
    expect(state.originalQueue.map((t) => t.id)).toEqual(["a", "b"]);
    expect(state.playbackQueue.map((t) => t.id)).toEqual(["a", "b"]);
  });

  it("playMode shuffle → nối đuôi playbackQueue hiện tại, KHÔNG reshuffle", () => {
    const b = makeTrack("b");
    seed({
      playMode: "shuffle",
      originalQueue: [makeTrack("a"), b, makeTrack("c")],
      playbackQueue: [b, makeTrack("c"), makeTrack("a")],
      currentTrack: b,
    });

    appendTracksToQueue([makeTrack("d"), makeTrack("e")]);

    const state = usePlayerStore.getState();
    expect(state.playbackQueue.map((t) => t.id)).toEqual([
      "b",
      "c",
      "a",
      "d",
      "e",
    ]);
    expect(state.originalQueue.map((t) => t.id)).toEqual([
      "a",
      "b",
      "c",
      "d",
      "e",
    ]);
  });

  it("tracks rỗng → no-op hoàn toàn (không set store, không persist)", () => {
    const existing = makeTrack("a");
    seed({ originalQueue: [existing], playbackQueue: [existing] });

    expect(appendTracksToQueue([])).toBe(0);

    const state = usePlayerStore.getState();
    expect(state.originalQueue).toEqual([existing]);
    expect(state.playbackQueue).toEqual([existing]);
    expect(vi.mocked(idbSet)).not.toHaveBeenCalled();
  });

  it("track đã có queueItemId → giữ nguyên id đó (không tạo mới)", () => {
    appendTracksToQueue([makeTrack("t1", { queueItemId: "keep-me" })]);

    const state = usePlayerStore.getState();
    expect(state.originalQueue[0]?.queueItemId).toBe("keep-me");
    expect(state.playbackQueue[0]?.queueItemId).toBe("keep-me");
  });

  it("current solo (originalQueue rỗng) → prepend current vào originalQueue + persist, không nhân bản playbackQueue", () => {
    const cur = makeTrack("cur", { queueItemId: "q-cur" });
    seed({
      originalQueue: [],
      playbackQueue: [cur],
      currentTrack: cur,
    });

    expect(appendTracksToQueue([makeTrack("added")])).toBe(1);

    const state = usePlayerStore.getState();
    expect(state.originalQueue.map((t) => t.id)).toEqual(["cur", "added"]);
    expect(state.originalQueue[0]).toBe(cur);
    expect(state.originalQueue[0]?.queueItemId).toBe("q-cur");
    expect(state.originalQueue[1]?.queueItemId).toMatch(UUID_RE);
    expect(state.playbackQueue.map((t) => t.id)).toEqual(["cur", "added"]);
    expect(state.playbackQueue[0]).toBe(cur);
    expect(vi.mocked(idbSet)).toHaveBeenCalledWith(
      PLAYER_PERSISTENCE_KEYS.queue,
      { v: 2, tracks: state.originalQueue },
    );
  });

  it("current đã có trong originalQueue → không prepend/nhân bản, giữ thứ tự + queueItemId", () => {
    const a = makeTrack("a", { queueItemId: "q-a" });
    const cur = makeTrack("cur", { queueItemId: "q-cur" });
    const c = makeTrack("c", { queueItemId: "q-c" });
    const d = makeTrack("d", { queueItemId: "q-d" });
    seed({
      originalQueue: [a, cur, c],
      playbackQueue: [cur, a, c],
      currentTrack: cur,
    });

    expect(appendTracksToQueue([d])).toBe(1);

    const state = usePlayerStore.getState();
    expect(state.originalQueue.map((t) => t.id)).toEqual([
      "a",
      "cur",
      "c",
      "d",
    ]);
    expect(state.originalQueue.map((t) => t.queueItemId)).toEqual([
      "q-a",
      "q-cur",
      "q-c",
      "q-d",
    ]);
    expect(state.originalQueue[1]).toBe(cur);
    expect(state.playbackQueue.map((t) => t.id)).toEqual([
      "cur",
      "a",
      "c",
      "d",
    ]);
  });

  it("current thiếu ở cả 2 layer (legacy) → prepend vào cả originalQueue và playbackQueue với cùng queueItemId", () => {
    const cur = makeTrack("cur", { queueItemId: "q-cur" });
    const b = makeTrack("b", { queueItemId: "q-b" });
    const d = makeTrack("d", { queueItemId: "q-d" });
    seed({
      originalQueue: [b],
      playbackQueue: [b],
      currentTrack: cur,
    });

    expect(appendTracksToQueue([d])).toBe(1);

    const state = usePlayerStore.getState();
    expect(state.originalQueue.map((t) => t.id)).toEqual(["cur", "b", "d"]);
    expect(state.playbackQueue.map((t) => t.id)).toEqual(["cur", "b", "d"]);
    expect(state.originalQueue[0]).toBe(cur);
    expect(state.playbackQueue[0]).toBe(cur);
  });

  it("current legacy chưa có queueItemId → gán UUID và dùng cùng entry ở cả 2 layer", () => {
    const legacyCurrent = makeTrack("legacy");
    seed({
      originalQueue: [],
      playbackQueue: [],
      currentTrack: legacyCurrent,
    });

    expect(appendTracksToQueue([makeTrack("x")])).toBe(1);

    const state = usePlayerStore.getState();
    expect(state.originalQueue.map((t) => t.id)).toEqual(["legacy", "x"]);
    expect(state.playbackQueue.map((t) => t.id)).toEqual(["legacy", "x"]);
    expect(state.originalQueue[0]).toBe(state.playbackQueue[0]);
    expect(state.originalQueue[0]?.queueItemId).toMatch(UUID_RE);
    expect(state.originalQueue[0]).not.toBe(legacyCurrent);
  });
});

describe("removeTracksFromQueue", () => {
  it("xoá đúng queueItemId ở CẢ 2 queue, persist queue mới, return số xoá khỏi originalQueue", () => {
    const a = makeTrack("a", { queueItemId: "q-a" });
    const b = makeTrack("b", { queueItemId: "q-b" });
    const c = makeTrack("c", { queueItemId: "q-c" });
    seed({ originalQueue: [a, b, c], playbackQueue: [c, a, b] });

    const removed = removeTracksFromQueue(["q-b"]);

    expect(removed).toBe(1);
    const state = usePlayerStore.getState();
    expect(state.originalQueue.map((t) => t.id)).toEqual(["a", "c"]);
    expect(state.playbackQueue.map((t) => t.id)).toEqual(["c", "a"]);
    expect(vi.mocked(idbSet)).toHaveBeenCalledWith(
      PLAYER_PERSISTENCE_KEYS.queue,
      { v: 2, tracks: state.originalQueue },
    );
  });

  it("itemIds chứa queueItemId của bài đang phát → current được giữ, bài khác vẫn bị xoá", () => {
    const a = makeTrack("a", { queueItemId: "q-a" });
    const b = makeTrack("b", { queueItemId: "q-b" });
    const c = makeTrack("c", { queueItemId: "q-c" });
    seed({
      originalQueue: [a, b, c],
      playbackQueue: [a, b, c],
      currentTrack: b,
    });

    const removed = removeTracksFromQueue(["q-b", "q-c"]);

    expect(removed).toBe(1);
    const state = usePlayerStore.getState();
    expect(state.originalQueue.map((t) => t.id)).toEqual(["a", "b"]);
    expect(state.playbackQueue.map((t) => t.id)).toEqual(["a", "b"]);
  });

  it("chỉ có current khớp itemIds → không đổi gì, return 0, không persist", () => {
    const b = makeTrack("b", { queueItemId: "q-b" });
    seed({
      originalQueue: [makeTrack("a", { queueItemId: "q-a" }), b],
      playbackQueue: [b],
      currentTrack: b,
    });
    const before = usePlayerStore.getState().originalQueue;

    expect(removeTracksFromQueue(["q-b"])).toBe(0);

    expect(usePlayerStore.getState().originalQueue).toBe(before);
    expect(vi.mocked(idbSet)).not.toHaveBeenCalled();
  });

  it("itemIds không match gì → return 0, không persist, không set store", () => {
    const a = makeTrack("a", { queueItemId: "q-a" });
    seed({ originalQueue: [a], playbackQueue: [a] });
    const before = usePlayerStore.getState().originalQueue;

    expect(removeTracksFromQueue(["nope"])).toBe(0);

    expect(usePlayerStore.getState().originalQueue).toBe(before);
    expect(vi.mocked(idbSet)).not.toHaveBeenCalled();
  });

  it("itemIds rỗng → return 0, no-op", () => {
    seed({ originalQueue: [makeTrack("a", { queueItemId: "q-a" })] });

    expect(removeTracksFromQueue([])).toBe(0);

    expect(vi.mocked(idbSet)).not.toHaveBeenCalled();
  });

  it("legacy entry (không có queueItemId) → match được theo track.id", () => {
    const legacy = makeTrack("legacy-1");
    const withId = makeTrack("b", { queueItemId: "q-b" });
    seed({ originalQueue: [legacy, withId], playbackQueue: [legacy, withId] });

    const removed = removeTracksFromQueue(["legacy-1"]);

    expect(removed).toBe(1);
    const state = usePlayerStore.getState();
    expect(state.originalQueue.map((t) => t.id)).toEqual(["b"]);
    expect(state.playbackQueue.map((t) => t.id)).toEqual(["b"]);
  });
});

describe("removeTracksByDriveIds", () => {
  it("entry có queueItemId → xoá theo drive id ở CẢ 2 queue, persist queue mới, return số xoá", () => {
    const a = makeTrack("drive-a", { queueItemId: "q-a" });
    const b = makeTrack("drive-b", { queueItemId: "q-b" });
    const c = makeTrack("drive-c", { queueItemId: "q-c" });
    seed({ originalQueue: [a, b, c], playbackQueue: [c, a, b] });

    expect(removeTracksByDriveIds(["drive-b"])).toBe(1);

    const state = usePlayerStore.getState();
    expect(state.originalQueue.map((t) => t.id)).toEqual([
      "drive-a",
      "drive-c",
    ]);
    expect(state.playbackQueue.map((t) => t.id)).toEqual([
      "drive-c",
      "drive-a",
    ]);
    expect(vi.mocked(idbSet)).toHaveBeenCalledWith(
      PLAYER_PERSISTENCE_KEYS.queue,
      { v: 2, tracks: state.originalQueue },
    );
  });

  it("cùng drive id xuất hiện 2 entry (khác queueItemId) → xoá cả 2", () => {
    const dup1 = makeTrack("same-file", { queueItemId: "q-1" });
    const dup2 = makeTrack("same-file", { queueItemId: "q-2" });
    const other = makeTrack("other", { queueItemId: "q-o" });
    seed({
      originalQueue: [dup1, other, dup2],
      playbackQueue: [dup2, dup1, other],
    });

    expect(removeTracksByDriveIds(["same-file"])).toBe(2);

    const state = usePlayerStore.getState();
    expect(state.originalQueue.map((t) => t.queueItemId)).toEqual(["q-o"]);
    expect(state.playbackQueue.map((t) => t.queueItemId)).toEqual(["q-o"]);
  });

  it("drive id là folder bị xoá → xoá member theo folderGroupId và parentId", () => {
    const grouped = makeTrack("g1", {
      folderGroupId: "folder-1",
      parentId: "sub",
      queueItemId: "q-g1",
    });
    const direct = makeTrack("d1", {
      parentId: "folder-1",
      queueItemId: "q-d1",
    });
    const other = makeTrack("o1", {
      parentId: "folder-2",
      queueItemId: "q-o1",
    });
    seed({
      originalQueue: [grouped, direct, other],
      playbackQueue: [direct, grouped, other],
    });

    expect(removeTracksByDriveIds(["folder-1"])).toBe(2);

    const state = usePlayerStore.getState();
    expect(state.originalQueue.map((t) => t.id)).toEqual(["o1"]);
    expect(state.playbackQueue.map((t) => t.id)).toEqual(["o1"]);
  });

  it("delete flow: current đã bị clear (stopPlaybackIfTrack chạy trước) → entry của current cũng bị xoá", () => {
    const cur = makeTrack("cur-file", { queueItemId: "q-cur" });
    const other = makeTrack("other", { queueItemId: "q-o" });
    seed({
      originalQueue: [cur, other],
      playbackQueue: [cur, other],
      currentTrack: null,
    });

    expect(removeTracksByDriveIds(["cur-file"])).toBe(1);

    expect(usePlayerStore.getState().originalQueue.map((t) => t.id)).toEqual([
      "other",
    ]);
  });

  it("legacy entry (không có queueItemId) → match theo track.id", () => {
    const legacy = makeTrack("legacy-file");
    seed({ originalQueue: [legacy], playbackQueue: [legacy] });

    expect(removeTracksByDriveIds(["legacy-file"])).toBe(1);

    expect(usePlayerStore.getState().originalQueue).toEqual([]);
    expect(usePlayerStore.getState().playbackQueue).toEqual([]);
  });

  it("ids rỗng hoặc không match → return 0, không persist", () => {
    seed({ originalQueue: [makeTrack("a", { queueItemId: "q-a" })] });

    expect(removeTracksByDriveIds([])).toBe(0);
    expect(removeTracksByDriveIds(["nope"])).toBe(0);

    expect(vi.mocked(idbSet)).not.toHaveBeenCalled();
  });
});

describe("removeTracksByFolderFromQueue", () => {
  it("xoá hết track cùng parentId trừ bài đang phát, return số xoá", () => {
    const f1 = makeTrack("f1", { parentId: "folder-1", queueItemId: "q-f1" });
    const cur = makeTrack("cur", {
      parentId: "folder-1",
      queueItemId: "q-cur",
    });
    const f2 = makeTrack("f2", { parentId: "folder-1", queueItemId: "q-f2" });
    const other = makeTrack("o", { parentId: "folder-2", queueItemId: "q-o" });
    seed({
      originalQueue: [f1, cur, f2, other],
      playbackQueue: [f1, cur, f2, other],
      currentTrack: cur,
    });

    expect(removeTracksByFolderFromQueue("folder-1")).toBe(2);

    const state = usePlayerStore.getState();
    expect(state.originalQueue.map((t) => t.id)).toEqual(["cur", "o"]);
    expect(state.playbackQueue.map((t) => t.id)).toEqual(["cur", "o"]);
  });

  it("xoá cả group theo folderGroupId dù parentId khác nhau, giữ current track trong group", () => {
    const g1 = makeTrack("g1", {
      folderGroupId: "folder-1",
      parentId: "sub-a",
      queueItemId: "q-g1",
    });
    const cur = makeTrack("cur", {
      folderGroupId: "folder-1",
      parentId: "sub-b",
      queueItemId: "q-cur",
    });
    const g2 = makeTrack("g2", {
      folderGroupId: "folder-1",
      parentId: "sub-c",
      queueItemId: "q-g2",
    });
    const legacy = makeTrack("legacy", {
      parentId: "folder-1",
      queueItemId: "q-legacy",
    });
    const loose = makeTrack("loose", {
      parentId: "folder-2",
      queueItemId: "q-loose",
    });
    seed({
      originalQueue: [g1, cur, g2, legacy, loose],
      playbackQueue: [g1, cur, g2, legacy, loose],
      currentTrack: cur,
    });

    expect(removeTracksByFolderFromQueue("folder-1")).toBe(3);

    const state = usePlayerStore.getState();
    expect(state.originalQueue.map((t) => t.id)).toEqual(["cur", "loose"]);
    expect(state.playbackQueue.map((t) => t.id)).toEqual(["cur", "loose"]);
  });

  it("xoá member chỉ khớp folderGroupId (parentId nằm trong subfolder khác)", () => {
    const a = makeTrack("a", {
      folderGroupId: "root-1",
      parentId: "nested-1",
      queueItemId: "q-a",
    });
    const b = makeTrack("b", {
      folderGroupId: "root-1",
      parentId: "nested-2",
      queueItemId: "q-b",
    });
    seed({ originalQueue: [a, b], playbackQueue: [a, b] });

    expect(removeTracksByFolderFromQueue("root-1")).toBe(2);

    expect(usePlayerStore.getState().originalQueue).toEqual([]);
    expect(usePlayerStore.getState().playbackQueue).toEqual([]);
  });

  it("parentId rỗng → return 0, no-op", () => {
    seed({ originalQueue: [makeTrack("f1", { parentId: "folder-1" })] });

    expect(removeTracksByFolderFromQueue("")).toBe(0);

    expect(vi.mocked(idbSet)).not.toHaveBeenCalled();
  });

  it("parentId undefined (runtime guard) → return 0, no-op", () => {
    seed({ originalQueue: [makeTrack("f1", { parentId: "folder-1" })] });
    // Simulates an untyped caller — the guard must survive runtime undefined.
    const bogusParentId = undefined as unknown as string;

    expect(removeTracksByFolderFromQueue(bogusParentId)).toBe(0);

    expect(vi.mocked(idbSet)).not.toHaveBeenCalled();
  });
});

describe("persistQueue", () => {
  it("idbSet reject → captureError level warn source queueOps, KHÔNG throw", async () => {
    vi.mocked(idbSet).mockRejectedValueOnce(new Error("idb exploded"));

    expect(() => {
      persistQueue([]);
    }).not.toThrow();

    await vi.waitFor(() => {
      expect(vi.mocked(captureError)).toHaveBeenCalledWith(
        expect.objectContaining({
          level: "warn",
          source: "queueOps",
          message: expect.stringContaining(
            "queue-save-fail",
          ) as unknown as string,
        }),
      );
    });
  });

  it("persist queue rỗng [] qua đúng queueKv", () => {
    persistQueue([]);

    expect(vi.mocked(idbSet)).toHaveBeenCalledWith(
      PLAYER_PERSISTENCE_KEYS.queue,
      { v: 2, tracks: [] },
    );
  });
});

describe("queueOps mixed sources + stable identity", () => {
  it("appends Drive + shared + Telegram tracks, keeps source, and persists them", () => {
    const drive = makeTrack("same", { source: "google" });
    const shared = makeTrack("shared-1", { source: "shared" });
    const tg = makeTrack("same", {
      source: "telegram",
      title: "Telegram Song",
      streamUrl: "",
    });
    appendTracksToQueue([drive, shared, tg]);
    const state = usePlayerStore.getState();
    expect(state.originalQueue.map((t) => [t.id, t.source])).toEqual([
      ["same", "google"],
      ["shared-1", "shared"],
      ["same", "telegram"],
    ]);
    expect(vi.mocked(idbSet)).toHaveBeenCalledWith(
      PLAYER_PERSISTENCE_KEYS.queue,
      expect.objectContaining({ tracks: state.originalQueue }),
    );
  });

  it("removeTracksByDriveIds removes the Drive entry only, never the Telegram track with the same id", () => {
    const drive = makeTrack("same", {
      source: "google",
      queueItemId: "q-drive",
    });
    const tg = makeTrack("same", {
      source: "telegram",
      queueItemId: "q-tg",
      title: "TG",
    });
    seed({ originalQueue: [drive, tg], playbackQueue: [drive, tg] });

    const removed = removeTracksByDriveIds(["same"]);

    expect(removed).toBe(1);
    const state = usePlayerStore.getState();
    expect(state.originalQueue.map((t) => t.queueItemId)).toEqual(["q-tg"]);
    expect(state.playbackQueue.map((t) => t.queueItemId)).toEqual(["q-tg"]);
  });

  it("removeTracksByDriveIds skips Telegram tracks whose parentId/folderGroupId equal a Drive id", () => {
    const tg = makeTrack("-1001:7", {
      source: "telegram",
      queueItemId: "q-tg",
      parentId: "drive-folder",
      folderGroupId: "drive-folder",
    });
    seed({ originalQueue: [tg], playbackQueue: [tg] });
    expect(removeTracksByDriveIds(["drive-folder"])).toBe(0);
    expect(usePlayerStore.getState().originalQueue).toHaveLength(1);
  });
});
