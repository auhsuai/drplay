// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import en from "../../../locales/en/translation.json";
import { MainContent } from "./index";
import type { DriveItem } from "../../../types";
import { useDriveStore } from "../../../store/driveStore";
import type { OmniboxOutcome } from "../../../omnibox/resolveOmnibox";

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

vi.mock("dexie-react-hooks", () => ({
  useLiveQuery: () => undefined,
}));

vi.mock("../../../db/db", () => ({
  db: {
    files: { toArray: vi.fn(), get: vi.fn() },
    telegramTracks: { get: vi.fn() },
    telegramTopics: { get: vi.fn() },
  },
}));

vi.mock("../../../utils/streamPrefetcher", () => ({
  prefetchVisibleTracks: vi.fn(),
  clearPrefetchedStreams: vi.fn(),
}));

vi.mock("../../../utils/normalizeText", () => ({
  normalizeText: (s: string) => s.toLowerCase(),
}));

const resolverMock = vi.hoisted(() => ({ resolve: vi.fn() }));
vi.mock("../../../omnibox/resolveOmnibox", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../../omnibox/resolveOmnibox")>();
  return {
    ...actual,
    resolveOmniboxCandidate: resolverMock.resolve,
  };
});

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

const VALID_ID = "1AbCdEfGhIjKlMnOpQrStUvWxYz012345";
const ROOT_ID = "root-folder-id";
const EXISTING_ROOT = { id: ROOT_ID, name: "Music", source: "google" as const };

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
    currentFolderId: ROOT_ID,
    onRefresh: vi.fn(),
    currentTrack: null,
    sortOption: "name",
    onSortChange: vi.fn(),
    onCommitRoots: vi.fn(() => Promise.resolve(true)),
    ...overrides,
  };
}

const folderTarget = {
  kind: "drive-folder" as const,
  id: "folder-123456789012345678901234",
  name: "Album Folder",
  parentId: ROOT_ID,
  inRoot: true,
  shared: false,
  rootId: ROOT_ID,
  rootSource: "google" as const,
};

const fileTarget = {
  kind: "drive-file" as const,
  id: "file-12345678901234567890123456",
  name: "Direct Song.mp3",
  mimeType: "audio/mpeg",
  parentId: ROOT_ID,
  size: 4321,
  modifiedTime: "2026-02-03T04:05:06.000Z",
  capabilities: { canDownload: true },
  inRoot: true,
  shared: false,
  rootId: ROOT_ID,
  rootSource: "google" as const,
};

beforeEach(() => {
  resolverMock.resolve.mockReset();
  useDriveExplorerMock.mockReset();
  useDriveStore.setState({ rootFolders: [EXISTING_ROOT] });
});

afterEach(() => {
  cleanup();
  useDriveStore.setState({ rootFolders: [] });
});

describe("MainContent omnibox", () => {
  it("renders the short placeholder", () => {
    useDriveExplorerMock.mockReturnValue(makeExplorerState());
    render(<MainContent {...makeProps()} />);
    expect(screen.getByPlaceholderText(en.omnibox.placeholder)).toBeTruthy();
  });

  it("does not resolve normal search words and never auto-navigates", async () => {
    useDriveExplorerMock.mockReturnValue(
      makeExplorerState({ searchQuery: "song" }),
    );
    const props = makeProps();
    render(<MainContent {...props} />);
    await new Promise((resolve) => setTimeout(resolve, 220));
    expect(resolverMock.resolve).not.toHaveBeenCalled();
    expect(props.onOpenFolder).not.toHaveBeenCalled();
  });

  it("pins a resolved folder row above normal search results and opens on click", async () => {
    resolverMock.resolve.mockResolvedValue({
      kind: "resolved",
      target: folderTarget,
    } satisfies OmniboxOutcome);
    useDriveExplorerMock.mockReturnValue(
      makeExplorerState({
        searchQuery:
          "https://drive.google.com/drive/folders/folder-123456789012345678901234",
      }),
    );
    const props = makeProps();
    const { container } = render(<MainContent {...props} />);

    const row = await screen.findByTestId("omnibox-result-row");
    expect(row.getAttribute("data-omnibox-kind")).toBe("drive-folder");
    expect(row.textContent).toContain("Album Folder");
    expect(screen.getByTestId("song-card").getAttribute("data-item-id")).toBe(
      "normal-1",
    );
    const renderedIds = Array.from(
      container.querySelectorAll(
        '[data-testid="omnibox-result-row"], [data-testid="song-card"]',
      ),
    ).map((el) => el.getAttribute("data-testid"));
    expect(renderedIds).toEqual(["omnibox-result-row", "song-card"]);

    // No custom play button and no auto-navigation on paste/resolve.
    expect(screen.queryByTestId("omnibox-play-button")).toBeNull();
    expect(props.onOpenFolder).not.toHaveBeenCalled();
    expect(props.onPlay).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: /Album Folder/ }));
    expect(props.onOpenFolder).toHaveBeenCalledWith(
      folderTarget.id,
      "Album Folder",
      ROOT_ID,
    );
  });

  it("Enter activates the top row, ignoring IME composition", async () => {
    resolverMock.resolve.mockResolvedValue({
      kind: "resolved",
      target: folderTarget,
    } satisfies OmniboxOutcome);
    useDriveExplorerMock.mockReturnValue(
      makeExplorerState({
        searchQuery:
          "https://drive.google.com/drive/folders/folder-123456789012345678901234",
      }),
    );
    const props = makeProps();
    render(<MainContent {...props} />);
    await screen.findByTestId("omnibox-result-row");

    const input = screen.getByPlaceholderText(en.omnibox.placeholder);
    input.focus();
    fireEvent.keyDown(input, { key: "Enter", isComposing: true });
    expect(props.onOpenFolder).not.toHaveBeenCalled();

    fireEvent.compositionStart(input);
    fireEvent.keyDown(input, { key: "Enter" });
    expect(props.onOpenFolder).not.toHaveBeenCalled();
    fireEvent.compositionEnd(input);

    const notPrevented = fireEvent.keyDown(input, { key: "Enter" });
    expect(notPrevented).toBe(false);
    expect(props.onOpenFolder).toHaveBeenCalledWith(
      folderTarget.id,
      "Album Folder",
      ROOT_ID,
    );
  });

  it("keeps normal name results for a successful bare ID and resolves after debounce", async () => {
    resolverMock.resolve.mockResolvedValue({
      kind: "resolved",
      target: fileTarget,
    } satisfies OmniboxOutcome);
    useDriveExplorerMock.mockReturnValue(
      makeExplorerState({ searchQuery: VALID_ID }),
    );
    render(<MainContent {...makeProps()} />);

    expect(resolverMock.resolve).not.toHaveBeenCalled();
    const row = await screen.findByTestId("omnibox-result-row");
    expect(row.textContent).toContain("Direct Song.mp3");
    expect(screen.getByTestId("song-card").getAttribute("data-item-id")).toBe(
      "normal-1",
    );
    expect(resolverMock.resolve).toHaveBeenCalledWith(
      expect.objectContaining({ type: "bare-id", id: VALID_ID }),
      expect.anything(),
      expect.any(AbortSignal),
    );
  });

  it("file row: no custom play button; click and Enter locate the parent and highlight without playing", async () => {
    resolverMock.resolve.mockResolvedValue({
      kind: "resolved",
      target: fileTarget,
    } satisfies OmniboxOutcome);
    useDriveExplorerMock.mockReturnValue(
      makeExplorerState({
        searchQuery:
          "https://drive.google.com/file/d/file-12345678901234567890123456/view",
      }),
    );
    const props = makeProps();
    const locateSpy = vi.fn();
    window.addEventListener("locate-file", locateSpy);
    try {
      render(<MainContent {...props} />);
      const row = await screen.findByTestId("omnibox-result-row");
      expect(screen.queryByTestId("omnibox-play-button")).toBeNull();
      expect(screen.queryByRole("button", { name: en.player.play })).toBeNull();
      expect(props.onPlay).not.toHaveBeenCalled();

      const activate = row.querySelector('[role="button"]') as HTMLElement;
      expect(activate).not.toBeNull();
      fireEvent.click(activate);
      expect(locateSpy).toHaveBeenCalledTimes(1);
      expect(
        (locateSpy.mock.calls[0]?.[0] as CustomEvent).detail,
      ).toMatchObject({
        fileId: fileTarget.id,
        parentId: ROOT_ID,
      });

      fireEvent.keyDown(activate, { key: "Enter" });
      expect(locateSpy).toHaveBeenCalledTimes(2);
      expect(
        (locateSpy.mock.calls[1]?.[0] as CustomEvent).detail,
      ).toMatchObject({
        fileId: fileTarget.id,
        parentId: ROOT_ID,
      });

      const input = screen.getByPlaceholderText(en.omnibox.placeholder);
      input.focus();
      fireEvent.keyDown(input, { key: "Enter" });
      expect(locateSpy).toHaveBeenCalledTimes(3);
      expect(props.onPlay).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener("locate-file", locateSpy);
    }
  });

  it("shared folder row offers Add to root and commits the shared root with capabilities", async () => {
    const addRoot = {
      id: "shared-folder-123456789012345678",
      name: "Shared Album",
      source: "shared" as const,
      resourceKey: "rk-shared",
      capabilities: { canDownload: true, canAddChildren: false },
    };
    resolverMock.resolve.mockResolvedValue({
      kind: "resolved",
      target: {
        kind: "drive-folder" as const,
        id: addRoot.id,
        name: addRoot.name,
        parentId: "someone-else",
        inRoot: false,
        shared: true,
        resourceKey: "rk-shared",
        capabilities: addRoot.capabilities,
        addRoot,
      },
    } satisfies OmniboxOutcome);
    useDriveExplorerMock.mockReturnValue(
      makeExplorerState({
        searchQuery:
          "https://drive.google.com/drive/folders/shared-folder-123456789012345678?resourcekey=rk-shared",
      }),
    );
    const props = makeProps();
    render(<MainContent {...props} />);
    await screen.findByTestId("omnibox-result-row");

    expect(screen.queryByTestId("omnibox-play-button")).toBeNull();
    fireEvent.click(screen.getByTestId("omnibox-add-root-button"));
    await waitFor(() => {
      expect(props.onCommitRoots).toHaveBeenCalledWith([
        EXISTING_ROOT,
        addRoot,
      ]);
    });
    expect(props.onOpenFolder).not.toHaveBeenCalled();
  });

  it("shows an explicit error row instead of 0 results for failed links", async () => {
    resolverMock.resolve.mockResolvedValue({
      kind: "error",
      code: "notFound",
    } satisfies OmniboxOutcome);
    useDriveExplorerMock.mockReturnValue(
      makeExplorerState({
        searchQuery: `https://drive.google.com/file/d/${VALID_ID}/view`,
        filteredItems: [],
        currentItems: [],
      }),
    );
    const props = makeProps();
    render(<MainContent {...props} />);

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain(en.omnibox.error_not_found);
    expect(screen.queryByText(en.drive.no_search_results)).toBeNull();
    expect(screen.queryByTestId("omnibox-play-button")).toBeNull();
    const row = screen.getByTestId("omnibox-result-row");
    expect(row.querySelector('[role="button"]')).toBeNull();
    fireEvent.click(alert);
    fireEvent.keyDown(alert, { key: "Enter" });
    expect(props.onOpenFolder).not.toHaveBeenCalled();
    expect(props.onPlay).not.toHaveBeenCalled();
  });

  it("Telegram row activates the existing locate-file path", async () => {
    resolverMock.resolve.mockResolvedValue({
      kind: "resolved",
      target: {
        kind: "telegram-track",
        id: "-1001234:42",
        peerId: "-1001234",
        messageId: 42,
        topicId: 7,
        title: "TG Song",
        originalName: "tg-song.mp3",
        artist: "TG Artist",
        rootId: "telegram--1001234",
        parentId: "telegram-topic:-1001234:7",
        parentName: "Topic Seven",
      },
    } satisfies OmniboxOutcome);
    useDriveExplorerMock.mockReturnValue(
      makeExplorerState({ searchQuery: "https://t.me/music_ch/42" }),
    );
    const locateSpy = vi.fn();
    window.addEventListener("locate-file", locateSpy);
    try {
      const props = makeProps();
      render(<MainContent {...props} />);
      const row = await screen.findByTestId("omnibox-result-row");
      expect(row.textContent).toContain("tg-song.mp3");
      expect(screen.queryByTestId("omnibox-play-button")).toBeNull();
      const activate = row.querySelector('[role="button"]') as HTMLElement;
      fireEvent.click(activate);
      expect(locateSpy).toHaveBeenCalledTimes(1);
      expect((locateSpy.mock.calls[0]?.[0] as CustomEvent).detail).toEqual({
        fileId: "-1001234:42",
        topicId: 7,
      });

      fireEvent.keyDown(activate, { key: "Enter" });
      expect(locateSpy).toHaveBeenCalledTimes(2);
      expect((locateSpy.mock.calls[1]?.[0] as CustomEvent).detail).toEqual({
        fileId: "-1001234:42",
        topicId: 7,
      });

      const input = screen.getByPlaceholderText(en.omnibox.placeholder);
      input.focus();
      fireEvent.keyDown(input, { key: "Enter" });
      expect(locateSpy).toHaveBeenCalledTimes(3);
      expect(props.onPlay).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener("locate-file", locateSpy);
    }
  });
});
