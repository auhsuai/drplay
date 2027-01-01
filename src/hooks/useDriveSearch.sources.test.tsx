// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { act, renderHook } from "@testing-library/react";
import { db, type TelegramTrackRow } from "../db/db";
import { useDriveSearch } from "./useDriveSearch";
import { useDriveStore } from "../store/driveStore";
import { useAuthStore } from "../store/authStore";
import { resetSearchWorkerState } from "../search/search.worker";
import { VIRTUAL_ROOT_ID } from "../utils/driveConstants";
import { writeSearchSources } from "../utils/searchSources";
import { makeFile } from "./useDriveSearch.testUtils";

const ACCOUNT = "me@x";
const OWN_ROOT = "drive-root";
const SHARED_ROOT = "shared-root";
const TELEGRAM_ROOT = "telegram--1001";

function waitSearch(): Promise<void> {
  return act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 350));
  });
}

describe("useDriveSearch source filters at Root Folders", () => {
  beforeEach(async () => {
    localStorage.clear();
    await db.files.clear();
    await db.metadataCache.clear();
    await db.telegramTracks.clear();
    resetSearchWorkerState();
    act(() => {
      useAuthStore.setState({ activeAccountId: ACCOUNT });
      useDriveStore.setState({
        rootFolders: [
          { id: OWN_ROOT, name: "My Drive" },
          { id: SHARED_ROOT, name: "Shared", source: "shared" },
          {
            id: TELEGRAM_ROOT,
            name: "Channel",
            source: "telegram",
            telegramPeerId: "-1001",
          },
        ],
      });
    });
    await db.files.bulkPut([
      {
        ...makeFile("own-1", "Song own.mp3", { parentId: OWN_ROOT }),
        userEmail: ACCOUNT,
      },
      {
        ...makeFile("shared-1", "Song shared.mp3", { parentId: SHARED_ROOT }),
        userEmail: ACCOUNT,
        resourceKey: "rk-shared",
      },
    ]);
    const row: TelegramTrackRow = {
      accountId: ACCOUNT,
      peerId: "-1001",
      messageId: 7,
      title: "Song telegram",
      performer: "TG Artist",
      durationSecs: 180,
      fileName: "song-tg.flac",
      fileSize: 2048,
      indexedAt: 1,
    };
    await db.telegramTracks.put(row);
  });

  afterEach(async () => {
    await db.files.clear();
    await db.metadataCache.clear();
    await db.telegramTracks.clear();
    act(() => {
      useDriveStore.setState({ rootFolders: [] });
      useAuthStore.setState({ activeAccountId: null });
    });
  });

  it("defaults to Web only: Drive/Telegram/Shared local search does not run at Root Folders", async () => {
    const view = renderHook(() =>
      useDriveSearch(VIRTUAL_ROOT_ID, null, ACCOUNT),
    );
    act(() => {
      view.result.current.setSearchQuery("song");
    });
    await waitSearch();

    expect(view.result.current.globalSearchItems).toEqual([]);
    expect(view.result.current.searchStatus).toBe("idle");
    expect(view.result.current.searchLoading).toBe(false);
    view.unmount();
  });

  it("enables Drive + Shared, then Telegram, and drops each when toggled off", async () => {
    writeSearchSources({ web: true, drive: true, telegram: false });
    const view = renderHook(() =>
      useDriveSearch(VIRTUAL_ROOT_ID, null, ACCOUNT),
    );
    act(() => {
      view.result.current.setSearchQuery("song");
    });
    await waitSearch();
    expect(
      view.result.current.globalSearchItems.map((item) => item.id).sort(),
    ).toEqual(["own-1", "shared-1"]);

    act(() => {
      writeSearchSources({ web: true, drive: true, telegram: true });
    });
    await waitSearch();
    expect(
      view.result.current.globalSearchItems.map((item) => item.id).sort(),
    ).toEqual(["-1001:7", "own-1", "shared-1"]);

    act(() => {
      writeSearchSources({ web: true, drive: false, telegram: true });
    });
    await waitSearch();
    expect(
      view.result.current.globalSearchItems.map((item) => item.id),
    ).toEqual(["-1001:7"]);

    act(() => {
      writeSearchSources({ web: false, drive: false, telegram: false });
    });
    await waitSearch();
    expect(view.result.current.globalSearchItems).toEqual([]);
    expect(view.result.current.searchStatus).toBe("idle");
    view.unmount();
  });

  it("ignores the source filter inside a concrete Drive folder", async () => {
    writeSearchSources({ web: false, drive: false, telegram: false });
    const view = renderHook(() => useDriveSearch(OWN_ROOT, null, ACCOUNT));
    act(() => {
      view.result.current.setSearchQuery("song");
    });
    await waitSearch();

    expect(
      view.result.current.globalSearchItems.map((item) => item.id),
    ).toContain("own-1");
    expect(view.result.current.searchStatus).toBe("success");
    view.unmount();
  });
});
