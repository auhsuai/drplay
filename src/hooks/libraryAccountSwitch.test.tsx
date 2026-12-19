// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { db } from "../db/db";
import { useAuthStore } from "../store/authStore";
import { useDriveStore } from "../store/driveStore";
import { usePinnedIds } from "./usePinnedIds";
import { useMyDriveScope } from "./useMyDriveScope";
import { useDriveListing } from "./useDriveListing";
import { myDriveScopeKey } from "../store/driveStore";
import { USER_EMAIL_KEY } from "../utils/storageKeys";

const GOOGLE = "google@example.com";
const TELEGRAM = "telegram:42";
const FOLDER = "folder-shared";

function setActive(accountId: string, googleEmail = GOOGLE): void {
  localStorage.setItem(USER_EMAIL_KEY, googleEmail);
  act(() => {
    useAuthStore.setState({ activeAccountId: accountId });
  });
}

beforeEach(async () => {
  localStorage.clear();
  useAuthStore.setState({ activeAccountId: null, userProfile: null });
  useDriveStore.setState({
    rootFolders: [{ id: "root", name: "My Drive" }],
  });
  await db.files.clear();
  await db.pins.clear();
});

afterEach(async () => {
  await db.files.clear();
  await db.pins.clear();
  localStorage.clear();
  act(() => {
    useAuthStore.setState({ activeAccountId: null, userProfile: null });
    useDriveStore.setState({ rootFolders: [] });
  });
});

describe("library hooks follow activeAccountId (Google <-> Telegram)", () => {
  it("useMyDriveScope key changes with active account", () => {
    const view = renderHook(() => useMyDriveScope(FOLDER));
    expect(view.result.current).toBe(myDriveScopeKey("default", FOLDER));

    localStorage.setItem(USER_EMAIL_KEY, GOOGLE);
    act(() => {
      useAuthStore.setState({ activeAccountId: GOOGLE });
    });
    expect(view.result.current).toBe(myDriveScopeKey(GOOGLE, FOLDER));

    act(() => {
      useAuthStore.setState({ activeAccountId: TELEGRAM });
    });
    expect(view.result.current).toBe(myDriveScopeKey(TELEGRAM, FOLDER));
    view.unmount();
  });

  it("usePinnedIds shows only the active account's pins and switches reactively", async () => {
    await db.pins.bulkPut([
      { id: "g-pin", userEmail: GOOGLE, createdAt: 1, updatedAt: 1 },
      { id: "tg-pin", userEmail: TELEGRAM, createdAt: 1, updatedAt: 1 },
    ]);
    setActive(GOOGLE);
    const view = renderHook(() => usePinnedIds());
    await waitFor(() => {
      expect([...view.result.current]).toEqual(["g-pin"]);
    });

    act(() => {
      useAuthStore.setState({ activeAccountId: TELEGRAM });
    });
    expect([...view.result.current]).not.toContain("g-pin");
    await waitFor(() => {
      expect([...view.result.current]).toEqual(["tg-pin"]);
    });

    act(() => {
      useAuthStore.setState({ activeAccountId: GOOGLE });
    });
    await waitFor(() => {
      expect([...view.result.current]).toEqual(["g-pin"]);
    });
    view.unmount();
  });

  it("useDriveListing reads rows for Telegram active id, never Google's", async () => {
    await db.files.bulkPut([
      {
        id: "g-file",
        name: "google.mp3",
        mimeType: "audio/mpeg",
        parentId: FOLDER,
        trashed: false,
        isFolder: false,
        modifiedTime: "2024-01-01T00:00:00.000Z",
        size: 10,
        userEmail: GOOGLE,
      },
      {
        id: "tg-file",
        name: "telegram.mp3",
        mimeType: "audio/mpeg",
        parentId: FOLDER,
        trashed: false,
        isFolder: false,
        modifiedTime: "2024-01-01T00:00:00.000Z",
        size: 10,
        userEmail: TELEGRAM,
      },
    ]);
    setActive(TELEGRAM);
    const view = renderHook(() =>
      useDriveListing({
        currentFolderId: FOLDER,
        currentFolderName: "Shared",
        sortOption: "name",
      }),
    );
    await waitFor(() => {
      expect(view.result.current.items.map((i) => i.id)).toEqual(["tg-file"]);
    });
    expect(view.result.current.items.map((i) => i.id)).not.toContain("g-file");

    act(() => {
      useAuthStore.setState({ activeAccountId: GOOGLE });
    });
    await waitFor(() => {
      expect(view.result.current.items.map((i) => i.id)).toEqual(["g-file"]);
    });
    view.unmount();
  });
});
