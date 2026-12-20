// @vitest-environment jsdom
import { afterEach, beforeEach, vi } from "vitest";
import { cleanup, screen } from "@testing-library/react";
import en from "../../../locales/en/translation.json";
import type { DriveItem } from "../../../types";
import { useDriveStore } from "../../../store/driveStore";
import { VIRTUAL_ROOT_ID } from "../../../utils/driveConstants";
import { resetLibraryCommandsForTests } from "../../../utils/libraryCommands";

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
    useTranslation: () => ({
      t: (key: string) => resolveKey(key) ?? key,
    }),
    initReactI18next: { type: "3rdParty", init: () => {} },
  };
});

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
  SongCard: ({
    item,
    sharedContext,
  }: {
    item: DriveItem;
    sharedContext?: boolean;
  }) => (
    <button
      type="button"
      data-testid="song-card"
      data-item-id={item.id}
      data-shared-context={String(sharedContext === true)}
      data-needs-login={String(item.needsLogin === true)}
    />
  ),
}));

vi.mock("../../FolderSelection/FolderSelectionScreen", () => ({
  FolderSelectionScreen: () => <div data-testid="folder-screen-stub" />,
  MOVE_PICKER_OPEN_ATTR: "data-move-picker-open",
}));

export function makeRootItems(): DriveItem[] {
  return [
    {
      id: "root-google",
      title: "Google root",
      isFolder: true,
      parentId: VIRTUAL_ROOT_ID,
    },
    {
      id: "root-telegram",
      title: "Telegram root",
      isFolder: true,
      sourceKind: "telegram",
      parentId: VIRTUAL_ROOT_ID,
    },
    {
      id: "root-shared",
      title: "Shared root",
      isFolder: true,
      sourceKind: "shared",
      parentId: VIRTUAL_ROOT_ID,
    },
  ];
}

export function makeFileItems(): DriveItem[] {
  return [
    {
      id: "file-1",
      title: "Song 1",
      isFolder: false,
      trackInfo: {
        id: "file-1",
        title: "Song 1",
        artist: "",
        streamUrl: "",
        size: 1000,
        originalName: "song1.mp3",
      },
    },
  ];
}

export function makeExplorerState(
  items: DriveItem[],
  isVirtualRoot: boolean,
  overrides: Record<string, unknown> = {},
) {
  return {
    searchQuery: "",
    setSearchQuery: vi.fn(),
    searchMode: "global",
    setSearchMode: vi.fn(),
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
    isVirtualRoot,
    ...overrides,
  };
}

export const baseProps = {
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
};

export function cardIds(): string[] {
  return screen
    .queryAllByTestId("song-card")
    .map((el) => el.getAttribute("data-item-id") ?? "");
}

beforeEach(() => {
  useDriveExplorerMock.mockReset();
  resetLibraryCommandsForTests();
  useDriveStore.setState({ rootFolders: [] });
});

afterEach(() => {
  cleanup();
  resetLibraryCommandsForTests();
  useDriveStore.setState({ rootFolders: [] });
});

export function makeStoredRoots(): {
  id: string;
  name: string;
  source?: "google" | "telegram" | "shared";
}[] {
  return [
    { id: "root-google", name: "Google root" },
    { id: "root-telegram", name: "Telegram root", source: "telegram" },
    { id: "root-shared", name: "Shared root", source: "shared" },
  ];
}

export const __hoisted = () => ({ useDriveExplorerMock });
