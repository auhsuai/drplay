// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { db, type DriveFile } from "../db/db";
import { useDriveListing } from "./useDriveListing";
import { useDriveStore } from "../store/driveStore";
import { useAuthStore } from "../store/authStore";
import { VIRTUAL_ROOT_ID } from "../utils/driveConstants";

// The listing memo maps BOTH "the Dexie mirror has not answered yet" and "the
// folder really holds zero rows" to `items = []`. The view cannot tell them
// apart, so a remount with a stale isLoadingTracks=false painted the
// "No playable files in this folder." copy over a populated folder.
//
// `isListingPending` is the missing second bit: true exactly while
// `useLiveQuery` has produced no value for THIS account+folder yet.

const FOLDER_ID = "folder-pending";

function makeRow(id: string): DriveFile {
  return {
    id,
    name: `${id}.mp3`,
    mimeType: "audio/mpeg",
    parentId: FOLDER_ID,
    trashed: false,
    isFolder: false,
    modifiedTime: "2024-01-01T00:00:00.000Z",
    size: 1000,
    userEmail: "default",
  };
}

function renderListing(folderId = FOLDER_ID) {
  return renderHook(
    ({ id }: { id: string }) =>
      useDriveListing({
        currentFolderId: id,
        currentFolderName: "Folder",
        sortOption: "name_natural",
      }),
    { initialProps: { id: folderId } },
  );
}

describe("useDriveListing pending vs empty", () => {
  beforeEach(async () => {
    localStorage.clear();
    await db.files.clear();
    await db.metadataCache.clear();
    act(() => {
      useDriveStore.setState({
        rootFolders: [{ id: "root", name: "My Drive" }],
      });
      useAuthStore.setState({ userProfile: null });
    });
  });

  afterEach(async () => {
    await db.files.clear();
    await db.metadataCache.clear();
    act(() => {
      useDriveStore.setState({ rootFolders: [] });
      useAuthStore.setState({ userProfile: null });
    });
  });

  it("reports pending before the mirror answers, then settles with the rows", async () => {
    await db.files.put(makeRow("f1"));

    const view = renderListing();

    // First frame: liveQuery has not run its querier yet (Dexie schedules it
    // from setTimeout(doQuery, 0)), so dbFiles is undefined. That is PENDING,
    // not "empty".
    expect(view.result.current.dbFiles).toBeUndefined();
    expect(view.result.current.isListingPending).toBe(true);
    expect(view.result.current.items).toEqual([]);

    await waitFor(() => {
      expect(view.result.current.isListingPending).toBe(false);
    });
    expect(view.result.current.items.map((i) => i.id)).toEqual(["f1"]);
    view.unmount();
  });

  it("settles as not-pending for a folder that really is empty", async () => {
    const view = renderListing();

    await waitFor(() => {
      expect(view.result.current.isListingPending).toBe(false);
    });
    expect(view.result.current.dbFiles).toEqual([]);
    expect(view.result.current.items).toEqual([]);
    view.unmount();
  });

  it("never reports pending for the virtual root (its rows come from the store)", () => {
    const view = renderListing(VIRTUAL_ROOT_ID);

    // The virtual root never reaches Dexie: one configured root is already a
    // complete answer on the very first frame, so a skeleton there would hang.
    expect(view.result.current.dbFiles).toBeUndefined();
    expect(view.result.current.isListingPending).toBe(false);
    expect(view.result.current.items.map((i) => i.id)).toEqual(["root"]);
    view.unmount();
  });
});
