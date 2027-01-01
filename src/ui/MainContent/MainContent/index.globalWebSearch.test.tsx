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
  within,
} from "@testing-library/react";
import { invoke } from "@tauri-apps/api/core";
import en from "../../../locales/en/translation.json";
import { MainContent } from "./index";
import type { DriveItem } from "../../../types";
import { DB_NAME } from "../../../db/dbTestUtils";
import { useDriveStore } from "../../../store/driveStore";
import { useAuthStore } from "../../../store/authStore";
import { VIRTUAL_ROOT_ID } from "../../../utils/driveConstants";
import { setHhpandaGateEnabled } from "../../../utils/hhpandaGate";
import {
  HHPANDA_ROOT_ID,
  hhpandaShowFolderId,
} from "../../../utils/hhpandaRoot";
import { HHPANDA_SEARCH_SHOWS_COMMAND } from "../../../utils/hhpandaApi";
import { STP_ROOT_ID, stpShowFolderId } from "../../../utils/sieutamphimRoot";
import { STP_SEARCH_SHOWS_COMMAND } from "../../../utils/sieutamphimApi";
import {
  SOURCE3_ROOT_ID,
  source3ShowFolderId,
} from "../../../utils/source3Root";
import { SOURCE3_SEARCH_SHOWS_COMMAND } from "../../../utils/source3Api";

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(),
  isTauri: () => false,
}));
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
      if (typeof acc === "object" && acc !== null) {
        acc = (acc as Record<string, unknown>)[part];
      } else {
        return undefined;
      }
    }
    return typeof acc === "string" ? acc : undefined;
  };
  return {
    useTranslation: () => ({ t: (key: string) => resolveKey(key) ?? key }),
    initReactI18next: { type: "3rdParty", init: () => {} },
  };
});

const { useLiveQueryMock } = vi.hoisted(() => ({
  useLiveQueryMock: vi.fn(),
}));
vi.mock("dexie-react-hooks", () => ({
  useLiveQuery: useLiveQueryMock,
}));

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
const HHPANDA_ID = "vs1_1234567890abcdef12345678";
const STP_ID = "vs2_1234567890abcdef12345678";
const SOURCE3_ID = "vs3_1234567890abcdef12345678";
const QUERY = "dragon";

function makeExplorerState(overrides: Record<string, unknown> = {}) {
  return {
    searchQuery: QUERY,
    setSearchQuery: vi.fn(),
    searchMode: "global",
    setSearchMode: vi.fn(),
    searchSort: { field: "relevance", dir: "desc" },
    setSearchSort: vi.fn(),
    searchStatus: "success",
    searchLoading: false,
    hasSearchQuery: true,
    currentPage: 1,
    setCurrentPage: vi.fn(),
    totalPages: 1,
    currentItems: [],
    filteredItems: [],
    isSelectionMode: false,
    setIsSelectionMode: vi.fn(),
    selectedIds: new Set<string>(),
    setSelectedIds: vi.fn(),
    isCreatingFolder: false,
    isBulkOperating: false,
    handleCreateFolder: vi.fn(),
    handleBulkDelete: vi.fn(),
    handleBulkMove: vi.fn(),
    isVirtualRoot: true,
    retrySearch: vi.fn(),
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
    currentFolderName: "Root Folders",
    onBreadcrumbClick: vi.fn(),
    token: "tok",
    currentFolderId: VIRTUAL_ROOT_ID,
    onRefresh: vi.fn(),
    currentTrack: null,
    sortOption: "name",
    onSortChange: vi.fn(),
    onCommitRoots: vi.fn(() => Promise.resolve(true)),
    ...overrides,
  };
}

function resolveForCommand(command: string): Promise<unknown> {
  if (command === HHPANDA_SEARCH_SHOWS_COMMAND) {
    return Promise.resolve([
      { id: HHPANDA_ID, title: "Dragon Ball HHPanda", hasCover: false },
    ]);
  }
  if (command === STP_SEARCH_SHOWS_COMMAND) {
    return Promise.resolve([
      { id: STP_ID, title: "Dragon Ball STP", hasCover: false },
    ]);
  }
  if (command === SOURCE3_SEARCH_SHOWS_COMMAND) {
    return Promise.resolve([
      { id: SOURCE3_ID, title: "Dragon Ball Rophim", hasCover: false },
    ]);
  }
  return Promise.resolve(undefined);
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
  setHhpandaGateEnabled(true);
  mockedInvoke.mockImplementation(resolveForCommand);
});

afterEach(async () => {
  cleanup();
  localStorage.clear();
  await Dexie.delete(DB_NAME).catch(() => undefined);
  act(() => {
    useAuthStore.setState({ activeAccountId: null });
    useDriveStore.setState({ rootFolders: [] });
  });
  setHhpandaGateEnabled(false);
});

describe("MainContent global web search at Root Folders", () => {
  it("shows one searching indicator with skeleton rows, then all three web result sets in fixed order with source badges", async () => {
    const pending: Array<() => void> = [];
    mockedInvoke.mockImplementation(
      (command: string) =>
        new Promise((resolve) => {
          if (
            command === HHPANDA_SEARCH_SHOWS_COMMAND ||
            command === STP_SEARCH_SHOWS_COMMAND ||
            command === SOURCE3_SEARCH_SHOWS_COMMAND
          ) {
            pending.push(() => {
              resolve(resolveForCommand(command));
            });
          }
        }),
    );
    useDriveExplorerMock.mockReturnValue(makeExplorerState());
    const props = makeProps();
    const { container } = render(<MainContent {...props} />);

    expect(
      screen.getByRole("status", { name: en.drive.searching }),
    ).toBeTruthy();
    expect(container.querySelectorAll(".animate-spin")).toHaveLength(1);
    expect(screen.queryByText(en.drive.no_search_results)).toBeNull();
    await waitFor(() => {
      expect(screen.getAllByTestId("skeleton-row").length).toBeGreaterThan(0);
    });

    await waitFor(() => {
      expect(pending).toHaveLength(3);
    });
    await act(async () => {
      for (const resolve of pending) resolve();
      await Promise.resolve();
    });

    const hhpandaRow = await screen.findByTestId("hhpanda-search-row");
    const stpRow = screen.getByTestId("stp-search-row");
    const source3Row = screen.getByTestId("source3-search-row");
    expect(
      hhpandaRow.compareDocumentPosition(stpRow) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(
      stpRow.compareDocumentPosition(source3Row) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();

    const badgeOf = (row: HTMLElement) =>
      within(row).getByTestId("web-source-badge");
    expect(badgeOf(hhpandaRow).textContent).toBe(en.drive.source_hhpanda);
    expect(badgeOf(hhpandaRow).className).toContain("bg-blue-500/10");
    expect(badgeOf(stpRow).textContent).toBe(en.drive.source_sieutamphim);
    expect(badgeOf(stpRow).className).toContain("bg-red-500/10");
    expect(badgeOf(source3Row).textContent).toBe(en.drive.source_source3);
    expect(badgeOf(source3Row).className).toContain("bg-amber-500/15");

    expect(
      screen.queryByRole("status", { name: en.drive.searching }),
    ).toBeNull();
    expect(container.querySelectorAll(".animate-spin")).toHaveLength(0);

    // Global click opens the clicked web's show folder; context menu keeps
    // Skip segments + Pin from Slice 2.2.
    fireEvent.click(stpRow);
    expect(props.onOpenFolder).toHaveBeenCalledWith(
      stpShowFolderId(STP_ID),
      "Dragon Ball STP",
      STP_ROOT_ID,
    );

    fireEvent.contextMenu(hhpandaRow, { clientX: 12, clientY: 24 });
    const menu = await screen.findByRole("menu", undefined, { timeout: 5000 });
    expect(
      within(menu).getByRole("menuitem", { name: "Skip segments…" }),
    ).toBeTruthy();
    expect(
      within(menu).getByRole("menuitem", { name: "Pin to top" }),
    ).toBeTruthy();
  });

  it("clicking each web result opens that web's show folder and clears the search", async () => {
    const setSearchQuery = vi.fn();
    useDriveExplorerMock.mockReturnValue(makeExplorerState({ setSearchQuery }));
    const props = makeProps();
    render(<MainContent {...props} />);

    const hhpandaRow = await screen.findByTestId("hhpanda-search-row");
    fireEvent.click(hhpandaRow);
    expect(props.onOpenFolder).toHaveBeenCalledWith(
      hhpandaShowFolderId(HHPANDA_ID),
      "Dragon Ball HHPanda",
      HHPANDA_ROOT_ID,
    );
    fireEvent.click(screen.getByTestId("source3-search-row"));
    expect(props.onOpenFolder).toHaveBeenCalledWith(
      source3ShowFolderId(SOURCE3_ID),
      "Dragon Ball Rophim",
      SOURCE3_ROOT_ID,
    );
    expect(setSearchQuery).toHaveBeenCalledWith("");
  });

  it("hides a failed web's error box when other webs returned hits", async () => {
    mockedInvoke.mockImplementation((command: string) => {
      if (command === HHPANDA_SEARCH_SHOWS_COMMAND) {
        return Promise.reject(new Error("hhpanda down"));
      }
      return resolveForCommand(command);
    });
    useDriveExplorerMock.mockReturnValue(makeExplorerState());
    render(<MainContent {...makeProps()} />);

    expect(await screen.findByTestId("stp-search-row")).toBeTruthy();
    expect(await screen.findByTestId("source3-search-row")).toBeTruthy();
    expect(screen.queryByTestId("hhpanda-search-error")).toBeNull();
    expect(screen.queryByTestId("web-search-error")).toBeNull();
    expect(screen.queryByTestId("hhpanda-search-section")).toBeNull();
  });

  it("hides the failed web's error box when the primary search returned hits", async () => {
    const primaryItem: DriveItem = {
      id: "drive-hit",
      title: "Dragon Song",
      isFolder: false,
      trackInfo: {
        id: "drive-hit",
        title: "Dragon Song",
        artist: "",
        streamUrl: "",
        size: 100,
        originalName: "dragon.mp3",
      },
    };
    mockedInvoke.mockImplementation((command: string) => {
      if (command === HHPANDA_SEARCH_SHOWS_COMMAND) {
        return Promise.reject(new Error("hhpanda down"));
      }
      if (
        command === STP_SEARCH_SHOWS_COMMAND ||
        command === SOURCE3_SEARCH_SHOWS_COMMAND
      ) {
        return Promise.resolve([]);
      }
      return Promise.resolve(undefined);
    });
    useDriveExplorerMock.mockReturnValue(
      makeExplorerState({
        currentItems: [primaryItem],
        filteredItems: [primaryItem],
      }),
    );
    render(<MainContent {...makeProps()} />);

    expect(await screen.findByTestId("song-card")).toBeTruthy();
    await waitFor(
      () => {
        expect(mockedInvoke).toHaveBeenCalledWith(
          HHPANDA_SEARCH_SHOWS_COMMAND,
          {
            query: QUERY,
          },
        );
      },
      { timeout: 2000 },
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(screen.queryByTestId("hhpanda-search-error")).toBeNull();
    expect(screen.queryByTestId("web-search-error")).toBeNull();
  });

  it("shows ONE shared error with Retry when every source failed and no results arrived", async () => {
    const retrySearch = vi.fn();
    mockedInvoke.mockImplementation((command: string) => {
      if (
        command === HHPANDA_SEARCH_SHOWS_COMMAND ||
        command === STP_SEARCH_SHOWS_COMMAND ||
        command === SOURCE3_SEARCH_SHOWS_COMMAND
      ) {
        return Promise.reject(new Error("search down"));
      }
      return Promise.resolve(undefined);
    });
    useDriveExplorerMock.mockReturnValue(makeExplorerState({ retrySearch }));
    render(<MainContent {...makeProps()} />);

    const errorBox = await screen.findByTestId(
      "web-search-error",
      {},
      { timeout: 2000 },
    );
    expect(errorBox.textContent).toContain(en.drive.search_error);
    expect(screen.queryByTestId("hhpanda-search-error")).toBeNull();
    expect(screen.queryByTestId("stp-search-error")).toBeNull();
    expect(screen.queryByTestId("source3-search-error")).toBeNull();
    const callsBefore = mockedInvoke.mock.calls.length;

    fireEvent.click(
      within(errorBox).getByRole("button", { name: en.common.retry }),
    );
    expect(retrySearch).toHaveBeenCalledTimes(1);
    await waitFor(
      () => {
        expect(mockedInvoke.mock.calls.length).toBeGreaterThanOrEqual(
          callsBefore + 3,
        );
      },
      { timeout: 2000 },
    );
  });
});
