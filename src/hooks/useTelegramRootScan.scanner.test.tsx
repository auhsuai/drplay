// @vitest-environment jsdom
import "fake-indexeddb/auto";
import Dexie from "dexie";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook, waitFor } from "@testing-library/react";
import { db } from "../db/db";
import { useDriveStore } from "../store/driveStore";
import { useAuthStore } from "../store/authStore";

const fetched = vi.hoisted(() => ({
  fetchAudioPage: vi.fn(),
}));

vi.mock("../utils/telegram", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../utils/telegram")>();
  return {
    ...actual,
    fetchTelegramAudioPage: fetched.fetchAudioPage,
  };
});

import { useTelegramRootScan } from "./useTelegramRootScan";
import { useDriveOnDemandFetch } from "./useDriveOnDemandFetch";

const DB_NAME = "DrPlayDriveDB";
const ROOT_ID = "telegram--1001";
const PEER_ID = "-1001";
const ACCOUNT = "telegram:42";

function setTelegramRoot(): void {
  act(() => {
    useDriveStore.setState({
      rootFolders: [
        {
          id: ROOT_ID,
          name: "Channel Music",
          source: "telegram",
          telegramPeerId: PEER_ID,
        },
      ],
      // The explorer's on-demand-fetch effect clears the Drive skeleton flag
      // for a Telegram root before the scan effect runs.
      isLoadingTracks: false,
    });
    useAuthStore.setState({ activeAccountId: ACCOUNT });
  });
}

describe("useTelegramRootScan with the real scanner", () => {
  beforeEach(async () => {
    await Dexie.delete(DB_NAME);
    localStorage.clear();
    fetched.fetchAudioPage.mockReset();
    setTelegramRoot();
  });

  afterEach(async () => {
    await Dexie.delete(DB_NAME);
    localStorage.clear();
    act(() => {
      useDriveStore.setState({ rootFolders: [] });
      useAuthStore.setState({ activeAccountId: null });
    });
  });

  it("runs an incremental scan from the saved watermark only (minId = highestMessageId)", async () => {
    await db.telegramTracks.put({
      accountId: ACCOUNT,
      peerId: PEER_ID,
      messageId: 5,
      title: "Cached",
      performer: "Artist",
      durationSecs: 120,
      fileName: "cached.mp3",
      fileSize: 1000,
      modifiedTime: "2025-01-01T00:00:00.000Z",
      indexedAt: 1,
    });
    await db.telegramScans.put({
      accountId: ACCOUNT,
      peerId: PEER_ID,
      initialComplete: true,
      highestMessageId: 100,
      nextOffsetId: null,
      updatedAt: 1,
      datesBackfilled: true,
    });
    fetched.fetchAudioPage.mockResolvedValue({
      tracks: [
        {
          peerId: PEER_ID,
          messageId: 101,
          title: "New",
          performer: "Artist",
          durationSecs: 60,
          fileName: "new.mp3",
          fileSize: 2000,
        },
      ],
      nextOffsetId: null,
    });

    const view = renderHook(() => useTelegramRootScan(ROOT_ID));

    await waitFor(() => {
      expect(view.result.current.phase).toBe("done");
    });
    expect(fetched.fetchAudioPage).toHaveBeenCalledTimes(1);
    expect(fetched.fetchAudioPage).toHaveBeenCalledWith(PEER_ID, {
      offsetId: null,
      minId: 100,
    });
    const stored = await db.telegramTracks
      .where("[accountId+peerId]")
      .equals([ACCOUNT, PEER_ID])
      .toArray();
    expect(stored.map((row) => row.messageId).sort((a, b) => a - b)).toEqual([
      5, 101,
    ]);
    const scan = await db.telegramScans.get([ACCOUNT, PEER_ID]);
    expect(scan?.highestMessageId).toBe(101);
    expect(view.result.current.indexedCount).toBe(2);
    view.unmount();
  });

  it("auto-rescans legacy indexed tracks missing dates on mount and backfills them", async () => {
    await db.telegramTracks.put({
      accountId: ACCOUNT,
      peerId: PEER_ID,
      messageId: 5,
      title: "Legacy",
      performer: "Artist",
      durationSecs: 120,
      fileName: "legacy.mp3",
      fileSize: 1000,
      indexedAt: 1,
    });
    await db.telegramScans.put({
      accountId: ACCOUNT,
      peerId: PEER_ID,
      initialComplete: true,
      highestMessageId: 100,
      nextOffsetId: null,
      updatedAt: 1,
    });
    fetched.fetchAudioPage.mockResolvedValue({
      tracks: [
        {
          peerId: PEER_ID,
          messageId: 5,
          title: "Legacy",
          performer: "Artist",
          durationSecs: 120,
          fileName: "legacy.mp3",
          fileSize: 1000,
          modifiedTime: "2025-01-01T00:00:00.000Z",
        },
      ],
      nextOffsetId: null,
    });

    const view = renderHook(() => useTelegramRootScan(ROOT_ID));

    await waitFor(() => {
      expect(view.result.current.phase).toBe("done");
    });
    expect(fetched.fetchAudioPage).toHaveBeenCalledWith(PEER_ID, {
      offsetId: null,
      minId: null,
    });
    const stored = await db.telegramTracks
      .where("[accountId+peerId]")
      .equals([ACCOUNT, PEER_ID])
      .toArray();
    expect(stored[0]?.modifiedTime).toBe("2025-01-01T00:00:00.000Z");
    const scan = await db.telegramScans.get([ACCOUNT, PEER_ID]);
    expect(scan?.datesBackfilled).toBe(true);
    expect(view.result.current.mode).toBe("initial");
    view.unmount();
  });

  it("resumes an interrupted initial scan from the saved cursor", async () => {
    await db.telegramScans.put({
      accountId: ACCOUNT,
      peerId: PEER_ID,
      initialComplete: false,
      highestMessageId: 0,
      nextOffsetId: 50,
      updatedAt: 1,
      datesBackfilled: false,
    });
    fetched.fetchAudioPage.mockResolvedValue({
      tracks: [],
      nextOffsetId: null,
    });

    const view = renderHook(() => useTelegramRootScan(ROOT_ID));

    await waitFor(() => {
      expect(view.result.current.phase).toBe("done");
    });
    expect(fetched.fetchAudioPage).toHaveBeenCalledTimes(1);
    expect(fetched.fetchAudioPage).toHaveBeenCalledWith(PEER_ID, {
      offsetId: 50,
      minId: null,
    });
    const scan = await db.telegramScans.get([ACCOUNT, PEER_ID]);
    expect(scan?.initialComplete).toBe(true);
    view.unmount();
  });

  it("real on-demand fetch clears the skeleton for a Telegram-only root so the scan is not stuck paused", async () => {
    act(() => {
      useDriveStore.setState({ isLoadingTracks: true });
    });
    fetched.fetchAudioPage.mockResolvedValue({
      tracks: [],
      nextOffsetId: null,
    });

    const view = renderHook(() => {
      useDriveOnDemandFetch({ currentFolderId: ROOT_ID, token: null });
      return useTelegramRootScan(ROOT_ID);
    });
    try {
      await waitFor(() => {
        expect(useDriveStore.getState().isLoadingTracks).toBe(false);
      });
      await waitFor(() => {
        expect(view.result.current.phase).toBe("done");
      });
      expect(fetched.fetchAudioPage).toHaveBeenCalledTimes(1);
    } finally {
      view.unmount();
    }
  });

  it("aborts an in-flight scan on unmount and keeps the cursor resumable", async () => {
    await db.telegramScans.put({
      accountId: ACCOUNT,
      peerId: PEER_ID,
      initialComplete: false,
      highestMessageId: 0,
      nextOffsetId: 50,
      updatedAt: 1,
      datesBackfilled: false,
    });
    const deferred: { resolve: ((page: unknown) => void) | null } = {
      resolve: null,
    };
    fetched.fetchAudioPage.mockImplementation(
      () =>
        new Promise((resolve) => {
          deferred.resolve = resolve;
        }),
    );

    const view = renderHook(() => useTelegramRootScan(ROOT_ID));
    await waitFor(() => {
      expect(fetched.fetchAudioPage).toHaveBeenCalledTimes(1);
    });
    view.unmount();
    // Let the deferred abort fire, then settle the orphaned fetch.
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    deferred.resolve?.({ tracks: [], nextOffsetId: null });
    await act(async () => {
      await Promise.resolve();
    });
    const scan = await db.telegramScans.get([ACCOUNT, PEER_ID]);
    expect(scan?.nextOffsetId).toBe(50);
  });
});
