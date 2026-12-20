// @vitest-environment jsdom
import "fake-indexeddb/auto";
import Dexie from "dexie";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook, waitFor } from "@testing-library/react";
import { useDriveStore } from "../store/driveStore";
import { useAuthStore } from "../store/authStore";
import { listTelegramTopics, saveTelegramTopics } from "../utils/telegramIndex";
import { telegramTopicFolderId } from "../utils/telegramTrackMapping";

interface ScanCall {
  options: {
    accountId: string;
    peerId: string;
    topicId?: number | null;
    signal?: AbortSignal;
    onProgress?: (progress: Record<string, unknown>) => void;
  };
  resolve: (result: "done" | "aborted") => void;
  reject: (err: unknown) => void;
}

const scannerMock = vi.hoisted(() => ({ calls: [] as ScanCall[] }));
const forumMock = vi.hoisted(() => ({
  list: vi.fn(),
  chats: vi.fn(),
  tauri: { enabled: false },
}));

vi.mock("../utils/telegram", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../utils/telegram")>();
  return {
    ...actual,
    listTelegramForumTopics: forumMock.list,
    listTelegramChats: forumMock.chats,
    isTauriRuntime: () => forumMock.tauri.enabled,
  };
});

vi.mock("../utils/telegramScanner", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../utils/telegramScanner")>();
  return {
    ...actual,
    scanTelegramChannel: (options: ScanCall["options"]) =>
      new Promise<"done" | "aborted">((resolve, reject) => {
        scannerMock.calls.push({ options, resolve, reject });
      }),
  };
});

import { useTelegramRootScan } from "./useTelegramRootScan";
import { __resetTelegramTopicScanQueueForTests } from "../utils/telegramTopicScanQueue";

const DB_NAME = "DrPlayDriveDB";
const ROOT_ID = "telegram--1009";
const PEER_ID = "-1009";
const ACCOUNT = "telegram:42";

function setRoot(overrides: Record<string, unknown> = {}) {
  act(() => {
    useDriveStore.setState({
      rootFolders: [
        {
          id: ROOT_ID,
          name: "Forum",
          source: "telegram",
          telegramPeerId: PEER_ID,
          telegramForum: true,
          ...overrides,
        },
      ],
    });
    useAuthStore.setState({ activeAccountId: ACCOUNT });
  });
}

function topicRow(id: number, title: string) {
  return {
    id,
    title,
    iconColor: null,
    iconEmojiId: null,
    closed: false,
    hidden: false,
  };
}

async function seedTopics(ids: number[], titles?: string[]): Promise<void> {
  await saveTelegramTopics(
    ACCOUNT,
    PEER_ID,
    ids.map((id) => topicRow(id, titles?.[id] ?? `Topic ${String(id)}`)),
  );
}

async function resolveCall(
  call: ScanCall | undefined,
  topicId: number | null,
): Promise<void> {
  if (!call) throw new Error("expected scan call");
  await act(async () => {
    call.options.onProgress?.({
      peerId: PEER_ID,
      ...(topicId !== null ? { topicId } : {}),
      phase: "done",
      indexedCount: 1,
      mode: "initial",
    });
    call.resolve("done");
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe("useTelegramRootScan forum roots + topic auto-index", () => {
  beforeEach(async () => {
    await Dexie.delete(DB_NAME);
    localStorage.clear();
    scannerMock.calls.length = 0;
    forumMock.list.mockReset();
    forumMock.chats.mockReset();
    forumMock.tauri.enabled = false;
    __resetTelegramTopicScanQueueForTests();
    setRoot();
  });

  afterEach(async () => {
    __resetTelegramTopicScanQueueForTests();
    await Dexie.delete(DB_NAME);
    localStorage.clear();
    act(() => {
      useDriveStore.setState({ rootFolders: [] });
      useAuthStore.setState({ activeAccountId: null });
    });
  });

  it("refreshes topics when opening a forum root and never starts audio scans there", async () => {
    forumMock.list.mockResolvedValue([
      topicRow(7, "NHAC TET"),
      topicRow(9, "CHINA"),
    ]);

    const view = renderHook(() => useTelegramRootScan(ROOT_ID));

    await waitFor(async () => {
      expect((await listTelegramTopics(ACCOUNT, PEER_ID)).length).toBe(3);
    });
    expect(forumMock.list).toHaveBeenCalledWith(PEER_ID);
    expect(scannerMock.calls).toHaveLength(0);
    const rows = await listTelegramTopics(ACCOUNT, PEER_ID);
    expect(rows.map((row) => [row.topicId, row.title])).toEqual([
      [1, "General"],
      [7, "NHAC TET"],
      [9, "CHINA"],
    ]);
    expect(view.result.current.isTelegramRoot).toBe(true);
    expect(view.result.current.peerId).toBe(PEER_ID);
    expect(view.result.current.topicId).toBeNull();
    view.unmount();
  });

  it("detects a legacy forum root via the chat list and switches it to topic browsing without a flat scan", async () => {
    forumMock.tauri.enabled = true;
    forumMock.chats.mockResolvedValue([
      {
        peerId: PEER_ID,
        title: "Legacy Forum",
        kind: "group",
        username: null,
        forum: true,
      },
    ]);
    forumMock.list.mockResolvedValue([
      topicRow(1, "General"),
      topicRow(7, "TET"),
    ]);
    act(() => {
      useDriveStore.setState({
        rootFolders: [
          {
            id: ROOT_ID,
            name: "Legacy Forum",
            source: "telegram",
            telegramPeerId: PEER_ID,
          },
        ],
      });
    });

    const view = renderHook(() => useTelegramRootScan(ROOT_ID));

    await waitFor(() => {
      expect(useDriveStore.getState().rootFolders[0]?.telegramForum).toBe(true);
    });
    await waitFor(() => {
      expect(forumMock.list).toHaveBeenCalledWith(PEER_ID);
    });
    // The initial flat scan (if started before detection) is aborted; no topic scan runs.
    expect(
      scannerMock.calls.filter((call) => call.options.topicId !== undefined),
    ).toHaveLength(0);
    const firstCall = scannerMock.calls[0];
    if (firstCall) {
      await waitFor(() => {
        expect(firstCall.options.signal?.aborted).toBe(true);
      });
    }
    view.unmount();
  });

  it("keeps non-forum channels flat and never scans topic rows in the background", async () => {
    setRoot({ telegramForum: false });
    await seedTopics([1, 7, 9]);

    const view = renderHook(() => useTelegramRootScan(ROOT_ID));

    expect(scannerMock.calls).toHaveLength(1);
    expect(scannerMock.calls[0]?.options.accountId).toBe(ACCOUNT);
    expect(scannerMock.calls[0]?.options.peerId).toBe(PEER_ID);
    expect(scannerMock.calls[0]?.options.topicId).toBeUndefined();
    await resolveCall(scannerMock.calls[0], null);
    await waitFor(() => {
      expect(view.result.current.phase).toBe("done");
    });
    expect(scannerMock.calls).toHaveLength(1);
    expect(forumMock.list).not.toHaveBeenCalled();
    view.unmount();
  });

  it("auto-indexes the opened topic first, then continues the other topics in the background", async () => {
    await seedTopics([1, 7, 9]);
    const view = renderHook(() =>
      useTelegramRootScan(telegramTopicFolderId(PEER_ID, 7)),
    );

    expect(scannerMock.calls).toHaveLength(1);
    expect(scannerMock.calls[0]?.options).toMatchObject({
      accountId: ACCOUNT,
      peerId: PEER_ID,
      topicId: 7,
    });
    expect(view.result.current.isTelegramRoot).toBe(true);
    expect(view.result.current.topicId).toBe(7);

    await resolveCall(scannerMock.calls[0], 7);
    await waitFor(() => {
      expect(scannerMock.calls).toHaveLength(2);
    });
    expect(scannerMock.calls[1]?.options.topicId).toBe(1);

    await resolveCall(scannerMock.calls[1], 1);
    await waitFor(() => {
      expect(scannerMock.calls).toHaveLength(3);
    });
    expect(scannerMock.calls[2]?.options.topicId).toBe(9);

    await resolveCall(scannerMock.calls[2], 9);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(scannerMock.calls).toHaveLength(3);
    expect(view.result.current.phase).toBe("done");
    view.unmount();
  });

  it("opening topic B mid-scan preempts A, runs B next, and resumes A before remaining topics", async () => {
    await seedTopics([1, 2, 3]);
    const view = renderHook(
      ({ folderId }: { folderId: string }) => useTelegramRootScan(folderId),
      { initialProps: { folderId: telegramTopicFolderId(PEER_ID, 1) } },
    );
    expect(scannerMock.calls).toHaveLength(1);
    const callA = scannerMock.calls[0];
    expect(callA?.options.topicId).toBe(1);

    view.rerender({ folderId: telegramTopicFolderId(PEER_ID, 2) });

    expect(scannerMock.calls).toHaveLength(2);
    expect(scannerMock.calls[1]?.options.topicId).toBe(2);
    expect(callA?.options.signal?.aborted).toBe(true);

    await resolveCall(scannerMock.calls[1], 2);
    await waitFor(() => {
      expect(scannerMock.calls).toHaveLength(3);
    });
    expect(scannerMock.calls[2]?.options.topicId).toBe(1);

    await resolveCall(scannerMock.calls[2], 1);
    await waitFor(() => {
      expect(scannerMock.calls).toHaveLength(4);
    });
    expect(scannerMock.calls[3]?.options.topicId).toBe(3);

    await resolveCall(scannerMock.calls[3], 3);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(scannerMock.calls).toHaveLength(4);
    view.unmount();
  });

  it("re-opening a finished topic triggers a fresh scan for that topic only once", async () => {
    await seedTopics([7]);
    const first = renderHook(() =>
      useTelegramRootScan(telegramTopicFolderId(PEER_ID, 7)),
    );
    expect(scannerMock.calls).toHaveLength(1);
    await resolveCall(scannerMock.calls[0], 7);
    // General (id 1) was auto-added by the topic cache, so it runs in background.
    await waitFor(() => {
      expect(scannerMock.calls).toHaveLength(2);
    });
    expect(scannerMock.calls[1]?.options.topicId).toBe(1);
    await resolveCall(scannerMock.calls[1], 1);
    await waitFor(() => {
      expect(first.result.current.phase).toBe("done");
    });
    first.unmount();

    const second = renderHook(() =>
      useTelegramRootScan(telegramTopicFolderId(PEER_ID, 7)),
    );
    expect(scannerMock.calls).toHaveLength(3);
    expect(scannerMock.calls[2]?.options.topicId).toBe(7);
    await resolveCall(scannerMock.calls[2], 7);
    await waitFor(() => {
      expect(scannerMock.calls).toHaveLength(4);
    });
    expect(scannerMock.calls[3]?.options.topicId).toBe(1);
    await resolveCall(scannerMock.calls[3], 1);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(scannerMock.calls).toHaveLength(4);
    second.unmount();
  });

  it("retry restarts a failed topic scan", async () => {
    await seedTopics([7]);
    const view = renderHook(() =>
      useTelegramRootScan(telegramTopicFolderId(PEER_ID, 7)),
    );
    const first = scannerMock.calls[0];
    if (!first) throw new Error("expected scan call");
    await act(async () => {
      first.options.onProgress?.({
        peerId: PEER_ID,
        topicId: 7,
        phase: "error",
        indexedCount: 0,
        errorCode: "network",
        mode: "initial",
      });
      first.reject(new Error("network"));
      await Promise.resolve();
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(view.result.current.phase).toBe("error");
    });

    act(() => {
      view.result.current.retry();
    });
    await waitFor(() => {
      expect(scannerMock.calls).toHaveLength(2);
    });
    expect(scannerMock.calls[1]?.options.topicId).toBe(7);
    await resolveCall(scannerMock.calls[1], 7);
    view.unmount();
  });
});
