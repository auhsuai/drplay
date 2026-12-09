import { create } from "zustand";
import type { VirtualItem } from "@tanstack/react-virtual";
import { ROOT_FOLDER_ID, MY_DRIVE_TAB } from "../utils/driveConstants";
import type { RootFolder } from "../utils/rootFolders";

interface FolderHistoryItem {
  id: string;
  name: string;
}

/**
 * Position of the My Drive listing, kept OUTSIDE the component tree.
 * TabContentRouter unmounts <MainContent> when the user leaves the My Drive
 * tab, which destroys the `<main>` scroll container, the page state and the
 * virtualizer instance; this record is what survives that unmount so the next
 * mount can put the user back where they were.
 *
 * Everything that decides WHICH rows are on screen is part of the record, and
 * a mismatch on any of it means "do not restore":
 *  - `scope` — account + folder (myDriveScopeKey): another folder, or another
 *    account after logout/login, is simply another listing;
 *  - `page` — the listing is paginated (ITEMS_PER_PAGE rows per page), so an
 *    offset only describes the rows of the page it was captured on;
 *  - `sortOption` / `searchQuery` — re-sorting or searching replaces those
 *    rows with different ones, which leaves the offset pointing nowhere.
 *
 * `snapshot` is TanStack Virtual's own measurements cache (takeSnapshot(),
 * virtual-core index.d.ts:188): it carries the measured row sizes so the
 * restored offset lands on the same pixel instead of an estimate-derived
 * approximation. In-memory only — a reload starts at the top.
 */
export interface DriveScrollState {
  /** Account+folder the position belongs to (myDriveScopeKey). */
  scope: string;
  /** 1-based page the offset was captured on. */
  page: number;
  /** Listing sort the rows were captured with ("name", "modifiedTime desc", …). */
  sortOption: string;
  /** Search query active at capture time ("" = plain folder listing). */
  searchQuery: string;
  /** scrollTop of the listing container at capture time. */
  offset: number;
  /** Measured virtual items (row sizes) usable as initialMeasurementsCache. */
  snapshot: VirtualItem[];
}

/**
 * Identity of one My Drive view. The account is part of it because logout →
 * login of ANOTHER account reuses the same root folder id: without it, the
 * next account would resume where the previous one was.
 */
export function myDriveScopeKey(
  accountEmail: string,
  folderId: string,
): string {
  return `${accountEmail}|${folderId}`;
}

/**
 * Position of any OTHER tab-level view (Liked Songs, one playlist, Settings),
 * captured while the view is alive so a tab switch — which unmounts it — can
 * put the user back where they were. Same idea as DriveScrollState, minus the
 * fields only the paginated Drive listing needs (page/sort/search).
 *
 * `snapshot` is TanStack Virtual's measurements cache (takeSnapshot(),
 * virtual-core index.d.ts:188), empty for a plain scroller like Settings, which
 * needs nothing but the offset.
 */
export interface ViewScrollState {
  /** Account + view identity the position belongs to (viewScrollScope). */
  scope: string;
  /** scrollTop of the view's scroll container at capture time. */
  offset: number;
  /** Measured virtual items (row sizes) usable as initialMeasurementsCache. */
  snapshot: VirtualItem[];
}

/**
 * Stable ids of the non-Drive tab views. One constant per view so a typo can
 * never silently create a second scope that never restores.
 */
export const VIEW_SCROLL_IDS = {
  likedSongs: "liked-songs",
  settings: "settings",
  // A playlist is one view per id: the prefix keeps `playlist_<id>` from ever
  // colliding with a static view id above.
  playlistPrefix: "playlist:",
} as const;

/**
 * Identity of one scrollable tab view: account + view id.
 *
 * The account is part of the key for the same reason as myDriveScopeKey —
 * logout → login of ANOTHER account must not resume the previous account's
 * position (the view id is identical across accounts, unlike a Drive folder
 * id). The view id itself carries the playlist id, so playlist A and playlist
 * B get separate records and can never inherit each other's offset.
 */
export function viewScrollScope(viewId: string, accountEmail: string): string {
  return `${accountEmail}|${viewId}`;
}

interface DriveState {
  /** The folder the app was told to treat as its root (null = plain My Drive). */
  appRootFolder: string | null;
  /**
   * Ordered root folders configured for this user. Index 0 is the primary
   * root; empty means not configured yet (legacy single-root installs).
   */
  rootFolders: RootFolder[];
  /**
   * True once useDriveInit's run for the CURRENT login session has settled.
   * False while that run is still verifying (appRootFolder=null is then just
   * the initial placeholder — not proof that no root is configured).
   */
  isHydrated: boolean;
  /** Set when the remote config could not be read and no local roots exist.
   *  The setup gate must show a recoverable "couldn't load" state, not the
   *  first-run picker. Cleared by a successful reload or by a user commit. */
  configError: "unavailable" | null;
  /** Truthfulness of the last cloud write of the root config: "unsaved" means
   *  the local roots are applied but Drive did not confirm the write, so the
   *  other build's origin may still read the previous config. null = no commit
   *  attempted yet in this session. */
  configSync: "saved" | "unsaved" | null;
  /** The folder currently open in the explorer. */
  currentFolderId: string;
  /** Display name of the currently open folder (breadcrumb + list header). */
  currentFolderName: string;
  /** Breadcrumb trail: every folder visited from the root, in order. */
  folderHistory: FolderHistoryItem[];
  /** Active sort for the folder listing ("name", "modifiedTime desc", ...). */
  sortOption: string;
  /** True while the first page of a folder is still being fetched. */
  isLoadingTracks: boolean;
  /** True when the last folder listing failed (network / Drive API error).
   * The list must then show a retry state, never the "folder empty" copy. */
  listingError: boolean;
  /**
   * Position of the My Drive listing, captured while the list is alive so a
   * tab switch (which unmounts the whole view) can put the user back on the
   * same rows. ONE record carries everything the restore decision needs
   * (scope, page, sort, search, offset, measurements) so the fields can never
   * drift apart.
   */
  myDriveScroll: DriveScrollState | null;
  /**
   * Positions of the other scrollable tab views, keyed by scope
   * (viewScrollScope: account + view id). Each view owns its entry, so playlist
   * A and playlist B keep independent positions and a second account never
   * sees the first one's. In-memory only — a reload starts at the top.
   */
  viewScroll: Record<string, ViewScrollState>;

  /**
   * Pin the app root folder (user picks a folder to limit the library to).
   * @param folderId Drive folder id, or null to reset to plain My Drive.
   */
  setAppRootFolder: (folderId: string | null) => void;
  /** Replace the ordered root folder list (index 0 = primary). */
  setRootFolders: (roots: RootFolder[]) => void;
  /** Mark the current session's drive init as settled (or restarted). */
  setIsHydrated: (isHydrated: boolean) => void;
  /** Set/clear the recoverable remote-config failure flag. */
  setConfigError: (error: "unavailable" | null) => void;
  /** Record whether the last root-config cloud write was confirmed. */
  setConfigSync: (sync: "saved" | "unsaved" | null) => void;
  /** Open a different folder in the explorer. */
  setCurrentFolderId: (folderId: string) => void;
  /** Update the display name of the currently open folder. */
  setCurrentFolderName: (folderName: string) => void;
  /**
   * Replace the breadcrumb trail. Accepts a plain array or an updater that
   * receives the previous trail — used when navigating back a level.
   */
  setFolderHistory: (
    history:
      | FolderHistoryItem[]
      | ((prev: FolderHistoryItem[]) => FolderHistoryItem[]),
  ) => void;
  /** Change the sort option applied to the folder listing. */
  setSortOption: (sortOption: string) => void;
  /** Toggle the folder loading flag (skeleton vs. empty state). */
  setIsLoadingTracks: (isLoading: boolean) => void;
  /** Set/clear the recoverable folder-listing failure flag. */
  setListingError: (listingError: boolean) => void;
  /**
   * Store (or clear) the My Drive view position. Passing a function folds the
   * previous record with the same `scope`; a record for another scope starts
   * from null (a new view, not a continuation of the old one).
   */
  setMyDriveScroll: (
    value:
      | DriveScrollState
      | null
      | ((prev: DriveScrollState | null) => DriveScrollState | null),
  ) => void;
  /**
   * Store (or clear, with null) the position of one tab view. The entry is
   * keyed by `scope`; other views' entries are left untouched.
   */
  setViewScroll: (scope: string, value: ViewScrollState | null) => void;
}

// Drive root folder id lives in utils/driveConstants.ts (shared with the
// hooks and utils that touch the Drive API).

/**
 * Global UI state for the Drive explorer: which folder is open, the
 * navigation history, the current sort option, and the loading flag that
 * decides whether My Drive shows a skeleton or the empty state. Components
 * read from this store so folder navigation is shared across the sidebar,
 * breadcrumbs and the main list without prop drilling.
 */
export const useDriveStore = create<DriveState>((set) => ({
  appRootFolder: null,
  rootFolders: [],
  // Initial FALSE: until useDriveInit settles, appRootFolder=null is a
  // placeholder, so the folder gate must not treat it as "not configured".
  isHydrated: false,
  configError: null,
  configSync: null,
  currentFolderId: ROOT_FOLDER_ID,
  currentFolderName: MY_DRIVE_TAB,
  folderHistory: [],
  // Fresh-install default: Date modified, newest first (Google Drive pattern).
  // Existing users keep their saved choice — useDriveInit restores
  // drplay_sort_option from LS on every boot, overwriting this only when a
  // value exists.
  sortOption: "modifiedTime desc",
  // Loading starts TRUE so the first committed frame of My Drive is the
  // skeleton — useDriveExplorer turns it off once the folder fetch settles.
  // Starting false flashed the "no audio" empty state for one frame (RC-B).
  isLoadingTracks: true,
  listingError: false,
  // No captured position yet: in-memory only, deliberately NOT persisted to
  // localStorage/Dexie — a reload starts at the top (this bug is about tab
  // switches within one session).
  myDriveScroll: null,
  // No view has recorded a position yet. In-memory only, like myDriveScroll.
  viewScroll: {},

  setAppRootFolder: (appRootFolder) => {
    set({ appRootFolder });
  },
  setRootFolders: (rootFolders) => {
    set({ rootFolders });
  },
  setIsHydrated: (isHydrated) => {
    set({ isHydrated });
  },
  setConfigError: (configError) => {
    set({ configError });
  },
  setConfigSync: (configSync) => {
    set({ configSync });
  },
  setCurrentFolderId: (currentFolderId) => {
    set({ currentFolderId });
  },
  setCurrentFolderName: (currentFolderName) => {
    set({ currentFolderName });
  },
  setFolderHistory: (history) => {
    set((state) => ({
      folderHistory:
        typeof history === "function" ? history(state.folderHistory) : history,
    }));
  },
  setSortOption: (sortOption) => {
    set({ sortOption });
  },
  setIsLoadingTracks: (isLoadingTracks) => {
    set({ isLoadingTracks });
  },
  setListingError: (listingError) => {
    set({ listingError });
  },
  setMyDriveScroll: (value) => {
    set((state) => ({
      myDriveScroll:
        typeof value === "function" ? value(state.myDriveScroll) : value,
    }));
  },
  setViewScroll: (scope, value) => {
    set((state) => {
      const next: Record<string, ViewScrollState> = {};
      for (const [key, record] of Object.entries(state.viewScroll)) {
        if (key !== scope) next[key] = record;
      }
      if (value !== null) next[scope] = value;
      return { viewScroll: next };
    });
  },
}));
