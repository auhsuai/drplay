// Google Drive "root" folder id — the Drive API uses the literal 'root' as
// the sentinel for the authenticated user's My Drive root.
export const ROOT_FOLDER_ID = "root";

// 'My Drive' is both the My Drive tab id and the display name used for the
// Drive root folder's currentFolderName value. Mirrored across the modules
// that historically kept their own copy (App.tsx, useDrive, useLocateFile,
// usePlayerQueue, driveStore).
export const MY_DRIVE_TAB = "My Drive";

// Single source of truth for every static tab id. Playlist tabs
// (`playlist_${id}`) are dynamic — one per user playlist — and are covered by
// the `playlist_${string}` member of TabKey below, not by this object.
export const TABS = {
  home: "Home",
  myDrive: MY_DRIVE_TAB,
  likedSongs: "Liked",
  audioEditor: "Audio Editor",
  settings: "Settings",
} as const;

export type TabKey = (typeof TABS)[keyof typeof TABS] | `playlist_${string}`;

// Google Drive files.list caps each request at 1000 results (docs: values
// above 1000 are coerced to 1000). Single source of truth for the page size
// used by the paginated listers in drivePagination.
export const PAGINATION_PAGE_SIZE = 1000;

// Window event fired whenever a writer adds rows to the local db.files mirror
// outside the 60s delta-sync poller — currently: on-demand folder fetch;
// future mirror writers dispatch it too. HomeTab listens to it and
// delta-refreshes "Recently Added" — the event-driven invalidation half of
// the write-through mirror pattern. Lives here (not tied to any single
// feature module) because non-upload writers dispatch it and must not
// depend on another feature stack.
export const DRIVE_FILES_CHANGED_EVENT = "drive-files-changed";

// Sentinel id for the synthetic "Root Folders" node shown above the configured
// roots. NOT a Google Drive file id — never send it to Drive or store it in
// Dexie; it only exists to make the virtual node navigable in the UI.
export const VIRTUAL_ROOT_ID = "__drplay_virtual_root__";

// Default display name of the virtual root node. UI translates it by id.
export const VIRTUAL_ROOT_NAME = "Root Folders";
