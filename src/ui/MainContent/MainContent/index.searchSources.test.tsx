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
import { writeSearchSources } from "../../../utils/searchSources";
import { HHPANDA_SEARCH_SHOWS_COMMAND } from "../../../utils/hhpandaApi";
import { STP_SEARCH_SHOWS_COMMAND } from "../../../utils/sieutamphimApi";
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
const QUERY = "dragon";
const WEB_COMMANDS = [
  HHPANDA_SEARCH_SHOWS_COMMAND,
  STP_SEARCH_SHOWS_COMMAND,
  SOURCE3_SEARCH_SHOWS_COMMAND,
];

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

function webInvokeCalls(): unknown[][] {
  return mockedInvoke.mock.calls.filter(([command]) =>
    WEB_COMMANDS.includes(command),
  );
}

function waitReal(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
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
  mockedInvoke.mockResolvedValue([]);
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

describe("MainContent search source filtering", () => {
  it("shows a sources-empty hint with no indicator or no-results copy, and opens the shared settings panel", async () => {
    writeSearchSources({ web: false, drive: false, telegram: false });
    useDriveExplorerMock.mockReturnValue(
      makeExplorerState({ searchLoading: true, searchStatus: "pending" }),
    );
    const { container } = render(<MainContent {...makeProps()} />);

    const empty = screen.getByTestId("search-sources-empty");
    expect(within(empty).getByText(en.search.sources_empty)).toBeTruthy();
    expect(within(empty).getByText(en.search.sources_empty_hint)).toBeTruthy();
    expect(screen.queryByText(en.drive.no_search_results)).toBeNull();
    expect(
      screen.queryByRole("status", { name: en.drive.searching }),
    ).toBeNull();
    expect(container.querySelectorAll(".animate-spin")).toHaveLength(0);
    expect(webInvokeCalls()).toHaveLength(0);

    fireEvent.click(screen.getByTestId("search-sources-open-settings"));
    expect(
      screen.getByRole("dialog", { name: en.search.settings_title }),
    ).toBeTruthy();
    await act(async () => {
      await waitReal(350);
    });
    expect(webInvokeCalls()).toHaveLength(0);
  });

  it("does not run any web search when the Web source is off", async () => {
    writeSearchSources({ web: false, drive: true, telegram: false });
    useDriveExplorerMock.mockReturnValue(makeExplorerState());
    render(<MainContent {...makeProps()} />);

    await act(async () => {
      await waitReal(400);
    });
    expect(webInvokeCalls()).toHaveLength(0);
    expect(
      screen.queryByRole("status", { name: en.drive.searching }),
    ).toBeNull();
  });

  it("defaults to Web only: all three web searches run, settled empty shows no indicator even if the filtered-off local source reports loading", async () => {
    useDriveExplorerMock.mockReturnValue(
      makeExplorerState({ searchLoading: true, searchStatus: "pending" }),
    );
    const { container } = render(<MainContent {...makeProps()} />);

    await waitFor(
      () => {
        expect(webInvokeCalls()).toHaveLength(3);
      },
      { timeout: 2000 },
    );
    await act(async () => {
      await waitReal(50);
    });
    expect(
      screen.queryByRole("status", { name: en.drive.searching }),
    ).toBeNull();
    expect(container.querySelectorAll(".animate-spin")).toHaveLength(0);
  });

  it("lights the single indicator for an enabled local source even when the Web source is off", async () => {
    writeSearchSources({ web: false, drive: true, telegram: false });
    useDriveExplorerMock.mockReturnValue(
      makeExplorerState({ searchLoading: true, searchStatus: "pending" }),
    );
    const { container } = render(<MainContent {...makeProps()} />);

    expect(
      screen.getByRole("status", { name: en.drive.searching }),
    ).toBeTruthy();
    expect(container.querySelectorAll(".animate-spin")).toHaveLength(1);
    await act(async () => {
      await waitReal(350);
    });
    expect(webInvokeCalls()).toHaveLength(0);
  });
});
