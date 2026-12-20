// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { MainContent } from "./index";
import type { DriveItem } from "../../../types";

// Hybrid search presents ONE list and ONE spinner. The view gets a single
// `searchLoading` flag from useDriveExplorer (local worker pending OR remote
// Drive pending) and never labels which source a hit came from: the merged
// list is already sorted/capped by the hook, so the UI only has to say "still
// searching" or render the rows.
//
// Explorer is mocked (same harness as MainContent.searchStatus.test.tsx) and
// `t` returns the key so assertions read as i18n keys.
vi.mock("@tanstack/react-virtual", () => ({
  useVirtualizer: vi.fn(({ count }: { count: number }) => ({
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
    containerRef: { current: document.createElement("div") },
  })),
}));

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (k: string) => k }),
}));

vi.mock("dexie-react-hooks", () => ({
  useLiveQuery: () => null,
}));

vi.mock("../../../db/db", () => ({
  db: { files: { toArray: vi.fn() } },
}));

vi.mock("../../../utils/streamPrefetcher", () => ({
  prefetchVisibleTracks: vi.fn(),
  clearPrefetchedStreams: vi.fn(),
}));

vi.mock("../../../utils/normalizeText", () => ({
  normalizeText: (s: string) => s.toLowerCase(),
}));

const { useDriveExplorerMock } = vi.hoisted(() => ({
  useDriveExplorerMock: vi.fn(),
}));

vi.mock("../../../hooks/useDriveExplorer", () => ({
  useDriveExplorer: useDriveExplorerMock,
}));

vi.mock("../components/SongCard", () => ({
  SongCard: ({ item }: { item: DriveItem }) => (
    <div data-testid="song-card" data-item-id={item.id} />
  ),
}));

vi.mock("../../FolderSelection/FolderSelectionScreen", () => ({
  FolderSelectionScreen: () => null,
  MOVE_PICKER_OPEN_ATTR: "data-move-picker-open",
}));

function makeItem(id: string, title: string): DriveItem {
  return {
    id,
    title,
    isFolder: false,
    trackInfo: {
      id,
      title,
      artist: "",
      streamUrl: "",
      size: 1000,
      originalName: `${title}.mp3`,
    },
  };
}

function makeItems(n: number): DriveItem[] {
  return Array.from({ length: n }, (_, i) =>
    makeItem(`id${String(i)}`, `Song ${String(i)}`),
  );
}

// Mirrors the real useDriveExplorer return shape. `searchLoading` is the ONLY
// loading signal the view consumes now: a mocked explorer that omits it is the
// pre-hybrid shape and must render as settled (backward compat).
function makeExplorerState(overrides: Record<string, unknown> = {}) {
  return {
    searchQuery: "",
    setSearchQuery: vi.fn(),
    searchMode: "global" as "global" | "recursive" | "folder",
    setSearchMode: vi.fn(),
    searchSort: { field: "relevance", dir: "desc" } as {
      field: "relevance" | "name" | "modifiedTime" | "size";
      dir: "asc" | "desc";
    },
    setSearchSort: vi.fn(),
    currentPage: 1,
    setCurrentPage: vi.fn(),
    totalPages: 1,
    currentItems: makeItems(3),
    filteredItems: makeItems(3),
    isSelectionMode: false,
    setIsSelectionMode: vi.fn(),
    selectedIds: new Set<string>(),
    setSelectedIds: vi.fn(),
    isCreatingFolder: false,
    isBulkOperating: false,
    handleCreateFolder: vi.fn(),
    handleBulkDelete: vi.fn(),
    handleBulkMove: vi.fn(),
    isVirtualRoot: false,
    ...overrides,
  };
}

const baseProps = {
  activeTab: "My Drive" as const,
  onPlay: vi.fn(),
  isLoading: false,
  onOpenFolder: vi.fn(),
  onBack: vi.fn(),
  hasHistory: false,
  folderHistory: [] as { id: string; name: string }[],
  currentFolderName: "Root",
  onBreadcrumbClick: vi.fn(),
  token: "tok",
  currentFolderId: "root",
  onRefresh: vi.fn(),
  currentTrack: null,
  sortOption: "name",
  onSortChange: vi.fn(),
};

// An active search frame; overrides decide the (single) loading flag and the
// items the merged list already produced.
function searchingExplorer(overrides: Record<string, unknown> = {}) {
  return makeExplorerState({
    searchQuery: "song",
    searchStatus: "success",
    hasSearchQuery: true,
    currentItems: [],
    filteredItems: [],
    ...overrides,
  });
}

function spinnerCount(container: HTMLElement): number {
  return container.querySelectorAll(".animate-spin").length;
}

// Every text node that reads like an i18n key (the mocked `t` returns keys), so
// a per-source label is caught wherever it is rendered.
function renderedKeys(root: HTMLElement): string[] {
  const keys: string[] = [];
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
    const text = (node.textContent ?? "").trim();
    if (text.startsWith("drive.")) keys.push(text);
  }
  return keys;
}

function expectNoProvenance(container: HTMLElement): void {
  // No source band and no per-source strip (prefix selector: the retired band's
  // testid lived in that namespace).
  expect(container.querySelector('[data-testid^="drive-search"]')).toBeNull();
  for (const key of renderedKeys(container)) {
    // The data label carried on a Drive row is not a UI provenance claim.
    if (key === "drive.search_result") continue;
    // Every retired per-source label lived under the drive.search_* namespace;
    // the unified list may only use the generic copy ("drive.searching",
    // "drive.no_search_results", …), none of which is in it.
    expect(key.startsWith("drive.search_")).toBe(false);
  }
}

describe("MainContent hybrid search: one spinner, one list", () => {
  beforeEach(() => {
    baseProps.onSortChange = vi.fn();
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it("local worker pending with no hits yet shows exactly ONE spinner", () => {
    useDriveExplorerMock.mockReturnValue(
      searchingExplorer({ searchLoading: true, searchStatus: "pending" }),
    );
    const { container } = render(<MainContent {...baseProps} />);

    expect(spinnerCount(container)).toBe(1);
    expect(screen.getByText("drive.searching")).toBeTruthy();
    expect(screen.queryByText("drive.no_search_results")).toBeNull();
    expect(screen.queryByText("drive.no_audio")).toBeNull();
  });

  it("remote-only pending (local settled, zero hits) shows the spinner, not the empty state", () => {
    useDriveExplorerMock.mockReturnValue(
      searchingExplorer({ searchLoading: true, searchStatus: "success" }),
    );
    const { container } = render(<MainContent {...baseProps} />);

    expect(spinnerCount(container)).toBe(1);
    expect(screen.getByText("drive.searching")).toBeTruthy();
    expect(screen.queryByText("drive.no_search_results")).toBeNull();
    expect(screen.queryByText("drive.no_audio")).toBeNull();
  });

  it("both halves pending still show exactly one spinner", () => {
    useDriveExplorerMock.mockReturnValue(
      searchingExplorer({ searchLoading: true, searchStatus: "pending" }),
    );
    const { container } = render(<MainContent {...baseProps} />);

    expect(spinnerCount(container)).toBe(1);
    expect(screen.getAllByText("drive.searching")).toHaveLength(1);
  });

  it("local hits render immediately (in list order) while the remote half runs, with one spinner", () => {
    const items = makeItems(3);
    useDriveExplorerMock.mockReturnValue(
      searchingExplorer({
        searchLoading: true,
        currentItems: items,
        filteredItems: items,
        searchTotalMatches: 3,
      }),
    );
    const { container } = render(<MainContent {...baseProps} />);

    const rendered = Array.from(
      container.querySelectorAll('[data-testid="song-card"]'),
    ).map((el) => el.getAttribute("data-item-id"));
    expect(rendered).toEqual(["id0", "id1", "id2"]);
    expect(spinnerCount(container)).toBe(1);
    expectNoProvenance(container);
  });

  it("settled search with hits renders zero spinners", () => {
    const items = makeItems(3);
    useDriveExplorerMock.mockReturnValue(
      searchingExplorer({
        searchLoading: false,
        currentItems: items,
        filteredItems: items,
      }),
    );
    const { container } = render(<MainContent {...baseProps} />);

    expect(spinnerCount(container)).toBe(0);
    expect(screen.getAllByTestId("song-card").length).toBe(3);
    expectNoProvenance(container);
  });

  it("settled search with zero hits shows the no-results copy and no spinner", () => {
    useDriveExplorerMock.mockReturnValue(
      searchingExplorer({ searchLoading: false }),
    );
    const { container } = render(<MainContent {...baseProps} />);

    expect(screen.getByText("drive.no_search_results")).toBeTruthy();
    expect(spinnerCount(container)).toBe(0);
  });

  it("never renders the old source band or any per-source copy", () => {
    useDriveExplorerMock.mockReturnValue(
      searchingExplorer({ searchLoading: true, searchStatus: "pending" }),
    );
    const first = render(<MainContent {...baseProps} />);
    expectNoProvenance(first.container);
    first.unmount();

    const items = makeItems(2);
    useDriveExplorerMock.mockReturnValue(
      searchingExplorer({
        searchLoading: true,
        currentItems: items,
        filteredItems: items,
      }),
    );
    const second = render(<MainContent {...baseProps} />);
    expectNoProvenance(second.container);
    second.unmount();

    useDriveExplorerMock.mockReturnValue(
      searchingExplorer({ searchLoading: false }),
    );
    const third = render(<MainContent {...baseProps} />);
    expectNoProvenance(third.container);
  });

  it("a merged Drive hit keeps the shared sort order and carries no source label", () => {
    // What useDriveSearch already produced: one merged list, sorted by the
    // shared sorter (name asc -> remote "alpha" before local "zeta"), capped at
    // 500. The view must render this order as-is, never append/re-sort.
    const items = [
      makeItem("alpha", "Alpha song"),
      makeItem("zeta", "Zeta song"),
    ];
    useDriveExplorerMock.mockReturnValue(
      searchingExplorer({
        searchLoading: false,
        currentItems: items,
        filteredItems: items,
        searchTotalMatches: 2,
      }),
    );
    const { container } = render(<MainContent {...baseProps} />);

    const rendered = Array.from(
      container.querySelectorAll('[data-testid="song-card"]'),
    ).map((el) => el.getAttribute("data-item-id"));
    expect(rendered).toEqual(["alpha", "zeta"]);
    expect(spinnerCount(container)).toBe(0);
    expectNoProvenance(container);
  });
});
