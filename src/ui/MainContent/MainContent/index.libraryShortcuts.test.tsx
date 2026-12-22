// @vitest-environment jsdom
// End-to-end wiring for the three library chords. Three layers are proven
// SEPARATELY, each where it actually lives:
//   chord -> command id   src/player/commands.test.ts (registry map)
//   run() -> bus request  covered by the definition + src/utils/libraryCommands.test.ts
//   bus -> list behaviour src/ui/MainContent/MainContent.libraryShortcuts.test.tsx (this file)
//
// This file closes the last gap by mounting the REAL App-level keyboard layer
// (`usePlayerCommands`) next to the REAL `MainContent`, then dispatching real
// keydowns on window — so a wrong matcher or a missing subscriber fails here,
// not just in a unit test.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, cleanup, fireEvent } from "@testing-library/react";
import type { ComponentProps } from "react";
import { MainContent } from "./index";
import type { DriveItem } from "../../../types";
import type { AudioController } from "../../../lib/AudioController";
import { VIRTUAL_ROOT_ID } from "../../../utils/driveConstants";
import { usePlayerCommands } from "../../../player/usePlayerCommands";
import { resetLibraryCommandsForTests } from "../../../utils/libraryCommands";

// Same harness as MainContent.escape.test.tsx: the real components, the mock
// layer for their data sources. One shared spy because the scroll-to-top rides
// the virtualizer instance the list creates behind this mock.
const { scrollToIndexMock } = vi.hoisted(() => ({
  scrollToIndexMock: vi.fn(),
}));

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
    scrollToIndex: scrollToIndexMock,
    containerRef: { current: document.createElement("div") },
  })),
}));

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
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

// The global keyboard layer also arms the native reload listener, which needs a
// Tauri host; the reload flow is not under test here.
vi.mock("../../../player/reloadPlayer", () => ({
  requestPlayerReload: vi.fn(),
  listenForNativeReloadRequests: vi.fn(() => vi.fn()),
}));

const { useDriveExplorerMock } = vi.hoisted(() => ({
  useDriveExplorerMock: vi.fn(),
}));

vi.mock("../../../hooks/useDriveExplorer", () => ({
  useDriveExplorer: useDriveExplorerMock,
}));

vi.mock("../components/SongCard", () => ({
  SongCard: vi.fn(({ item }: { item: DriveItem }) => (
    <div data-testid="song-card" data-item-id={item.id} />
  )),
}));

vi.mock("../../FolderSelection/FolderSelectionScreen", () => ({
  FolderSelectionScreen: () => null,
  MOVE_PICKER_OPEN_ATTR: "data-move-picker-open",
}));

function makeItems(n: number): DriveItem[] {
  return Array.from({ length: n }, (_, i) => ({
    id: `id${String(i)}`,
    title: `Song ${String(i)}`,
    isFolder: false,
    trackInfo: {
      id: `id${String(i)}`,
      title: `Song ${String(i)}`,
      artist: "",
      streamUrl: "",
      size: 1000,
      originalName: `song${String(i)}.mp3`,
    },
  }));
}

// Mirrors the return shape of the real useDriveExplorer hook.
function makeExplorerState(items: DriveItem[]) {
  return {
    searchQuery: "",
    setSearchQuery: vi.fn(),
    searchMode: "global" as "global" | "recursive" | "folder",
    setSearchMode: vi.fn(),
    currentPage: 1,
    setCurrentPage: vi.fn(),
    totalPages: 1,
    currentItems: items,
    filteredItems: items,
    isVirtualRoot: false,
    isSelectionMode: false,
    setIsSelectionMode: vi.fn(),
    selectedIds: new Set<string>(),
    setSelectedIds: vi.fn(),
    isCreatingFolder: false,
    isBulkOperating: false,
    handleCreateFolder: vi.fn(),
    handleBulkDelete: vi.fn(),
    handleBulkMove: vi.fn(),
  };
}

function pagedExplorer(currentPage: number, totalPages: number) {
  const explorer = makeExplorerState(makeItems(3));
  explorer.currentPage = currentPage;
  explorer.totalPages = totalPages;
  return explorer;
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
};

// The command context is irrelevant for these three commands (`run` ignores it),
// but the App-level hook requires the full shape — same stub as
// usePlayerCommands.test.ts.
function makeCommandContext() {
  const audio = {
    getVolume: vi.fn(() => 0.5),
    setVolume: vi.fn(),
    toggleMute: vi.fn(() => true),
    isMuted: vi.fn(() => false),
    getCurrentTime: vi.fn(() => 100),
    getDuration: vi.fn(() => 240),
    seek: vi.fn(),
    pause: vi.fn(),
  };
  return {
    audio: audio as unknown as AudioController,
    isFullscreen: false,
    toggleFullscreen: vi.fn(),
    toggleQueue: vi.fn(),
    isQueueOpen: false,
    selectTrack: vi.fn(),
    togglePlay: vi.fn(),
    next: vi.fn(),
    previous: vi.fn(),
    togglePlayMode: vi.fn(),
    setPlayMode: vi.fn(),
  };
}

/** The App-level keyboard layer, mounted next to MainContent like in App. */
function AppKeyboardLayer() {
  usePlayerCommands(makeCommandContext());
  return null;
}

function renderWithKeyboardApp(
  props: Partial<ComponentProps<typeof MainContent>> = {},
) {
  return render(
    <>
      <AppKeyboardLayer />
      <MainContent {...baseProps} {...props} />
    </>,
  );
}

/** A real keydown on window: registry -> run -> bus -> MainContent. */
function press(
  key: string,
  init: KeyboardEventInit = {},
): { cancelled: boolean } {
  const notCancelled = fireEvent.keyDown(window, { key, ...init });
  return { cancelled: !notCancelled };
}

function pageInput(): HTMLInputElement {
  return screen.getByLabelText<HTMLInputElement>("pagination.page");
}

beforeEach(() => {
  resetLibraryCommandsForTests();
  useDriveExplorerMock.mockReset();
  scrollToIndexMock.mockClear();
  useDriveExplorerMock.mockReturnValue(makeExplorerState(makeItems(3)));
});

afterEach(() => {
  cleanup();
  resetLibraryCommandsForTests();
  if (document.activeElement instanceof HTMLElement) {
    document.activeElement.blur();
  }
});

describe("Ctrl+Shift+N (LIBRARY_NEW_FOLDER) reaches the list", () => {
  it("opens the New Folder modal on a real folder and swallows the browser chord", () => {
    renderWithKeyboardApp();
    expect(screen.queryByRole("dialog")).toBeNull();

    const { cancelled } = press("N", { ctrlKey: true, shiftKey: true });

    expect(
      screen.getByRole("dialog", { name: "drive.new_folder_title" }),
    ).toBeTruthy();
    // "New private window" must never appear, in any state.
    expect(cancelled).toBe(true);
  });

  it("is a silent no-op in the virtual root (the toolbar button is gone there too)", () => {
    const explorer = makeExplorerState(makeItems(3));
    explorer.isVirtualRoot = true;
    useDriveExplorerMock.mockReturnValue(explorer);

    renderWithKeyboardApp({ currentFolderId: VIRTUAL_ROOT_ID });
    const { cancelled } = press("N", { ctrlKey: true, shiftKey: true });

    expect(screen.queryByRole("dialog")).toBeNull();
    expect(cancelled).toBe(true);
  });

  it("is a silent no-op in selection mode", () => {
    const explorer = makeExplorerState(makeItems(3));
    explorer.isSelectionMode = true;
    explorer.selectedIds = new Set(["id0"]);
    useDriveExplorerMock.mockReturnValue(explorer);

    renderWithKeyboardApp();
    press("N", { ctrlKey: true, shiftKey: true });

    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("does not stack a second modal behind the Now Playing overlay", () => {
    renderWithKeyboardApp({ isNowPlayingOpen: true });

    press("N", { ctrlKey: true, shiftKey: true });

    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("does not stack a second modal when one is already open", () => {
    renderWithKeyboardApp();
    fireEvent.click(screen.getByText("drive.new_folder"));
    expect(screen.getAllByRole("dialog")).toHaveLength(1);

    press("N", { ctrlKey: true, shiftKey: true });

    expect(screen.getAllByRole("dialog")).toHaveLength(1);
  });
});

describe("Ctrl+ArrowLeft/Right (LIBRARY_PAGE_*) page the list", () => {
  it("Ctrl+ArrowRight advances 1 -> 2 and scrolls to the top", () => {
    const explorer = pagedExplorer(1, 3);
    useDriveExplorerMock.mockReturnValue(explorer);
    renderWithKeyboardApp();
    expect(pageInput().value).toBe("1");

    const { cancelled } = press("ArrowRight", { ctrlKey: true });

    expect(explorer.setCurrentPage).toHaveBeenCalledTimes(1);
    expect(explorer.setCurrentPage).toHaveBeenCalledWith(2);
    expect(scrollToIndexMock).toHaveBeenCalledWith(0, { align: "start" });
    expect(cancelled).toBe(true);
  });

  it("Ctrl+ArrowLeft on page 1 does not wrap to the last page", () => {
    const explorer = pagedExplorer(1, 3);
    useDriveExplorerMock.mockReturnValue(explorer);
    renderWithKeyboardApp();

    press("ArrowLeft", { ctrlKey: true });

    expect(explorer.setCurrentPage).not.toHaveBeenCalled();
    expect(scrollToIndexMock).not.toHaveBeenCalled();
  });

  it("Ctrl+ArrowRight on the last page does not wrap to page 1", () => {
    const explorer = pagedExplorer(3, 3);
    useDriveExplorerMock.mockReturnValue(explorer);
    renderWithKeyboardApp();

    press("ArrowRight", { ctrlKey: true });

    expect(explorer.setCurrentPage).not.toHaveBeenCalled();
    expect(scrollToIndexMock).not.toHaveBeenCalled();
  });

  it("does nothing when the list has a single page", () => {
    const explorer = makeExplorerState(makeItems(3));
    useDriveExplorerMock.mockReturnValue(explorer);
    renderWithKeyboardApp();
    expect(screen.queryByLabelText("pagination.page")).toBeNull();

    press("ArrowRight", { ctrlKey: true });

    expect(explorer.setCurrentPage).not.toHaveBeenCalled();
  });

  it("does not page a list hidden behind an overlay", () => {
    const explorer = pagedExplorer(1, 3);
    useDriveExplorerMock.mockReturnValue(explorer);
    renderWithKeyboardApp({ isNowPlayingOpen: true });

    press("ArrowRight", { ctrlKey: true });

    expect(explorer.setCurrentPage).not.toHaveBeenCalled();
    expect(scrollToIndexMock).not.toHaveBeenCalled();
  });

  it("leaves Ctrl+Arrow to the caret while a text field owns the focus", () => {
    const explorer = pagedExplorer(1, 3);
    useDriveExplorerMock.mockReturnValue(explorer);
    renderWithKeyboardApp();
    const searchInput = screen.getByPlaceholderText("omnibox.placeholder");
    searchInput.focus();
    expect(document.activeElement).toBe(searchInput);

    press("ArrowRight", { ctrlKey: true });

    expect(explorer.setCurrentPage).not.toHaveBeenCalled();
  });

  it("keeps the player's plain arrows untouched", () => {
    const explorer = pagedExplorer(1, 3);
    useDriveExplorerMock.mockReturnValue(explorer);
    renderWithKeyboardApp();

    press("ArrowRight");

    expect(explorer.setCurrentPage).not.toHaveBeenCalled();
    expect(scrollToIndexMock).not.toHaveBeenCalled();
  });
});
