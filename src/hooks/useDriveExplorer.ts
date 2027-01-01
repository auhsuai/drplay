import {
  useState,
  useMemo,
  useEffect,
  useLayoutEffect,
  useCallback,
  useRef,
} from "react";
import type { SelectionClickModifiers } from "../utils/selectionRange";
import { applySelectionClick } from "../utils/selectionRange";
import { useDriveListing } from "./useDriveListing";
import { useDisplayFilteredItems } from "./useDisplayFilteredItems";
import { useDriveOnDemandFetch } from "./useDriveOnDemandFetch";
import { useDriveSearch } from "./useDriveSearch";
import { useDriveBulkOps } from "./useDriveBulkOps";
import { useDriveStore } from "../store/driveStore";
import { useMyDriveScope } from "./useMyDriveScope";
import { useActiveAccountId } from "../utils/activeAccount";
import type { LocateMyDriveSnapshot } from "../utils/locateReturn";
import { VIRTUAL_ROOT_ID } from "../utils/driveConstants";
import {
  groupSearchResults,
  paginateGroupedResults,
} from "../search/groupSearchResults";

export const ITEMS_PER_PAGE = 50;

/**
 * Drive explorer logic for one folder view: keeps the local Dexie mirror warm
 * (on-demand Drive pagination when a folder has no cached rows), derives the
 * sorted item list, search (global name search over the local DB), pagination,
 * and the folder/bulk operations (create folder, bulk delete, bulk move).
 * One hook per open folder; pass the current folder + token so it re-fetches
 * on navigation.
 * @param currentFolderId Drive id of the folder being explored.
 * @param currentFolderName Its display name (used for track parentName).
 * @param token Drive access token; null (signed out) disables network ops.
 * @param onRefresh Called after mutations so parent scopes can refresh their
 * own derived data.
 * @param onRemoveItem Optional per-item removal callback (e.g. player queue
 * eviction) fired for every id a bulk op removed.
 * @param sortOption Sort key for the listing ("name", "modifiedTime desc", …).
 * @returns Search/pagination state, the current page of items, selection
 * state, and the create/bulk handlers.
 */
export function useDriveExplorer(
  currentFolderId: string,
  currentFolderName: string,
  token: string | null,
  onRefresh: () => void,
  onRemoveItem?: (id: string) => void,
  sortOption: string = "name_natural",
  locateRestore: LocateMyDriveSnapshot | null = null,
) {
  const [isSelectionMode, setIsSelectionMode] = useState(false);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  // Selection anchor: the id the last plain / Ctrl click landed on. It is the
  // FIXED end of every Shift range (Windows File Explorer semantics) and it
  // lives next to `selectedIds` so a reset can never leave one behind.
  const [selectionAnchorId, setSelectionAnchorId] = useState<string | null>(
    null,
  );

  // ---------------------------------------------------------------------
  // Pagination state is LIFTED into the tab-switch restore record
  // (approach B: local state whose initial value comes from the store).
  //
  // Why: TabContentRouter UNMOUNTS <MainContent> when the user leaves the My
  // Drive tab, so this hook runs fresh on the way back. A plain useState(1)
  // would return the user to page 1 of a listing that is paginated
  // (ITEMS_PER_PAGE rows per page) while the restored scroll offset still
  // refers to the rows of the page they left — the restored pixel would land
  // on different rows entirely. Reading the page back from the SAME record
  // that carries the offset keeps the two inseparable.
  //
  // The hook's public shape is unchanged (`currentPage` + `setCurrentPage` in
  // the full SetStateAction form), so MainContent and PaginationControls keep
  // their call sites untouched. The record itself is written by MainContent
  // (the only owner of the scroll container), never during this hook's render.
  // ---------------------------------------------------------------------
  const scopeKey = useMyDriveScope(currentFolderId);
  const [currentPage, setCurrentPage] = useState(() => {
    const record = useDriveStore.getState().myDriveScroll;
    // Only a record from THIS listing can supply a starting page: another
    // folder/account, or a different result set (sort/search), means the page
    // the user was on no longer describes what is about to render.
    return record !== null &&
      record.scope === scopeKey &&
      record.sortOption === sortOption &&
      record.searchQuery === ""
      ? record.page
      : 1;
  });

  // The virtual root lists configured roots only: selection (and the bulk
  // operations it drives) has no valid target there. Enforce it at the state
  // source as well as in the UI; a stale TRUE from a previous folder must not
  // survive into the virtual view (render-time adjustment, same React 19
  // pattern as the reset block below — no effect loop).
  const isVirtualRoot = currentFolderId === VIRTUAL_ROOT_ID;
  if (
    isVirtualRoot &&
    (isSelectionMode || selectedIds.size > 0 || selectionAnchorId !== null)
  ) {
    setIsSelectionMode(false);
    setSelectedIds(new Set());
    setSelectionAnchorId(null);
  }

  // Reactive owner (same source as useSearchWorker): active library account id
  // (Google email or telegram:<id>). Read BEFORE useDriveSearch because the
  // remote half needs the account for its mirror/cache keys.
  const accountEmail = useActiveAccountId();

  const {
    searchQuery,
    setSearchQuery,
    globalSearchItems,
    searchStatus,
    searchLoading,
    searchTotalMatches,
    searchTruncated,
    searchMode,
    setSearchMode,
    searchSort,
    setSearchSort,
    retrySearch,
  } = useDriveSearch(currentFolderId, token, accountEmail);
  const { items, isListingPending } = useDriveListing({
    currentFolderId,
    currentFolderName,
    sortOption,
  });
  useDriveOnDemandFetch({ currentFolderId, token });

  // Derived before the bulk-ops hook so it can validate the selection against
  // the CURRENT result set. Content-based on purpose: a new `items` array with
  // the same ids must not invalidate a selection during pagination.
  // Whitespace-only queries count as empty: the worker answers [] for them,
  // and the listing must stay visible (matches the old full-list behavior for
  // a " " query, whose token list was empty and matched everything).
  // ONE condition drives both the data selection and the empty-state label
  // (S-04): exporting it keeps the view from re-deriving a RAW-truthy
  // whitespace query and claiming "no results" for a listing.
  const hasSearchQuery = searchQuery.trim() !== "";
  const rawFilteredItems = hasSearchQuery ? globalSearchItems : items;
  // Persistent display filter applies to both folder listings and search
  // results; search's structured filter stays session-only in the worker.
  const {
    items: displayFilteredItems,
    filterQuery: displayFilterQuery,
    filterActive: displayFilterActive,
  } = useDisplayFilteredItems(rawFilteredItems, currentFolderId);
  // Search results only: nest child folders under parents present in the SAME
  // ranked result set. Grouping happens after ranking and never sorts; the
  // same array order is used for display, pagination and selection ranges.
  const groupedSearchEntries = useMemo(
    () => (hasSearchQuery ? groupSearchResults(displayFilteredItems) : null),
    [hasSearchQuery, displayFilteredItems],
  );
  const filteredItems = useMemo(
    () =>
      groupedSearchEntries === null
        ? displayFilteredItems
        : groupedSearchEntries.map((entry) => entry.item),
    [groupedSearchEntries, displayFilteredItems],
  );
  const validIds = useMemo(
    () => new Set(filteredItems.map((i) => i.id)),
    [filteredItems],
  );

  // Display order for every Shift range: the WHOLE current result set
  // (filteredItems), never the 50-row page slice, so a range can span pages
  // and follows the active search ranking.
  const orderedIds = useMemo(
    () => filteredItems.map((i) => i.id),
    [filteredItems],
  );

  // Latest-value mirror for the two click handlers below. SongCard is memoized
  // with a comparator that deliberately ignores callback props, so a mounted
  // row keeps the handler from the render that created it — reading the
  // selection through this ref (instead of closing over it) keeps the handler
  // identity stable AND immune to that stale closure. Same pattern as
  // MainContent's playContextRef; see vercel-react-best-practices →
  // advanced-event-handler-refs.
  //
  // LAYOUT effect, not a plain effect: a passive effect runs AFTER paint, so a
  // row could be on screen and clickable while this snapshot still described
  // the previous commit (observed: a first Ctrl+click resolving against an
  // empty orderedIds and falling back to "play"). Layout effects run before
  // the browser can paint or dispatch any input event.
  const selectionSnapshotRef = useRef({
    selectedIds,
    anchorId: selectionAnchorId,
    isSelectionMode,
    orderedIds,
    isVirtualRoot,
  });
  useLayoutEffect(() => {
    selectionSnapshotRef.current = {
      selectedIds,
      anchorId: selectionAnchorId,
      isSelectionMode,
      orderedIds,
      isVirtualRoot,
    };
  });

  /**
   * The ONE entry point for a click that carries selection modifiers.
   * Returns true when the click was consumed as a selection gesture, so the
   * caller must NOT play/open the row.
   *
   * - plain click outside selection mode → false (play/open, unchanged);
   * - Ctrl/Cmd or Shift outside selection mode → enters selection mode with
   *   just that id, anchored on it (no range: there is no anchor yet);
   * - inside selection mode the range math comes from applySelectionClick.
   */
  const handleSelectionClick = useCallback(
    (clickedId: string, modifiers: SelectionClickModifiers): boolean => {
      const snapshot = selectionSnapshotRef.current;
      const hasModifier =
        modifiers.ctrlKey === true ||
        modifiers.metaKey === true ||
        modifiers.shiftKey === true;
      if (!snapshot.isSelectionMode && !hasModifier) return false;

      const result = applySelectionClick({
        orderedIds: snapshot.orderedIds,
        selected: snapshot.selectedIds,
        // Outside selection mode a stale anchor must not turn the first
        // Shift+click into a range: pass null so it degrades to a single
        // selection.
        anchorId: snapshot.isSelectionMode ? snapshot.anchorId : null,
        clickedId,
        modifiers,
      });
      // The id is not part of the displayed result set (row removed between
      // render and click): not a selection gesture, let the caller fall back.
      if (result.action === "noop") return false;

      setSelectedIds(result.selected);
      setSelectionAnchorId(result.anchorId);
      // Ctrl/Shift entering selection mode is an explicit multi-select
      // gesture; a plain click inside it keeps it on (case 17: deselecting the
      // last row does NOT exit — Escape / the toolbar X own that).
      setIsSelectionMode(true);
      return true;
    },
    [],
  );

  /** Esc / toolbar X / any full exit: ids, anchor and mode go together. */
  const exitSelection = useCallback(() => {
    setSelectedIds(new Set());
    setSelectionAnchorId(null);
    setIsSelectionMode(false);
  }, []);

  /**
   * "Select ONLY this row, and anchor on it" — the entry used by every path
   * that is not a modifier click: the row menu's "Select multiple items"
   * (SongCard → MoreMenu.onSelectMultiple), and anything else that starts
   * selection mode from a known row.
   *
   * It must set the anchor: without it the very next Shift+click found
   * `anchorId === null`, degraded to a single selection and the user saw only
   * the range END selected (reported bug). Keeping it here — next to the
   * anchor — makes that impossible to forget.
   */
  const handleEnableSelectionMode = useCallback((id: string) => {
    setSelectedIds(new Set([id]));
    setSelectionAnchorId(id);
    setIsSelectionMode(true);
  }, []);

  /**
   * Keyboard equivalent of Ctrl+click (Enter/Space in selection mode): toggle
   * the row and anchor it. Same single implementation, so the keyboard can
   * never drift from the mouse (a freshly toggled row can start a range).
   */
  const handleToggleSelection = useCallback(
    (id: string) => {
      void handleSelectionClick(id, { ctrlKey: true });
    },
    [handleSelectionClick],
  );

  /**
   * Header select-all / unselect-all. Select-all anchors the FIRST displayed
   * id so a following Shift+click extends from the top of the list.
   */
  const handleToggleSelectAll = useCallback(() => {
    const snapshot = selectionSnapshotRef.current;
    if (snapshot.selectedIds.size === snapshot.orderedIds.length) {
      setSelectedIds(new Set());
      setSelectionAnchorId(null);
      return;
    }
    setSelectedIds(new Set(snapshot.orderedIds));
    setSelectionAnchorId(snapshot.orderedIds[0] ?? null);
  }, []);

  /**
   * Ctrl/Cmd+A: idempotent select-all of the whole current result set (the
   * listing or the active search hits, never the 50-row page slice). Unlike
   * the header toggle it never clears an already-complete selection, enters
   * selection mode when there is something to select, and anchors the first
   * displayed item so a following Shift+click ranges from the top. An empty
   * list or the virtual root is a no-op: no mode, no anchor change.
   */
  const handleSelectAll = useCallback(() => {
    const snapshot = selectionSnapshotRef.current;
    if (snapshot.isVirtualRoot) return;
    const ids = snapshot.orderedIds;
    if (ids.length === 0) return;
    setSelectedIds((prev) => {
      if (prev.size === ids.length && ids.every((id) => prev.has(id))) {
        return prev;
      }
      return new Set(ids);
    });
    setIsSelectionMode(true);
    setSelectionAnchorId(ids[0] ?? null);
  }, []);

  const {
    isCreatingFolder,
    isBulkOperating,
    handleCreateFolder,
    handleBulkDelete,
    handleBulkMove,
  } = useDriveBulkOps({
    token,
    currentFolderId,
    selectedIds,
    validIds,
    onRemoveItem,
    onRefresh,
    setSelectedIds,
    setIsSelectionMode,
    setSelectionAnchorId,
  });

  // Reset page when anything that changes the RESULT SET changes — folder,
  // query, listing sort, search mode, configured roots, account or search
  // sort — and reset search on folder change. All fields are content-based
  // values (ids joined, field|dir), never object references, so an identical
  // re-render does not reset. Done during render (React 19 "adjusting state
  // when props change" pattern) instead of in an effect, which would cascade
  // renders.
  const rootFolders = useDriveStore((s) => s.rootFolders);
  const rootsKey = useMemo(
    () =>
      rootFolders
        .map((r) => r.id)
        .sort()
        .join("|"),
    [rootFolders],
  );
  // Reactive owner (same source as useSearchWorker): the auth store is live,
  // localStorage is only the pre-hydration fallback.
  // (`storeEmail`/`accountEmail` are read earlier — useDriveSearch needs the
  // account for the remote half's mirror/cache keys.)
  const searchSortKey = `${searchSort.field}|${searchSort.dir}`;
  const [prevResetKey, setPrevResetKey] = useState<{
    folder: string;
    search: string;
    sort: string;
    mode: string;
    roots: string;
    account: string;
    searchSort: string;
    displayFilter: string;
  }>({
    folder: currentFolderId,
    search: searchQuery,
    sort: sortOption,
    mode: searchMode,
    roots: rootsKey,
    account: accountEmail,
    searchSort: searchSortKey,
    displayFilter: displayFilterQuery,
  });
  // Slice 4.3: returning from a locate restores the source view as one
  // settling step — page, search query and selection — instead of running the
  // folder-change reset (which would wipe them). restoreId makes it one-shot.
  const [appliedLocateRestoreId, setAppliedLocateRestoreId] = useState<
    number | null
  >(null);
  const locateRestoreApplies =
    locateRestore !== null &&
    locateRestore.folderId === currentFolderId &&
    appliedLocateRestoreId !== locateRestore.restoreId;
  if (locateRestoreApplies) {
    setAppliedLocateRestoreId(locateRestore.restoreId);
    setPrevResetKey({
      folder: currentFolderId,
      search: locateRestore.searchQuery,
      sort: sortOption,
      mode: searchMode,
      roots: rootsKey,
      account: accountEmail,
      searchSort: searchSortKey,
      displayFilter: displayFilterQuery,
    });
    if (searchQuery !== locateRestore.searchQuery) {
      setSearchQuery(locateRestore.searchQuery);
    }
    setCurrentPage(locateRestore.page);
    setSelectedIds(new Set(locateRestore.selectedIds));
    setIsSelectionMode(locateRestore.isSelectionMode);
    setSelectionAnchorId(locateRestore.selectionAnchorId);
  } else if (
    prevResetKey.folder !== currentFolderId ||
    prevResetKey.search !== searchQuery ||
    prevResetKey.sort !== sortOption ||
    prevResetKey.mode !== searchMode ||
    prevResetKey.roots !== rootsKey ||
    prevResetKey.account !== accountEmail ||
    prevResetKey.searchSort !== searchSortKey ||
    prevResetKey.displayFilter !== displayFilterQuery
  ) {
    setPrevResetKey({
      folder: currentFolderId,
      search: searchQuery,
      sort: sortOption,
      mode: searchMode,
      roots: rootsKey,
      account: accountEmail,
      searchSort: searchSortKey,
      displayFilter: displayFilterQuery,
    });
    if (prevResetKey.folder !== currentFolderId) {
      setSearchQuery("");
    }
    setCurrentPage(1);
    // No store write in this render-time block (it would be a render side
    // effect). The reset effect right below drops the captured position, since
    // it describes rows that are no longer on screen.
    // Selection is scoped to the result set that produced it: bulk ops run on
    // raw selectedIds, so a stale set surviving a scope change would
    // delete/move items that are no longer visible. Clear it on every reset
    // trigger, same key as the page reset. Preferences (searchMode,
    // searchSort, sortOption) are deliberately NOT reset — only the selection
    // and the page position are.
    setSelectedIds(new Set());
    setIsSelectionMode(false);
    setSelectionAnchorId(null);
  }

  const searchPages = useMemo(
    () =>
      groupedSearchEntries === null
        ? null
        : paginateGroupedResults(groupedSearchEntries, ITEMS_PER_PAGE),
    [groupedSearchEntries],
  );
  const totalPages =
    searchPages === null
      ? Math.ceil(displayFilteredItems.length / ITEMS_PER_PAGE)
      : searchPages.length;

  // Clamp when the list shrinks below the current page (e.g. bulk delete
  // wiped the last page): currentPage > totalPages slices an empty window and
  // the view looks blank until the user paginates manually. Same render-time
  // adjustment pattern as the reset block above; the max(…, 1) floor parks an
  // emptied list on page 1. Mobile's single MAX_SAFE_INTEGER page makes this
  // a no-op there.
  //
  // No clamp while the result set is still empty: that is the "Dexie has not
  // answered yet" frame after a remount, and clamping there would erase a
  // restored page before the rows it refers to ever arrive.
  const safeCurrentPage =
    totalPages === 0 ? currentPage : Math.min(currentPage, totalPages);
  if (safeCurrentPage !== currentPage) {
    setCurrentPage(safeCurrentPage);
  }

  const currentItems = useMemo(() => {
    if (searchPages !== null) {
      const pageEntries = searchPages[safeCurrentPage - 1] ?? [];
      return pageEntries.map((entry) => entry.item);
    }
    return displayFilteredItems.slice(
      (safeCurrentPage - 1) * ITEMS_PER_PAGE,
      safeCurrentPage * ITEMS_PER_PAGE,
    );
  }, [searchPages, displayFilteredItems, safeCurrentPage]);

  // Mirror the committed page into the restore record — the only durable place
  // across the tab unmount — so page and offset can never disagree. Reaching
  // here with the SAME page of the SAME result set is a no-op (the record's
  // offset/snapshot are left untouched); any change of page or of the result
  // set drops them, because they described rows that are no longer on screen.
  const setMyDriveScroll = useDriveStore((state) => state.setMyDriveScroll);
  useEffect(() => {
    setMyDriveScroll((prev) => {
      if (
        prev !== null &&
        prev.scope === scopeKey &&
        prev.sortOption === sortOption &&
        prev.searchQuery === searchQuery &&
        prev.page === safeCurrentPage
      ) {
        return prev;
      }
      // A different page or a different result set: the previous offset points
      // at rows that are gone.
      return {
        scope: scopeKey,
        page: safeCurrentPage,
        sortOption,
        searchQuery,
        offset: 0,
        snapshot: [],
      };
    });
  }, [safeCurrentPage, scopeKey, searchQuery, setMyDriveScroll, sortOption]);

  return {
    isVirtualRoot,
    // "The mirror has not answered yet" — MainContent renders the skeleton for
    // it instead of the empty-folder copy. `filteredItems.length === 0` cannot
    // stand in for this: it is also the answer for a folder that really is
    // empty.
    isListingPending,
    searchQuery,
    setSearchQuery,
    // Search lifecycle (S-03) + trimmed-query flag (S-04) re-exported for the
    // view's empty state.
    searchStatus,
    // The hybrid search's ONE loading flag (local pending OR remote Drive
    // pending) re-exported as-is: the view renders a single spinner and needs
    // no provenance (which source answered, how many Drive rows joined, how
    // many were hidden) to do it.
    searchLoading,
    hasSearchQuery,
    // Cap bookkeeping (S-05): the result cap is deliberate, so the view needs
    // to say the list is partial instead of implying totalPages is everything.
    searchTotalMatches,
    searchTruncated,
    // Search mode/sort re-export (I2) for MainContent/TopNavigationBar (Phase B).
    searchMode,
    setSearchMode,
    searchSort,
    setSearchSort,
    retrySearch,
    currentPage,
    setCurrentPage,
    totalPages,
    currentItems,
    filteredItems,
    displayFilterActive,
    isSelectionMode,
    setIsSelectionMode,
    selectedIds,
    setSelectedIds,
    // Anchor + the ONE modifier-click entry point (Windows Explorer range
    // selection) and the shared exits that keep ids/anchor/mode in sync.
    selectionAnchorId,
    setSelectionAnchorId,
    handleSelectionClick,
    handleEnableSelectionMode,
    handleToggleSelection,
    handleToggleSelectAll,
    handleSelectAll,
    exitSelection,
    isCreatingFolder,
    isBulkOperating,
    handleCreateFolder,
    handleBulkDelete,
    handleBulkMove,
  };
}
