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
import { db, type StpShowRow } from "../../../db/db";
import { DB_NAME } from "../../../db/dbTestUtils";
import { useDriveStore } from "../../../store/driveStore";
import { useAuthStore } from "../../../store/authStore";
import { captureError } from "../../../utils/errorLog";
import { setHhpandaGateEnabled } from "../../../utils/hhpandaGate";
import { STP_ROOT_ID, stpShowFolderId } from "../../../utils/sieutamphimRoot";
import type { StpShowSummary } from "../../../utils/sieutamphimApi";
import { STP_SEARCH_SHOWS_COMMAND } from "../../../utils/sieutamphimApi";
import { stpCoverUrl } from "../../../utils/sieutamphimCovers";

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
const mockedCaptureError = vi.mocked(captureError);
const ACCOUNT = "me@example.com";
const ROOT_ID = "root-folder-id";

function searchInvokeCalls(): unknown[][] {
  return mockedInvoke.mock.calls.filter(
    ([command]) => command === STP_SEARCH_SHOWS_COMMAND,
  );
}

function opaqueId(label: string): string {
  let a = 2166136261;
  let b = 3735928559;
  for (let i = 0; i < label.length; i += 1) {
    a = Math.imul(a ^ label.charCodeAt(i), 16777619) >>> 0;
    b = Math.imul(b ^ label.charCodeAt(i), 223092871) >>> 0;
  }
  return (
    "vs2_" + (a.toString(16) + b.toString(16)).padStart(24, "0").slice(-24)
  );
}
function show(slug: string, title = slug): StpShowSummary {
  return {
    slug: opaqueId(slug),
    title,
    hasCover: false,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function useRealLiveQuery(): Promise<void> {
  const actual =
    await vi.importActual<typeof import("dexie-react-hooks")>(
      "dexie-react-hooks",
    );
  useLiveQueryMock.mockImplementation((...args: unknown[]) =>
    (actual.useLiveQuery as (...a: unknown[]) => unknown)(...args),
  );
}

async function seedCachedShow(
  overrides: Partial<StpShowRow> & Pick<StpShowRow, "slug" | "title">,
): Promise<void> {
  const { slug, title, ...rest } = overrides;
  await db.stpShows.put({
    accountId: ACCOUNT,
    slug,
    title,
    updatedAt: 1,
    ...rest,
  });
}

function makeNormalItems(): DriveItem[] {
  return [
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
        size: 100,
        originalName: "normal.mp3",
      },
    },
  ];
}

function makeExplorerState(overrides: Record<string, unknown> = {}) {
  return {
    searchQuery: "",
    setSearchQuery: vi.fn(),
    searchMode: "global" as "global" | "recursive" | "folder",
    setSearchMode: vi.fn(),
    searchSort: { field: "relevance", dir: "desc" },
    setSearchSort: vi.fn(),
    searchStatus: "success",
    searchLoading: false,
    currentPage: 1,
    setCurrentPage: vi.fn(),
    totalPages: 1,
    currentItems: makeNormalItems(),
    filteredItems: makeNormalItems(),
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
    currentFolderId: STP_ROOT_ID,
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

describe("MainContent SieuTamPhim online search", () => {
  it("shows loading then renders shows in server order while keeping local results", async () => {
    setHhpandaGateEnabled(true);
    const pending = deferred<StpShowSummary[]>();
    mockedInvoke.mockReturnValue(pending.promise);
    useDriveExplorerMock.mockReturnValue(
      makeExplorerState({
        searchQuery: "  conan  ",
        hasSearchQuery: true,
      }),
    );
    render(<MainContent {...makeProps()} />);

    expect(
      screen.getByRole("status", { name: en.drive.searching }),
    ).toBeTruthy();
    expect(screen.queryByTestId("stp-search-section")).toBeNull();
    expect(screen.queryByTestId("stp-search-loading")).toBeNull();

    await waitFor(() => {
      expect(mockedInvoke).toHaveBeenCalledWith(STP_SEARCH_SHOWS_COMMAND, {
        query: "conan",
      });
    });
    await act(async () => {
      pending.resolve([show("b-show", "Conan B"), show("a-show", "Conan A")]);
      await Promise.resolve();
    });

    const rows = await screen.findAllByTestId("stp-search-row");
    expect(
      screen.getByTestId("stp-search-section").getAttribute("aria-label"),
    ).toBe(en.stp.search.heading);
    expect(screen.queryByText(en.stp.search.heading)).toBeNull();
    expect(rows.map((row) => row.getAttribute("data-stp-slug"))).toEqual([
      opaqueId("b-show"),
      opaqueId("a-show"),
    ]);
    expect(rows[0]?.textContent).toContain("Conan B");
    expect(rows[1]?.textContent).toContain("Conan A");
    expect(screen.getByTestId("song-card").getAttribute("data-item-id")).toBe(
      "normal-1",
    );
  });

  it("clicking an online show opens its virtual folder, closes search and upserts the summary", async () => {
    setHhpandaGateEnabled(true);
    mockedInvoke.mockResolvedValue([show("conan", "Thám Tử Conan")]);
    const setSearchQuery = vi.fn();
    useDriveExplorerMock.mockReturnValue(
      makeExplorerState({
        searchQuery: "conan",
        hasSearchQuery: true,
        setSearchQuery,
      }),
    );
    const props = makeProps();
    render(<MainContent {...props} />);

    const row = await screen.findByTestId("stp-search-row");
    fireEvent.click(row);

    expect(setSearchQuery).toHaveBeenCalledWith("");
    expect(props.onOpenFolder).toHaveBeenCalledWith(
      stpShowFolderId(opaqueId("conan")),
      "Thám Tử Conan",
      STP_ROOT_ID,
    );
    await waitFor(async () => {
      const stored = await db.stpShows.get([ACCOUNT, opaqueId("conan")]);
      expect(stored).toMatchObject({
        slug: opaqueId("conan"),
        title: "Thám Tử Conan",
      });
      expect(stored?.updatedAt).toBeGreaterThan(0);
    });
    // Show scope stays unsynced so opening the folder triggers fetch_show.
    expect(
      await db.stpSync.get([ACCOUNT, `show:${opaqueId("conan")}`]),
    ).toBeUndefined();
  });

  it("renders STP results even when local search has no hits and hides the empty notice", async () => {
    setHhpandaGateEnabled(true);
    mockedInvoke.mockResolvedValue([show("only-online", "Only Online")]);
    useDriveExplorerMock.mockReturnValue(
      makeExplorerState({
        searchQuery: "only",
        hasSearchQuery: true,
        currentItems: [],
        filteredItems: [],
      }),
    );
    render(<MainContent {...makeProps()} />);

    expect(await screen.findByText("Only Online")).toBeTruthy();
    expect(screen.queryByText(en.drive.no_search_results)).toBeNull();
  });

  it("renders nothing for STP and shows the app empty state when STP returns no shows", async () => {
    setHhpandaGateEnabled(true);
    mockedInvoke.mockResolvedValue([]);
    useDriveExplorerMock.mockReturnValue(
      makeExplorerState({
        searchQuery: "zzzz",
        hasSearchQuery: true,
        currentItems: [],
        filteredItems: [],
      }),
    );
    render(<MainContent {...makeProps()} />);

    expect(await screen.findByText(en.drive.no_search_results)).toBeTruthy();
    expect(screen.queryByTestId("stp-search-section")).toBeNull();
    expect(screen.queryByText(en.stp.search.heading)).toBeNull();
    expect(screen.queryByText(en.stp.search.empty)).toBeNull();
  });

  it("still shows online STP results while inside a show folder", async () => {
    setHhpandaGateEnabled(true);
    mockedInvoke.mockResolvedValue([show("other-show", "Other Show")]);
    useDriveExplorerMock.mockReturnValue(
      makeExplorerState({
        searchQuery: "other",
        hasSearchQuery: true,
        currentFolderId: stpShowFolderId("conan"),
      }),
    );
    render(
      <MainContent
        {...makeProps({
          currentFolderId: stpShowFolderId("conan"),
          currentFolderName: "Thám Tử Conan",
        })}
      />,
    );

    expect(await screen.findByText("Other Show")).toBeTruthy();
    expect(mockedInvoke).toHaveBeenCalledWith(STP_SEARCH_SHOWS_COMMAND, {
      query: "other",
    });
  });

  it("does not search or render STP results while browsing a non-STP folder", async () => {
    setHhpandaGateEnabled(true);
    await useRealLiveQuery();
    await seedCachedShow({ slug: "conan", title: "Thám Tử Conan" });
    mockedInvoke.mockResolvedValue([show("online-hit", "Online Hit")]);
    useDriveExplorerMock.mockReturnValue(
      makeExplorerState({ searchQuery: "conan", hasSearchQuery: true }),
    );
    render(<MainContent {...makeProps({ currentFolderId: ROOT_ID })} />);

    await new Promise((resolve) => setTimeout(resolve, 350));
    expect(searchInvokeCalls()).toEqual([]);
    expect(screen.queryByTestId("stp-search-section")).toBeNull();
    expect(screen.queryByText("Online Hit")).toBeNull();
    expect(screen.queryByText("Thám Tử Conan")).toBeNull();
    expect(screen.getByTestId("song-card")).toBeTruthy();
  });

  it("clears the section on leaving STP, ignores a late response, and searches again on return", async () => {
    setHhpandaGateEnabled(true);
    const first = deferred<StpShowSummary[]>();
    const second = deferred<StpShowSummary[]>();
    let searchCalls = 0;
    mockedInvoke.mockImplementation((command: string) => {
      if (command === STP_SEARCH_SHOWS_COMMAND) {
        searchCalls += 1;
        return searchCalls === 1 ? first.promise : second.promise;
      }
      return Promise.resolve(undefined);
    });
    useDriveExplorerMock.mockReturnValue(
      makeExplorerState({ searchQuery: "conan", hasSearchQuery: true }),
    );
    const scrollToStub = vi.fn();
    Object.defineProperty(HTMLElement.prototype, "scrollTo", {
      configurable: true,
      writable: true,
      value: scrollToStub,
    });
    try {
      const view = render(
        <MainContent {...makeProps({ currentFolderId: STP_ROOT_ID })} />,
      );
      await waitFor(() => {
        expect(searchInvokeCalls()).toHaveLength(1);
      });
      expect(screen.queryByTestId("stp-search-section")).toBeNull();
      expect(
        screen.getByRole("status", { name: en.drive.searching }),
      ).toBeTruthy();

      view.rerender(
        <MainContent {...makeProps({ currentFolderId: ROOT_ID })} />,
      );
      await waitFor(() => {
        expect(screen.queryByTestId("stp-search-section")).toBeNull();
      });

      await act(async () => {
        first.resolve([show("late-show", "Late Show")]);
        await Promise.resolve();
      });
      expect(screen.queryByTestId("stp-search-section")).toBeNull();
      expect(screen.queryByText("Late Show")).toBeNull();
      expect(searchInvokeCalls()).toHaveLength(1);

      view.rerender(
        <MainContent {...makeProps({ currentFolderId: STP_ROOT_ID })} />,
      );
      await waitFor(() => {
        expect(searchInvokeCalls()).toHaveLength(2);
      });
      await act(async () => {
        second.resolve([show("back-show", "Conan Back Show")]);
        await Promise.resolve();
      });
      expect(await screen.findByText("Conan Back Show")).toBeTruthy();
    } finally {
      const proto = HTMLElement.prototype as unknown as { scrollTo?: unknown };
      delete proto.scrollTo;
    }
  });

  it("shows a light error on command failure without breaking local results", async () => {
    setHhpandaGateEnabled(true);
    mockedInvoke.mockRejectedValue("search_failed: HTTP 500");
    useDriveExplorerMock.mockReturnValue(
      makeExplorerState({ searchQuery: "conan", hasSearchQuery: true }),
    );
    render(<MainContent {...makeProps()} />);

    expect(await screen.findByText(en.stp.search.error)).toBeTruthy();
    expect(screen.getByTestId("song-card")).toBeTruthy();
    expect(mockedCaptureError).toHaveBeenCalledWith(
      expect.objectContaining({
        level: "warn",
        source: "video-source-2",
        message: "video-source-2-search-shows-failed:command",
      }),
    );
  });

  it("does not invoke or render anything while the gate is off", async () => {
    useDriveExplorerMock.mockReturnValue(
      makeExplorerState({ searchQuery: "conan", hasSearchQuery: true }),
    );
    render(<MainContent {...makeProps()} />);

    await new Promise((resolve) => setTimeout(resolve, 350));
    expect(searchInvokeCalls()).toEqual([]);
    expect(screen.queryByTestId("stp-search-section")).toBeNull();
    expect(screen.getByTestId("song-card")).toBeTruthy();
  });

  it("clears the section when the gate is turned off at runtime", async () => {
    setHhpandaGateEnabled(true);
    mockedInvoke.mockResolvedValue([show("a-show", "Conan A Show")]);
    useDriveExplorerMock.mockReturnValue(
      makeExplorerState({ searchQuery: "conan", hasSearchQuery: true }),
    );
    render(<MainContent {...makeProps()} />);
    expect(await screen.findByText("Conan A Show")).toBeTruthy();
    expect(searchInvokeCalls()).toHaveLength(1);

    act(() => {
      setHhpandaGateEnabled(false);
    });
    await waitFor(() => {
      expect(screen.queryByTestId("stp-search-section")).toBeNull();
    });
    expect(screen.queryByText("Conan A Show")).toBeNull();
    expect(searchInvokeCalls()).toHaveLength(1);
  });

  it("serves cached local matches without online search and click still upserts + opens the show", async () => {
    setHhpandaGateEnabled(true);
    await useRealLiveQuery();
    const coverPath = "C:\\data\\stp-covers\\conan.webp";
    await seedCachedShow({
      slug: "conan",
      title: "Thám Tử Conan",
      coverPath,
    });
    const setSearchQuery = vi.fn();
    useDriveExplorerMock.mockReturnValue(
      makeExplorerState({
        searchQuery: "conan",
        hasSearchQuery: true,
        setSearchQuery,
      }),
    );
    const props = makeProps();
    render(<MainContent {...props} />);

    const row = await screen.findByTestId("stp-search-row");
    expect(row.getAttribute("data-stp-slug")).toBe("conan");
    expect(row.textContent).toContain("Thám Tử Conan");
    expect(screen.getByTestId("stp-search-cover").getAttribute("src")).toBe(
      stpCoverUrl(coverPath),
    );
    await new Promise((resolve) => setTimeout(resolve, 350));
    expect(searchInvokeCalls()).toEqual([]);

    fireEvent.click(row);
    expect(setSearchQuery).toHaveBeenCalledWith("");
    expect(props.onOpenFolder).toHaveBeenCalledWith(
      stpShowFolderId("conan"),
      "Thám Tử Conan",
      STP_ROOT_ID,
    );
    await waitFor(async () => {
      const stored = await db.stpShows.get([ACCOUNT, "conan"]);
      expect(stored).toMatchObject({
        slug: "conan",
        title: "Thám Tử Conan",
        coverPath,
      });
      expect(stored?.updatedAt).toBeGreaterThan(1);
    });
    expect(await db.stpSync.get([ACCOUNT, "show:conan"])).toBeUndefined();
  });
});
