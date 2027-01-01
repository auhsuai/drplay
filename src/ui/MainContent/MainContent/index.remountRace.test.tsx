// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MainContent } from "./index";
import { db, type DriveFile } from "../../../db/db";
import { useDriveStore } from "../../../store/driveStore";
import { useAuthStore } from "../../../store/authStore";
import {
  ROOT_FOLDER_ID,
  VIRTUAL_ROOT_ID,
  VIRTUAL_ROOT_NAME,
} from "../../../utils/driveConstants";

// End-to-end reproduction of the reported defect, with the REAL
// useDriveExplorer / useDriveListing / useDriveOnDemandFetch and a REAL Dexie
// (fake-indexeddb). Only the virtualizer and the network layer are stubbed.
//
// Sequence that produced the bug (all of it is real code, nothing simulated):
//   1. the user opens My Drive -> the fetch settles -> isLoadingTracks = false
//   2. the user switches to another tab -> TabContentRouter unmounts
//      MainContent; the zustand flag keeps its false
//   3. the user comes back -> the fresh `useLiveQuery` starts from
//      `undefined` (Dexie runs its querier from setTimeout(doQuery, 0)) and
//      useDriveOnDemandFetch can only re-raise the flag after its own
//      db.files...count() round trip
//   => the first committed frame had `filteredItems = []` AND `isLoading =
//      false`, and painted "No playable files in this folder." over a folder
//      full of files.
//
// The contract locked here: in that window the view shows the skeleton, and a
// folder that REALLY is empty still shows the empty copy.

vi.mock("@tanstack/react-virtual", () => ({
  useVirtualizer: ({ count }: { count: number }) => ({
    getVirtualItems: () =>
      Array.from({ length: count }, (_, i) => ({
        index: i,
        key: i,
        size: 92,
        start: i * 92,
      })),
    getTotalSize: () => count * 92,
    measureElement: vi.fn(),
    scrollToIndex: vi.fn(),
    scrollToOffset: vi.fn(),
    containerRef: { current: document.createElement("div") },
    scrollOffset: null,
    takeSnapshot: () => [],
  }),
}));

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (k: string) => k }),
  initReactI18next: { type: "3rdParty", init: vi.fn() },
}));

vi.mock("../../../utils/streamPrefetcher", () => ({
  prefetchVisibleTracks: vi.fn(),
  clearPrefetchedStreams: vi.fn(),
}));

// The listing effect stays out of the network: every folder is already cached,
// which is exactly the reported case (the user browses a folder he has opened
// before). A never-resolving fetch keeps `isLoadingTracks` from masking the
// defect — the flag can only be re-raised by that same async run.
vi.mock("../../../utils/apiClient", () => ({
  fetchWithAuth: vi.fn(() => new Promise<Response>(() => {})),
}));

function makeRow(id: string): DriveFile {
  return {
    id,
    name: `${id}.mp3`,
    mimeType: "audio/mpeg",
    parentId: ROOT_FOLDER_ID,
    trashed: false,
    isFolder: false,
    modifiedTime: "2024-01-01T00:00:00.000Z",
    size: 1000,
    userEmail: "default",
  };
}

function makeProps(
  over: { currentFolderId?: string; currentFolderName?: string } = {},
) {
  return {
    activeTab: "My Drive" as const,
    onPlay: vi.fn(),
    isLoading: false,
    onOpenFolder: vi.fn(),
    onBack: vi.fn(),
    hasHistory: false,
    folderHistory: [] as { id: string; name: string }[],
    currentFolderName: over.currentFolderName ?? "My Drive",
    onBreadcrumbClick: vi.fn(),
    token: "tok",
    currentFolderId: over.currentFolderId ?? ROOT_FOLDER_ID,
    onRefresh: vi.fn(),
    currentTrack: null,
  };
}

function emptyCopyShown(): boolean {
  return screen.queryByText("drive.no_audio") !== null;
}

function skeletonShown(): boolean {
  return document.querySelector('[role="status"]') !== null;
}

describe("My Drive tab remount: skeleton, never the empty copy", () => {
  beforeEach(async () => {
    localStorage.clear();
    await db.files.clear();
    await db.metadataCache.clear();
    act(() => {
      useAuthStore.setState({ userProfile: null });
      useDriveStore.setState({
        rootFolders: [{ id: ROOT_FOLDER_ID, name: "My Drive" }],
        isLoadingTracks: false,
        listingError: false,
      });
    });
  });

  afterEach(async () => {
    cleanup();
    await db.files.clear();
    await db.metadataCache.clear();
    act(() => {
      useDriveStore.setState({
        rootFolders: [],
        isLoadingTracks: false,
        listingError: false,
      });
    });
  });

  it("paints the skeleton (not the empty copy) on the remount frame, then the rows", async () => {
    await db.files.bulkPut([makeRow("song-a"), makeRow("song-b")]);

    // 1. First visit: the listing settles and the user sees his files.
    const first = render(<MainContent {...makeProps()} />);
    await waitFor(() => {
      expect(screen.getByText("song-a.mp3")).toBeTruthy();
    });
    expect(emptyCopyShown()).toBe(false);
    expect(useDriveStore.getState().isLoadingTracks).toBe(false);
    first.unmount();

    // The tab switch leaves the zustand flag at the value the previous mount
    // produced (this is the stale state the defect depended on).
    expect(useDriveStore.getState().isLoadingTracks).toBe(false);

    // 3. Come back to the tab.
    render(<MainContent {...makeProps()} />);

    // The exact regression assertion: on the very first committed frame the
    // mirror has not answered yet, so the copy must not claim the folder is
    // empty (and the fast remount stays inside the skeleton delay, so no
    // flicker frame is committed either).
    expect(emptyCopyShown()).toBe(false);
    expect(screen.queryByText("song-a.mp3")).toBeNull();

    // ...and it must resolve to the rows, not stay a skeleton.
    await waitFor(() => {
      expect(screen.getByText("song-a.mp3")).toBeTruthy();
    });
    expect(screen.getByText("song-b.mp3")).toBeTruthy();
    expect(skeletonShown()).toBe(false);
  });

  it("still shows the empty copy on a remount of a folder that REALLY holds no file", async () => {
    const first = render(<MainContent {...makeProps()} />);
    await waitFor(() => {
      expect(emptyCopyShown()).toBe(true);
    });
    first.unmount();

    render(<MainContent {...makeProps()} />);

    // Not a skeleton forever: an answered-and-empty mirror settles to the copy.
    await waitFor(() => {
      expect(emptyCopyShown()).toBe(true);
    });
    expect(skeletonShown()).toBe(false);
  });

  it("shows the root-folder rows immediately for the virtual root (never a skeleton)", () => {
    act(() => {
      useDriveStore.setState({
        rootFolders: [
          { id: "root-a", name: "Music" },
          { id: "root-b", name: "Archive" },
        ],
      });
    });

    render(
      <MainContent
        {...makeProps({
          currentFolderId: VIRTUAL_ROOT_ID,
          currentFolderName: VIRTUAL_ROOT_NAME,
        })}
      />,
    );

    // The virtual root never reaches Dexie: its rows come from the store, so it
    // is complete on the first frame.
    expect(skeletonShown()).toBe(false);
    expect(screen.getByText("Music")).toBeTruthy();
    expect(screen.getByText("Archive")).toBeTruthy();
  });
});
