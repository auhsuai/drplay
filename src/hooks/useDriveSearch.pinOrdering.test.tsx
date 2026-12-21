// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { renderHook, act, waitFor } from "@testing-library/react";
import { db, type DriveFile } from "../db/db";
import { useDriveSearch } from "./useDriveSearch";
import { useDriveStore } from "../store/driveStore";
import { useAuthStore } from "../store/authStore";
import { USER_EMAIL_KEY } from "../utils/storageKeys";
import { resetSearchWorkerState } from "../search/search.worker";
import { ROOT_ID, FOLDER_A, makeFile, settle } from "./useDriveSearch.testUtils";
// Phase A hook-state tests (I2): mode/sort state machine + root wiring.
// Inline search path (jsdom has no Worker) with the REAL engine over
// fake-indexeddb tables; debounce + rebuild settle inside act (350ms > 150ms
// debounce + rebuild).

describe("useDriveSearch pin ordering (integration)", () => {
  const PIN_EMAIL = "pins-search@example.com";

  beforeEach(async () => {
    localStorage.clear();
    await db.files.clear();
    await db.metadataCache.clear();
    await db.pins.clear();
    resetSearchWorkerState();
    localStorage.setItem(USER_EMAIL_KEY, PIN_EMAIL);
    act(() => {
      useAuthStore.setState({
        userProfile: { name: PIN_EMAIL, email: PIN_EMAIL, picture: "" },
      });
      useDriveStore.setState({
        rootFolders: [{ id: FOLDER_A, name: "Root A" }],
      });
    });
  });

  afterEach(async () => {
    await db.files.clear();
    await db.metadataCache.clear();
    await db.pins.clear();
    localStorage.clear();
    act(() => {
      useAuthStore.setState({ userProfile: null });
      useDriveStore.setState({ rootFolders: [] });
    });
  });

  it("shows a pinned search hit first and reverts when it is unpinned", async () => {
    const ownedFile = (
      id: string,
      name: string,
      opts: { parentId?: string } = {},
    ): DriveFile => ({
      ...makeFile(id, name, opts),
      userEmail: PIN_EMAIL,
    });
    await db.files.bulkPut([
      ownedFile("song-a", "song a.mp3", { parentId: FOLDER_A }),
      ownedFile("song-b", "song b.mp3", { parentId: FOLDER_A }),
      ownedFile("song-c", "song c.mp3", { parentId: FOLDER_A }),
    ]);
    await db.pins.put({
      id: "song-c",
      userEmail: PIN_EMAIL,
      createdAt: 1,
      updatedAt: 1,
    });

    const view = renderHook(() => useDriveSearch(ROOT_ID));
    await settle(view, "song");
    act(() => {
      view.result.current.setSearchSort({ field: "name", dir: "asc" });
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 350));
    });
    await waitFor(() => {
      expect(view.result.current.globalSearchItems.map((i) => i.id)).toEqual([
        "song-c",
        "song-a",
        "song-b",
      ]);
    });

    await act(async () => {
      await db.pins.delete([PIN_EMAIL, "song-c"]);
    });
    await waitFor(() => {
      expect(view.result.current.globalSearchItems.map((i) => i.id)).toEqual([
        "song-a",
        "song-b",
        "song-c",
      ]);
    });
    view.unmount();
  });
});
