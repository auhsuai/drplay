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
import { db, type HhpandaShowRow } from "../../../db/db";
import { DB_NAME } from "../../../db/dbTestUtils";
import { useDriveStore } from "../../../store/driveStore";
import { useAuthStore } from "../../../store/authStore";
import { captureError } from "../../../utils/errorLog";
import { setHhpandaGateEnabled } from "../../../utils/hhpandaGate";
import {
  HHPANDA_ROOT_ID,
  hhpandaShowFolderId,
} from "../../../utils/hhpandaRoot";
import type { HhpandaShowSummary } from "../../../utils/hhpandaApi";
import { HHPANDA_SEARCH_SHOWS_COMMAND } from "../../../utils/hhpandaApi";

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
    ([command]) => command === HHPANDA_SEARCH_SHOWS_COMMAND,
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
    "vs1_" + (a.toString(16) + b.toString(16)).padStart(24, "0").slice(-24)
  );
}
function show(slug: string, title = slug): HhpandaShowSummary {
  return {
    slug: opaqueId(slug),
    title,
    modified: "2026-10-04T17:09:34",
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
  overrides: Partial<HhpandaShowRow> & Pick<HhpandaShowRow, "slug" | "title">,
): Promise<void> {
  const { slug, title, ...rest } = overrides;
  await db.hhpandaShows.put({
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
    // HHPanda search only runs while browsing the HHPanda tree; tests that
    // exercise it start at the HHPanda root and override for other folders.
    currentFolderId: HHPANDA_ROOT_ID,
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

describe("MainContent HHPanda online search", () => {
  it("shows loading then renders shows in server order while keeping local results", async () => {
    setHhpandaGateEnabled(true);
    const pending = deferred<HhpandaShowSummary[]>();
    mockedInvoke.mockReturnValue(pending.promise);
    useDriveExplorerMock.mockReturnValue(
      makeExplorerState({
        searchQuery: "  tien nghich  ",
        hasSearchQuery: true,
      }),
    );
    render(<MainContent {...makeProps()} />);

    expect(
      screen.getByRole("status", { name: en.drive.searching }),
    ).toBeTruthy();
    expect(screen.queryByTestId("hhpanda-search-section")).toBeNull();
    expect(screen.queryByTestId("hhpanda-search-loading")).toBeNull();

    await waitFor(() => {
      expect(mockedInvoke).toHaveBeenCalledWith(HHPANDA_SEARCH_SHOWS_COMMAND, {
        query: "tien nghich",
      });
    });
    await act(async () => {
      pending.resolve([
        show("b-show", "Tien Nghich B"),
        show("a-show", "Tien Nghich A"),
      ]);
      await Promise.resolve();
    });

    const rows = await screen.findAllByTestId("hhpanda-search-row");
    expect(
      screen.getByTestId("hhpanda-search-section").getAttribute("aria-label"),
    ).toBe(en.hhpanda.search.heading);
    expect(screen.queryByText(en.hhpanda.search.heading)).toBeNull();
    expect(rows.map((row) => row.getAttribute("data-hhpanda-slug"))).toEqual([
      opaqueId("b-show"),
      opaqueId("a-show"),
    ]);
    expect(rows[0]?.textContent).toContain("Tien Nghich B");
    expect(rows[1]?.textContent).toContain("Tien Nghich A");
    expect(screen.getByTestId("song-card").getAttribute("data-item-id")).toBe(
      "normal-1",
    );
  });

  it("clicking a show opens its virtual folder, closes search and upserts the summary", async () => {
    setHhpandaGateEnabled(true);
    mockedInvoke.mockResolvedValue([
      {
        ...show("tien-nghich", "Tiên Nghịch"),
      },
    ]);
    const setSearchQuery = vi.fn();
    useDriveExplorerMock.mockReturnValue(
      makeExplorerState({
        searchQuery: "tien",
        hasSearchQuery: true,
        setSearchQuery,
      }),
    );
    const props = makeProps();
    render(<MainContent {...props} />);

    const row = await screen.findByTestId("hhpanda-search-row");
    fireEvent.click(row);

    expect(setSearchQuery).toHaveBeenCalledWith("");
    expect(props.onOpenFolder).toHaveBeenCalledWith(
      hhpandaShowFolderId(opaqueId("tien-nghich")),
      "Tiên Nghịch",
      HHPANDA_ROOT_ID,
    );

    await waitFor(async () => {
      const stored = await db.hhpandaShows.get([
        ACCOUNT,
        opaqueId("tien-nghich"),
      ]);
      expect(stored).toMatchObject({
        slug: opaqueId("tien-nghich"),
        title: "Tiên Nghịch",
        modified: "2026-10-04T17:09:34",
      });
      expect(stored?.updatedAt).toBeGreaterThan(0);
    });
    // Show scope stays unsynced so opening the folder triggers video_source_1_fetch_show.
    expect(
      await db.hhpandaSync.get([ACCOUNT, `show:${opaqueId("tien-nghich")}`]),
    ).toBeUndefined();
  });

  it("renders HHPanda results even when local search has no hits", async () => {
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

  it("still shows online HHPanda results while inside a show folder", async () => {
    setHhpandaGateEnabled(true);
    mockedInvoke.mockResolvedValue([show("other-show", "Other Show")]);
    useDriveExplorerMock.mockReturnValue(
      makeExplorerState({
        searchQuery: "other",
        hasSearchQuery: true,
        currentFolderId: hhpandaShowFolderId("tien-nghich"),
      }),
    );
    render(
      <MainContent
        {...makeProps({
          currentFolderId: hhpandaShowFolderId("tien-nghich"),
          currentFolderName: "Tiên Nghịch",
        })}
      />,
    );

    expect(await screen.findByText("Other Show")).toBeTruthy();
    expect(mockedInvoke).toHaveBeenCalledWith(HHPANDA_SEARCH_SHOWS_COMMAND, {
      query: "other",
    });
  });

  it("renders nothing for HHPanda and shows the app empty state when HHPanda returns no shows", async () => {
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
    expect(screen.queryByTestId("hhpanda-search-section")).toBeNull();
    expect(screen.queryByText(en.hhpanda.search.heading)).toBeNull();
    expect(screen.queryByText(en.hhpanda.search.empty)).toBeNull();
  });

  it("does not search or render HHPanda results while browsing a non-HHPanda folder", async () => {
    setHhpandaGateEnabled(true);
    await useRealLiveQuery();
    await seedCachedShow({ slug: "tien-nghich", title: "Tiên Nghịch" });
    mockedInvoke.mockResolvedValue([show("online-hit", "Online Hit")]);
    useDriveExplorerMock.mockReturnValue(
      makeExplorerState({ searchQuery: "tien", hasSearchQuery: true }),
    );
    render(<MainContent {...makeProps({ currentFolderId: ROOT_ID })} />);

    await new Promise((resolve) => setTimeout(resolve, 350));
    expect(searchInvokeCalls()).toEqual([]);
    expect(screen.queryByTestId("hhpanda-search-section")).toBeNull();
    expect(screen.queryByText("Online Hit")).toBeNull();
    expect(screen.queryByText("Tiên Nghịch")).toBeNull();
    expect(screen.getByTestId("song-card")).toBeTruthy();
  });

  it("clears the section on leaving HHPanda, ignores a late response, and searches again on return", async () => {
    setHhpandaGateEnabled(true);
    const first = deferred<HhpandaShowSummary[]>();
    const second = deferred<HhpandaShowSummary[]>();
    let searchCalls = 0;
    mockedInvoke.mockImplementation((command: string) => {
      if (command === HHPANDA_SEARCH_SHOWS_COMMAND) {
        searchCalls += 1;
        return searchCalls === 1 ? first.promise : second.promise;
      }
      return Promise.resolve(undefined);
    });
    useDriveExplorerMock.mockReturnValue(
      makeExplorerState({ searchQuery: "tien", hasSearchQuery: true }),
    );
    // jsdom ships no Element.scrollTo; useHighlightScroll calls it on a folder
    // change.
    const scrollToStub = vi.fn();
    Object.defineProperty(HTMLElement.prototype, "scrollTo", {
      configurable: true,
      writable: true,
      value: scrollToStub,
    });
    try {
      const view = render(
        <MainContent {...makeProps({ currentFolderId: HHPANDA_ROOT_ID })} />,
      );
      await waitFor(() => {
        expect(searchInvokeCalls()).toHaveLength(1);
      });
      expect(screen.queryByTestId("hhpanda-search-section")).toBeNull();
      expect(
        screen.getByRole("status", { name: en.drive.searching }),
      ).toBeTruthy();

      view.rerender(
        <MainContent {...makeProps({ currentFolderId: ROOT_ID })} />,
      );
      await waitFor(() => {
        expect(screen.queryByTestId("hhpanda-search-section")).toBeNull();
      });

      await act(async () => {
        first.resolve([show("late-show", "Late Show")]);
        await Promise.resolve();
      });
      expect(screen.queryByTestId("hhpanda-search-section")).toBeNull();
      expect(screen.queryByText("Late Show")).toBeNull();
      expect(searchInvokeCalls()).toHaveLength(1);

      view.rerender(
        <MainContent {...makeProps({ currentFolderId: HHPANDA_ROOT_ID })} />,
      );
      await waitFor(() => {
        expect(searchInvokeCalls()).toHaveLength(2);
      });
      await act(async () => {
        second.resolve([show("back-show", "Tien Back Show")]);
        await Promise.resolve();
      });
      expect(await screen.findByText("Tien Back Show")).toBeTruthy();
    } finally {
      const proto = HTMLElement.prototype as unknown as { scrollTo?: unknown };
      delete proto.scrollTo;
    }
  });

  it("shows a light error on command failure without breaking local results", async () => {
    setHhpandaGateEnabled(true);
    mockedInvoke.mockRejectedValue("search_failed: HTTP 500");
    useDriveExplorerMock.mockReturnValue(
      makeExplorerState({ searchQuery: "tien", hasSearchQuery: true }),
    );
    render(<MainContent {...makeProps()} />);

    expect(await screen.findByText(en.hhpanda.search.error)).toBeTruthy();
    expect(screen.getByTestId("song-card")).toBeTruthy();
    expect(mockedCaptureError).toHaveBeenCalledWith(
      expect.objectContaining({
        level: "warn",
        source: "hhpanda",
        message: "hhpanda-search-shows-failed:command",
      }),
    );
  });

  it("does not invoke or render anything while the gate is off", async () => {
    useDriveExplorerMock.mockReturnValue(
      makeExplorerState({ searchQuery: "tien", hasSearchQuery: true }),
    );
    render(<MainContent {...makeProps()} />);

    await new Promise((resolve) => setTimeout(resolve, 350));
    expect(searchInvokeCalls()).toEqual([]);
    expect(screen.queryByTestId("hhpanda-search-section")).toBeNull();
    expect(screen.getByTestId("song-card")).toBeTruthy();
  });

  it("clears the section when the gate is turned off at runtime", async () => {
    setHhpandaGateEnabled(true);
    mockedInvoke.mockResolvedValue([show("a-show", "Tien A Show")]);
    useDriveExplorerMock.mockReturnValue(
      makeExplorerState({ searchQuery: "tien", hasSearchQuery: true }),
    );
    render(<MainContent {...makeProps()} />);
    expect(await screen.findByText("Tien A Show")).toBeTruthy();
    expect(searchInvokeCalls()).toHaveLength(1);

    act(() => {
      setHhpandaGateEnabled(false);
    });
    await waitFor(() => {
      expect(screen.queryByTestId("hhpanda-search-section")).toBeNull();
    });
    expect(screen.queryByText("Tien A Show")).toBeNull();
    expect(searchInvokeCalls()).toHaveLength(1);
  });

  it("serves cached local matches without online search and click still upserts + opens the show", async () => {
    setHhpandaGateEnabled(true);
    await useRealLiveQuery();
    await seedCachedShow({
      slug: "tien-nghich",
      title: "Tiên Nghịch",
      modified: "2026-10-04T17:09:34",
    });
    const setSearchQuery = vi.fn();
    useDriveExplorerMock.mockReturnValue(
      makeExplorerState({
        searchQuery: "tien",
        hasSearchQuery: true,
        setSearchQuery,
      }),
    );
    const props = makeProps();
    render(<MainContent {...props} />);

    const row = await screen.findByTestId("hhpanda-search-row");
    expect(row.getAttribute("data-hhpanda-slug")).toBe("tien-nghich");
    expect(row.textContent).toContain("Tiên Nghịch");
    await new Promise((resolve) => setTimeout(resolve, 350));
    expect(searchInvokeCalls()).toEqual([]);

    fireEvent.click(row);
    expect(setSearchQuery).toHaveBeenCalledWith("");
    expect(props.onOpenFolder).toHaveBeenCalledWith(
      hhpandaShowFolderId("tien-nghich"),
      "Tiên Nghịch",
      HHPANDA_ROOT_ID,
    );
    await waitFor(async () => {
      const stored = await db.hhpandaShows.get([ACCOUNT, "tien-nghich"]);
      expect(stored).toMatchObject({
        slug: "tien-nghich",
        title: "Tiên Nghịch",
        modified: "2026-10-04T17:09:34",
      });
      expect(stored?.updatedAt).toBeGreaterThan(1);
    });
    expect(
      await db.hhpandaSync.get([ACCOUNT, "show:tien-nghich"]),
    ).toBeUndefined();
  });
});
