import type { TabKey } from "./driveConstants";

/**
 * Live snapshot of the My Drive view a locate was started from. Captured only
 * while MainContent is mounted (source tab === My Drive); null otherwise.
 */
export interface LocateMyDriveView {
  folderId: string;
  page: number;
  searchQuery: string;
  sortOption: string;
  selectedIds: string[];
  isSelectionMode: boolean;
  selectionAnchorId: string | null;
  focusedItemId: string | null;
  scrollOffset: number;
}

export interface LocateMyDriveSnapshot extends LocateMyDriveView {
  /** Unique per capture so a restore is applied exactly once. */
  restoreId: number;
}

/** Everything needed to put the user back after a successful locate. */
export interface LocateReturnContext {
  activeTab: TabKey;
  currentFolderId: string;
  currentFolderName: string;
  folderHistory: { id: string; name: string }[];
  sortOption: string;
  /** Scroll offset of the source tab view (Liked / Playlist) when captured. */
  sourceScrollTop: number | null;
  /** Present only when the locate started from the My Drive tab. */
  myDrive: LocateMyDriveSnapshot | null;
}

export type LocateReturnOrigin = Omit<
  LocateReturnContext,
  "myDrive" | "sourceScrollTop"
>;
type LocateViewProvider = () => LocateMyDriveView | null;
type SourceScrollProvider = () => number;

let pendingContext: LocateReturnContext | null = null;
let liveViewProvider: LocateViewProvider | null = null;
const sourceScrollProviders = new Map<TabKey, SourceScrollProvider>();
let pendingTabScrollRestore: { tab: TabKey; offset: number } | null = null;
let restoreSequence = 0;

/**
 * MainContent registers the live My Drive view (page/search/selection/focus/
 * scroll). The provider is read synchronously when a locate starts, so the
 * capture always sees the values on screen at that moment.
 */
export function registerLocateReturnViewProvider(
  provider: LocateViewProvider,
): () => void {
  liveViewProvider = provider;
  return () => {
    if (liveViewProvider === provider) {
      liveViewProvider = null;
    }
  };
}

export function registerLocateSourceScrollProvider(
  tab: TabKey,
  provider: SourceScrollProvider,
): () => void {
  sourceScrollProviders.set(tab, provider);
  return () => {
    if (sourceScrollProviders.get(tab) === provider) {
      sourceScrollProviders.delete(tab);
    }
  };
}

/** Queue a one-shot scroll restore for a tab that remounts after locate. */
export function requestLocateTabScrollRestore(
  tab: TabKey,
  offset: number,
): void {
  pendingTabScrollRestore = { tab, offset };
}

export function consumeLocateTabScrollRestore(tab: TabKey): number | null {
  if (pendingTabScrollRestore === null) return null;
  if (pendingTabScrollRestore.tab !== tab) return null;
  const offset = pendingTabScrollRestore.offset;
  pendingTabScrollRestore = null;
  return offset;
}

export function buildLocateReturnContext(
  origin: LocateReturnOrigin,
): LocateReturnContext {
  const live = liveViewProvider?.() ?? null;
  const myDrive =
    live !== null && live.folderId === origin.currentFolderId
      ? {
          ...live,
          selectedIds: [...live.selectedIds],
          restoreId: ++restoreSequence,
        }
      : null;
  const scrollProvider = sourceScrollProviders.get(origin.activeTab);
  const sourceScrollTop =
    scrollProvider === undefined ? null : scrollProvider();
  return {
    ...origin,
    folderHistory: origin.folderHistory.map((entry) => ({ ...entry })),
    sourceScrollTop,
    myDrive,
  };
}

/** Commit a locate origin only when the locate is actually going to run. */
export function setLocateReturnContext(
  context: LocateReturnContext | null,
): void {
  pendingContext = context;
}

export function peekLocateReturnContext(): LocateReturnContext | null {
  return pendingContext;
}

/** Consume the context once; a second press falls back to normal keyboard behavior. */
export function consumeLocateReturnContext(): LocateReturnContext | null {
  const context = pendingContext;
  pendingContext = null;
  return context;
}

/** Manual navigation, opening a file, or a manual tab switch makes it stale. */
export function clearLocateReturnContext(): void {
  pendingContext = null;
  pendingTabScrollRestore = null;
}

export function resetLocateReturnState(): void {
  pendingContext = null;
  liveViewProvider = null;
  sourceScrollProviders.clear();
  pendingTabScrollRestore = null;
  restoreSequence = 0;
}
