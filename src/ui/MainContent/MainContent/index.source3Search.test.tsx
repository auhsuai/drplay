// @vitest-environment jsdom
import "fake-indexeddb/auto";
import Dexie from "dexie";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { invoke } from "@tauri-apps/api/core";
import en from "../../../locales/en/translation.json";
import { MainContent } from "./index";
import type { DriveItem } from "../../../types";
import { db } from "../../../db/db";
import { DB_NAME } from "../../../db/dbTestUtils";
import { useDriveStore } from "../../../store/driveStore";
import { useAuthStore } from "../../../store/authStore";
import { setHhpandaGateEnabled } from "../../../utils/hhpandaGate";
import {
  SOURCE3_ROOT_ID,
  source3ShowFolderId,
} from "../../../utils/source3Root";
import { SOURCE3_SEARCH_SHOWS_COMMAND } from "../../../utils/source3Api";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("../../../utils/errorLog", () => ({ captureError: vi.fn() }));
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
vi.mock("react-i18next", () => {
  const resolveKey = (key: string): string | undefined => {
    let acc: unknown = en;
    for (const part of key.split(".")) {
      if (typeof acc === "object" && acc !== null)
        acc = (acc as Record<string, unknown>)[part];
      else return undefined;
    }
    return typeof acc === "string" ? acc : undefined;
  };
  return {
    useTranslation: () => ({ t: (key: string) => resolveKey(key) ?? key }),
  };
});
const { useLiveQueryMock } = vi.hoisted(() => ({ useLiveQueryMock: vi.fn() }));
vi.mock("dexie-react-hooks", () => ({ useLiveQuery: useLiveQueryMock }));
vi.mock("../../../utils/streamPrefetcher", () => ({
  prefetchVisibleTracks: vi.fn(),
  clearPrefetchedStreams: vi.fn(),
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

const mockedInvoke = vi.mocked(invoke);
const ACCOUNT = "me@example.com";
const ROOT_ID = "root-folder-id";
const SHOW_ID = "vs3_1234567890abcdef12345678";

function makeExplorerState(overrides: Record<string, unknown> = {}) {
  const items: DriveItem[] = [
    {
      id: "normal-1",
      title: "Normal Song",
      isFolder: false,
      parentId: ROOT_ID,
      trackInfo: {
        id: "normal-1",
        title: "Normal Song",
        artist: "",
        streamUrl: "",
        originalName: "normal.mp3",
      },
    },
  ];
  return {
    searchQuery: "",
    setSearchQuery: vi.fn(),
    searchMode: "global",
    setSearchMode: vi.fn(),
    searchSort: { field: "relevance", dir: "desc" },
    setSearchSort: vi.fn(),
    searchStatus: "success",
    searchLoading: false,
    currentPage: 1,
    setCurrentPage: vi.fn(),
    totalPages: 1,
    currentItems: items,
    filteredItems: items,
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

function makeProps(overrides: Record<string, unknown> = {}) {
  return {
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
    currentFolderId: SOURCE3_ROOT_ID,
    onRefresh: vi.fn(),
    currentTrack: null,
    sortOption: "name",
    onSortChange: vi.fn(),
    onCommitRoots: vi.fn(() => Promise.resolve(true)),
    ...overrides,
  };
}

beforeEach(async () => {
  vi.clearAllMocks();
  useLiveQueryMock.mockReset();
  useLiveQueryMock.mockReturnValue(undefined);
  localStorage.clear();
  useDriveExplorerMock.mockReset();
  await Dexie.delete(DB_NAME).catch(() => undefined);
  act(() => {
    useAuthStore.setState({ activeAccountId: ACCOUNT });
    useDriveStore.setState({ rootFolders: [] });
  });
});

afterEach(async () => {
  cleanup();
  localStorage.clear();
  await Dexie.delete(DB_NAME).catch(() => undefined);
  act(() => {
    useAuthStore.setState({ activeAccountId: null });
    useDriveStore.setState({ rootFolders: [] });
  });
});

describe("MainContent Video source 3 online search", () => {
  it("renders loading/results and clicking a show opens its folder and caches summary", async () => {
    setHhpandaGateEnabled(true);
    const show = {
      id: SHOW_ID,
      title: "Dragon Ball",
      hasCover: false,
    };
    mockedInvoke.mockResolvedValue([show]);
    const setSearchQuery = vi.fn();
    useDriveExplorerMock.mockReturnValue(
      makeExplorerState({
        searchQuery: "dragon",
        hasSearchQuery: true,
        setSearchQuery,
      }),
    );
    const props = makeProps();
    render(<MainContent {...props} />);
    const section = await screen.findByTestId("source3-search-section");
    expect(section.getAttribute("aria-label")).toBe(en.source3.search.heading);
    expect(screen.queryByText(en.source3.search.heading)).toBeNull();
    const row = await screen.findByTestId("source3-search-row");
    expect(row.getAttribute("data-source3-slug")).toBe(SHOW_ID);
    expect(mockedInvoke).toHaveBeenCalledWith(SOURCE3_SEARCH_SHOWS_COMMAND, {
      query: "dragon",
    });
    fireEvent.click(row);
    expect(setSearchQuery).toHaveBeenCalledWith("");
    expect(props.onOpenFolder).toHaveBeenCalledWith(
      source3ShowFolderId(SHOW_ID),
      "Dragon Ball",
      SOURCE3_ROOT_ID,
    );
    await waitFor(async () => {
      const stored = await db.source3Shows.get([ACCOUNT, SHOW_ID]);
      expect(stored).toMatchObject({ slug: SHOW_ID, title: "Dragon Ball" });
    });
    expect(
      await db.source3Sync.get([ACCOUNT, `show:${SHOW_ID}`]),
    ).toBeUndefined();
  });

  it("does not search while browsing a non-source3 folder", async () => {
    setHhpandaGateEnabled(true);
    mockedInvoke.mockResolvedValue([
      { id: SHOW_ID, title: "Should Not Show", hasCover: false },
    ]);
    useDriveExplorerMock.mockReturnValue(
      makeExplorerState({ searchQuery: "dragon", hasSearchQuery: true }),
    );
    render(<MainContent {...makeProps({ currentFolderId: ROOT_ID })} />);
    await new Promise((resolve) => setTimeout(resolve, 350));
    expect(
      mockedInvoke.mock.calls.filter(
        ([command]) => command === SOURCE3_SEARCH_SHOWS_COMMAND,
      ),
    ).toEqual([]);
    expect(screen.queryByTestId("source3-search-section")).toBeNull();
  });
});
