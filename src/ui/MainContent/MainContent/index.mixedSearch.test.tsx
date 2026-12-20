// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen } from "@testing-library/react";
import { MainContent } from "./index";
import type { DriveItem } from "../../../types";
import { useDriveStore } from "../../../store/driveStore";
import { useAuthStore } from "../../../store/authStore";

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
  useTranslation: () => ({ t: (key: string) => key }),
  initReactI18next: { type: "3rdParty", init: () => {} },
}));

vi.mock("dexie-react-hooks", () => ({
  useLiveQuery: () => undefined,
}));

vi.mock("../../../db/db", () => ({
  db: { files: { toArray: vi.fn(), get: vi.fn() } },
}));

vi.mock("../../../utils/streamPrefetcher", () => ({
  prefetchVisibleTracks: vi.fn(),
  clearPrefetchedStreams: vi.fn(),
}));

vi.mock("../../../utils/normalizeText", () => ({
  normalizeText: (s: string) => s.toLowerCase(),
}));

const scannerMock = vi.hoisted(() => ({
  calls: [] as Array<{
    options: {
      accountId: string;
      peerId: string;
      onProgress?: (progress: Record<string, unknown>) => void;
    };
    resolve: (result: "done" | "aborted") => void;
    reject: (err: unknown) => void;
  }>,
}));

vi.mock("../../../utils/telegramScanner", () => ({
  scanTelegramChannel: (options: {
    accountId: string;
    peerId: string;
    onProgress?: (progress: Record<string, unknown>) => void;
  }): Promise<"done" | "aborted"> =>
    new Promise<"done" | "aborted">((resolve, reject) => {
      scannerMock.calls.push({ options, resolve, reject });
    }),
}));

const { useDriveExplorerMock } = vi.hoisted(() => ({
  useDriveExplorerMock: vi.fn(),
}));

vi.mock("../../../hooks/useDriveExplorer", () => ({
  useDriveExplorer: useDriveExplorerMock,
}));

vi.mock("../components/SongCard", () => ({
  SongCard: ({ item }: { item: DriveItem }) => (
    <div
      data-testid="song-card"
      data-item-id={item.id}
      data-title={item.title}
    />
  ),
}));

vi.mock("../../FolderSelection/FolderSelectionScreen", () => ({
  FolderSelectionScreen: () => null,
  MOVE_PICKER_OPEN_ATTR: "data-move-picker-open",
}));

const ROOT_ID = "telegram--1001";
const PEER_ID = "-1001";
const ACCOUNT = "telegram:42";

const mixedItems: DriveItem[] = [
  {
    id: "drive-1",
    title: "Drive Song",
    isFolder: false,
    trackInfo: {
      id: "drive-1",
      title: "Drive Song",
      artist: "Drive Artist",
      streamUrl: "",
      source: "google",
      size: 1000,
      originalName: "drive-song.mp3",
    },
  },
  {
    id: `${PEER_ID}:10`,
    title: "Telegram Song",
    isFolder: false,
    sourceKind: "telegram",
    capabilities: {
      canDownload: true,
      canEdit: false,
      canAddChildren: false,
      canDelete: false,
    },
    trackInfo: {
      id: `${PEER_ID}:10`,
      title: "Telegram Song",
      artist: "TG Artist",
      streamUrl: "",
      source: "telegram",
      size: 2048,
      durationSecs: 180,
      originalName: "tg-song.flac",
    },
  },
];

function makeExplorerState(overrides: Record<string, unknown> = {}) {
  return {
    searchQuery: "song",
    setSearchQuery: vi.fn(),
    searchMode: "global",
    setSearchMode: vi.fn(),
    searchSort: { field: "relevance", dir: "desc" },
    setSearchSort: vi.fn(),
    hasSearchQuery: true,
    searchStatus: "pending",
    searchLoading: true,
    currentPage: 1,
    setCurrentPage: vi.fn(),
    totalPages: 1,
    currentItems: mixedItems,
    filteredItems: mixedItems,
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
  currentFolderName: "Channel Music",
  onBreadcrumbClick: vi.fn(),
  token: null,
  currentFolderId: ROOT_ID,
  onRefresh: vi.fn(),
  currentTrack: null,
};

beforeEach(() => {
  useDriveExplorerMock.mockReset();
  scannerMock.calls.length = 0;
  act(() => {
    useDriveStore.setState({
      rootFolders: [
        {
          id: ROOT_ID,
          name: "Channel Music",
          source: "telegram",
          telegramPeerId: PEER_ID,
        },
      ],
      isLoadingTracks: false,
    });
    useAuthStore.setState({ activeAccountId: ACCOUNT });
  });
});

afterEach(() => {
  cleanup();
  act(() => {
    useDriveStore.setState({ rootFolders: [] });
    useAuthStore.setState({ activeAccountId: null });
  });
});

describe("MainContent unified mixed-source search UI", () => {
  it("renders Drive + Telegram hits in one list with exactly one spinner and no provenance labels", () => {
    useDriveExplorerMock.mockReturnValue(makeExplorerState());
    const { container } = render(<MainContent {...baseProps} />);

    const rendered = Array.from(
      container.querySelectorAll('[data-testid="song-card"]'),
    ).map((el) => el.getAttribute("data-item-id"));
    expect(rendered).toEqual(["drive-1", `${PEER_ID}:10`]);
    // Exactly one spinner even though the Telegram root scan is also active:
    // scan status is suppressed while search is active.
    expect(container.querySelectorAll(".animate-spin")).toHaveLength(1);
    expect(screen.queryByTestId("telegram-scan-status")).toBeNull();

    // No per-source labels or old source band in the unified result list.
    expect(container.querySelector('[data-testid^="drive-search"]')).toBeNull();
    const text = container.textContent ?? "";
    expect(text).not.toMatch(/telegram|google|shared/i);
    const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
    for (
      let node = walker.nextNode();
      node !== null;
      node = walker.nextNode()
    ) {
      const value = (node.textContent ?? "").trim();
      if (value.startsWith("drive.search_")) {
        expect(value.startsWith("drive.search_")).toBe(false);
      }
    }
  });
});
