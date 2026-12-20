// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import en from "../../../locales/en/translation.json";
import viLocale from "../../../locales/vi/translation.json";
import { MainContent } from "./index";
import type { DriveItem } from "../../../types";
import { useDriveStore } from "../../../store/driveStore";
import { useAuthStore } from "../../../store/authStore";
import { VIRTUAL_ROOT_ID } from "../../../utils/driveConstants";
import {
  requestLibraryCommand,
  resetLibraryCommandsForTests,
} from "../../../utils/libraryCommands";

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

function makeRootItems(): DriveItem[] {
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

function makeFileItems(): DriveItem[] {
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

function makeExplorerState(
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

function cardIds(): string[] {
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

function makeStoredRoots(): {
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

describe("MainContent virtual-root source filter bar", () => {
  beforeEach(() => {
    useAuthStore.setState({ googleConnected: true, telegramConnected: true });
  });

  afterEach(() => {
    useAuthStore.setState({ googleConnected: false, telegramConnected: false });
  });

  it("hides source icons for source types with no root folders", () => {
    useDriveStore.setState({
      rootFolders: [{ id: "root-google", name: "Google root" }],
    });
    useDriveExplorerMock.mockReturnValue(
      makeExplorerState(
        [
          {
            id: "root-google",
            title: "Google root",
            isFolder: true,
            parentId: VIRTUAL_ROOT_ID,
          },
        ],
        true,
      ),
    );

    render(
      <MainContent
        {...baseProps}
        currentFolderId={VIRTUAL_ROOT_ID}
        currentFolderName="Root Folders"
      />,
    );

    const bar = screen.getByTestId("root-source-bar");
    expect(bar.querySelectorAll("button")).toHaveLength(1);
    expect(screen.getByRole("button", { name: "Google" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Telegram" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Shared with me" })).toBeNull();
    // The bar lives in the header row, immediately left of the search box.
    const header = screen.getByTestId("main-header-chrome");
    expect(header.contains(bar)).toBe(true);
    const searchInput = screen.getByLabelText(en.search_placeholder);
    expect(bar.parentElement).toBe(searchInput.parentElement?.parentElement);
    expect(
      bar.compareDocumentPosition(searchInput) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  it("hides the source filter bar when no roots exist", () => {
    useDriveStore.setState({ rootFolders: [] });
    useDriveExplorerMock.mockReturnValue(makeExplorerState([], true));

    render(
      <MainContent
        {...baseProps}
        currentFolderId={VIRTUAL_ROOT_ID}
        currentFolderName="Root Folders"
      />,
    );

    expect(screen.queryByTestId("root-source-bar")).toBeNull();
  });

  it("is not rendered inside a real folder", () => {
    useDriveExplorerMock.mockReturnValue(
      makeExplorerState(makeFileItems(), false),
    );
    render(<MainContent {...baseProps} currentFolderId="folder-1" />);
    expect(screen.queryByTestId("root-source-bar")).toBeNull();
  });

  it("filters rendered root rows by source, toggles back to all, and never touches the store", () => {
    const rootsBefore = makeStoredRoots();
    useDriveStore.setState({ rootFolders: rootsBefore });
    const rootFoldersRef = useDriveStore.getState().rootFolders;
    const items = makeRootItems();
    useDriveExplorerMock.mockReturnValue(makeExplorerState(items, true));

    render(
      <MainContent
        {...baseProps}
        currentFolderId={VIRTUAL_ROOT_ID}
        currentFolderName="Root Folders"
      />,
    );

    // Default: all roots, original order.
    expect(cardIds()).toEqual(["root-google", "root-telegram", "root-shared"]);

    const telegram = screen.getByRole("button", { name: "Telegram" });
    expect(telegram.getAttribute("aria-pressed")).toBe("false");

    fireEvent.click(telegram);
    expect(cardIds()).toEqual(["root-telegram"]);
    expect(telegram.getAttribute("aria-pressed")).toBe("true");

    // Switching source shows only the new source.
    fireEvent.click(screen.getByRole("button", { name: "Shared with me" }));
    expect(cardIds()).toEqual(["root-shared"]);

    // Clicking the active icon clears the filter.
    fireEvent.click(screen.getByRole("button", { name: "Shared with me" }));
    expect(cardIds()).toEqual(["root-google", "root-telegram", "root-shared"]);
    expect(
      screen
        .getByRole("button", { name: "Shared with me" })
        .getAttribute("aria-pressed"),
    ).toBe("false");

    // Filter is pure display: no store/persistence mutation, no list mutation.
    expect(useDriveStore.getState().rootFolders).toBe(rootFoldersRef);
    expect(useDriveStore.getState().rootFolders).toEqual(rootsBefore);
    expect(items.map((item) => item.id)).toEqual([
      "root-google",
      "root-telegram",
      "root-shared",
    ]);
  });

  it("drops a selected source that loses all its roots and falls back to showing remaining roots", () => {
    useDriveStore.setState({
      rootFolders: [
        { id: "root-google", name: "Google root" },
        { id: "root-telegram", name: "Telegram root", source: "telegram" },
      ],
    });
    useDriveExplorerMock.mockReturnValue(
      makeExplorerState(makeRootItems().slice(0, 2), true),
    );

    render(
      <MainContent
        {...baseProps}
        currentFolderId={VIRTUAL_ROOT_ID}
        currentFolderName="Root Folders"
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Telegram" }));
    expect(cardIds()).toEqual(["root-telegram"]);

    useDriveExplorerMock.mockReturnValue(
      makeExplorerState(makeRootItems().slice(0, 1), true),
    );
    act(() => {
      useDriveStore.setState({
        rootFolders: [{ id: "root-google", name: "Google root" }],
      });
    });
    expect(screen.queryByRole("button", { name: "Telegram" })).toBeNull();
    expect(cardIds()).toEqual(["root-google"]);
  });

  it("supports ctrl+click multi-select: plain click single, ctrl adds/removes sources", () => {
    useDriveStore.setState({ rootFolders: makeStoredRoots() });
    useDriveExplorerMock.mockReturnValue(
      makeExplorerState(makeRootItems(), true),
    );
    render(
      <MainContent
        {...baseProps}
        currentFolderId={VIRTUAL_ROOT_ID}
        currentFolderName="Root Folders"
      />,
    );

    const google = screen.getByRole("button", { name: "Google" });
    const telegram = screen.getByRole("button", { name: "Telegram" });
    const shared = screen.getByRole("button", { name: "Shared with me" });
    const pressed = () =>
      [google, telegram, shared].map((b) => b.getAttribute("aria-pressed"));

    // Ctrl+click from the unfiltered state selects that source.
    fireEvent.click(telegram, { ctrlKey: true });
    expect(cardIds()).toEqual(["root-telegram"]);
    expect(pressed()).toEqual(["false", "true", "false"]);

    // Plain click selects only that source.
    fireEvent.click(google);
    expect(cardIds()).toEqual(["root-google"]);
    expect(pressed()).toEqual(["true", "false", "false"]);

    // Ctrl+click adds a second source.
    fireEvent.click(telegram, { ctrlKey: true });
    expect(cardIds()).toEqual(["root-google", "root-telegram"]);
    expect(pressed()).toEqual(["true", "true", "false"]);

    // Ctrl+click adds a third source.
    fireEvent.click(shared, { ctrlKey: true });
    expect(cardIds()).toEqual(["root-google", "root-telegram", "root-shared"]);
    expect(pressed()).toEqual(["true", "true", "true"]);

    // Ctrl+click again removes that source.
    fireEvent.click(telegram, { ctrlKey: true });
    expect(cardIds()).toEqual(["root-google", "root-shared"]);
    expect(pressed()).toEqual(["true", "false", "true"]);

    // Plain click from a multi-selection selects only the clicked source.
    fireEvent.click(shared);
    expect(cardIds()).toEqual(["root-shared"]);
    expect(pressed()).toEqual(["false", "false", "true"]);
  });

  it("keeps the last selected source when ctrl+click would empty the selection", () => {
    useDriveStore.setState({ rootFolders: makeStoredRoots() });
    useDriveExplorerMock.mockReturnValue(
      makeExplorerState(makeRootItems(), true),
    );
    render(
      <MainContent
        {...baseProps}
        currentFolderId={VIRTUAL_ROOT_ID}
        currentFolderName="Root Folders"
      />,
    );

    const google = screen.getByRole("button", { name: "Google" });
    const telegram = screen.getByRole("button", { name: "Telegram" });
    fireEvent.click(google);
    expect(cardIds()).toEqual(["root-google"]);

    // Guard: ctrl+click on the only selected source keeps it selected.
    fireEvent.click(google, { ctrlKey: true });
    expect(google.getAttribute("aria-pressed")).toBe("true");
    expect(cardIds()).toEqual(["root-google"]);

    // Same guard after reducing a two-source selection down to one.
    fireEvent.click(telegram, { ctrlKey: true });
    expect(cardIds()).toEqual(["root-google", "root-telegram"]);
    fireEvent.click(telegram, { ctrlKey: true });
    expect(cardIds()).toEqual(["root-google"]);
    fireEvent.click(google, { ctrlKey: true });
    expect(google.getAttribute("aria-pressed")).toBe("true");
    expect(cardIds()).toEqual(["root-google"]);
  });

  it("keeps the selected circle background but removes ring/border from source filter buttons", () => {
    useDriveStore.setState({ rootFolders: makeStoredRoots() });
    useDriveExplorerMock.mockReturnValue(
      makeExplorerState(makeRootItems(), true),
    );
    render(
      <MainContent
        {...baseProps}
        currentFolderId={VIRTUAL_ROOT_ID}
        currentFolderName="Root Folders"
      />,
    );

    const google = screen.getByRole("button", { name: "Google" });
    const telegram = screen.getByRole("button", { name: "Telegram" });
    const shared = screen.getByRole("button", { name: "Shared with me" });
    fireEvent.click(google);

    const restingClasses = (el: HTMLElement) =>
      el.className
        .split(/\s+/)
        .filter((c) => c.length > 0 && !c.startsWith("focus-visible:"));
    for (const button of [google, telegram, shared]) {
      expect(
        restingClasses(button).some(
          (c) => c.includes("ring") || c.includes("border"),
        ),
      ).toBe(false);
    }
    expect(restingClasses(google)).toContain("bg-brand-primary/10");
    expect(restingClasses(google)).toContain("text-brand-text");
    expect(google.getAttribute("aria-pressed")).toBe("true");
    expect(restingClasses(telegram)).not.toContain("bg-brand-primary/10");
    expect(telegram.getAttribute("aria-pressed")).toBe("false");
  });
});

describe("MainContent virtual-root signed-out root rows", () => {
  afterEach(() => {
    useAuthStore.setState({ googleConnected: false, telegramConnected: false });
  });

  function rootRowNeedsLogin(): Record<string, string | null> {
    return Object.fromEntries(
      screen
        .getAllByTestId("song-card")
        .map((card) => [
          card.getAttribute("data-item-id") ?? "",
          card.getAttribute("data-needs-login"),
        ]),
    );
  }

  function renderVirtualRoot(): void {
    useDriveStore.setState({ rootFolders: makeStoredRoots() });
    useDriveExplorerMock.mockReturnValue(
      makeExplorerState(makeRootItems(), true),
    );
    render(
      <MainContent
        {...baseProps}
        currentFolderId={VIRTUAL_ROOT_ID}
        currentFolderName="Root Folders"
      />,
    );
  }

  it("marks signed-out Google and Telegram roots for login and restores them live on sign-in", () => {
    useAuthStore.setState({ googleConnected: false, telegramConnected: false });
    renderVirtualRoot();

    expect(rootRowNeedsLogin()).toEqual({
      "root-google": "true",
      "root-telegram": "true",
      "root-shared": "false",
    });

    act(() => {
      useAuthStore.setState({ googleConnected: true, telegramConnected: true });
    });
    expect(rootRowNeedsLogin()).toEqual({
      "root-google": "false",
      "root-telegram": "false",
      "root-shared": "false",
    });
  });

  it("only dims the service that is signed out", () => {
    useAuthStore.setState({ googleConnected: true, telegramConnected: false });
    renderVirtualRoot();

    expect(rootRowNeedsLogin()).toEqual({
      "root-google": "false",
      "root-telegram": "true",
      "root-shared": "false",
    });
  });

  it("provides Needs login copy in en and vi", () => {
    expect(en.drive.needs_login).toBe("Needs login");
    expect(viLocale.drive.needs_login).toBe("Cần đăng nhập");
  });
});

describe("MainContent shared-root capability gating", () => {
  it("hides New Folder and Upload in a read-only shared root", () => {
    useDriveStore.setState({
      rootFolders: [
        {
          id: "shared-root",
          name: "Shared",
          source: "shared",
          capabilities: {
            canDownload: true,
            canEdit: false,
            canAddChildren: false,
            canDelete: false,
          },
        },
      ],
    });
    useDriveExplorerMock.mockReturnValue(
      makeExplorerState(makeFileItems(), false),
    );

    render(<MainContent {...baseProps} currentFolderId="shared-root" />);

    expect(screen.queryByText(en.drive.new_folder)).toBeNull();
    expect(screen.queryByTestId("upload-button")).toBeNull();
    expect(
      screen.getByTestId("song-card").getAttribute("data-shared-context"),
    ).toBe("true");
  });

  it("hides New Folder and Upload in a shared root with missing capabilities", () => {
    useDriveStore.setState({
      rootFolders: [{ id: "shared-root", name: "Shared", source: "shared" }],
    });
    useDriveExplorerMock.mockReturnValue(
      makeExplorerState(makeFileItems(), false),
    );

    render(<MainContent {...baseProps} currentFolderId="shared-root" />);

    expect(screen.queryByText(en.drive.new_folder)).toBeNull();
    expect(screen.queryByTestId("upload-button")).toBeNull();
  });

  it("keeps New Folder and Upload for a non-shared root even when its capability fields are false", () => {
    useDriveStore.setState({
      rootFolders: [
        {
          id: "root",
          name: "My Drive",
          capabilities: {
            canDownload: false,
            canEdit: false,
            canAddChildren: false,
            canDelete: false,
          },
        },
      ],
    });
    useDriveExplorerMock.mockReturnValue(
      makeExplorerState(makeFileItems(), false),
    );

    render(<MainContent {...baseProps} currentFolderId="root" />);

    expect(screen.getByText(en.drive.new_folder)).toBeTruthy();
    expect(screen.getByTestId("upload-button")).toBeTruthy();
    expect(
      screen.getByTestId("song-card").getAttribute("data-shared-context"),
    ).toBe("false");
  });

  it("shows New Folder and Upload in a shared root whose capabilities are explicitly true", () => {
    useDriveStore.setState({
      rootFolders: [
        {
          id: "shared-root",
          name: "Shared",
          source: "shared",
          capabilities: {
            canDownload: true,
            canEdit: true,
            canAddChildren: true,
            canDelete: true,
          },
        },
      ],
    });
    useDriveExplorerMock.mockReturnValue(
      makeExplorerState(makeFileItems(), false),
    );

    render(<MainContent {...baseProps} currentFolderId="shared-root" />);

    expect(screen.getByText(en.drive.new_folder)).toBeTruthy();
    expect(screen.getByTestId("upload-button")).toBeTruthy();
  });

  it("hides selection Move/Delete in a read-only shared root but keeps allowed Download", () => {
    useDriveStore.setState({
      rootFolders: [
        {
          id: "shared-root",
          name: "Shared",
          source: "shared",
          capabilities: {
            canDownload: true,
            canEdit: false,
            canAddChildren: false,
            canDelete: false,
          },
        },
      ],
    });
    const items: DriveItem[] = [
      {
        ...makeFileItems()[0],
        capabilities: {
          canDownload: true,
          canEdit: false,
          canAddChildren: false,
          canDelete: false,
        },
      } as DriveItem,
    ];
    useDriveExplorerMock.mockReturnValue(
      makeExplorerState(items, false, {
        isSelectionMode: true,
        selectedIds: new Set(["file-1"]),
      }),
    );

    render(<MainContent {...baseProps} currentFolderId="shared-root" />);

    expect(
      screen.queryByRole("button", { name: en.drive.bulk_move }),
    ).toBeNull();
    expect(screen.queryByRole("button", { name: en.drive.delete })).toBeNull();
    expect(screen.getByRole("button", { name: en.menu.download })).toBeTruthy();
  });

  it("hides selection Download when a selected item lacks explicit canDownload", () => {
    useDriveStore.setState({
      rootFolders: [
        {
          id: "shared-root",
          name: "Shared",
          source: "shared",
          capabilities: {
            canDownload: true,
            canEdit: true,
            canAddChildren: true,
            canDelete: true,
          },
        },
      ],
    });
    const items: DriveItem[] = [
      {
        ...makeFileItems()[0],
        capabilities: {
          canDownload: false,
          canEdit: true,
          canDelete: true,
        },
      } as DriveItem,
    ];
    useDriveExplorerMock.mockReturnValue(
      makeExplorerState(items, false, {
        isSelectionMode: true,
        selectedIds: new Set(["file-1"]),
      }),
    );

    render(<MainContent {...baseProps} currentFolderId="shared-root" />);

    expect(screen.queryByRole("button", { name: en.menu.download })).toBeNull();
    expect(
      screen.getByRole("button", { name: en.drive.bulk_move }),
    ).toBeTruthy();
    expect(screen.getByRole("button", { name: en.drive.delete })).toBeTruthy();
  });

  it("keeps selection Move/Delete/Download in a non-shared root even if item capabilities deny", () => {
    useDriveStore.setState({
      rootFolders: [{ id: "root", name: "My Drive" }],
    });
    const items: DriveItem[] = [
      {
        ...makeFileItems()[0],
        capabilities: {
          canDownload: false,
          canEdit: false,
          canDelete: false,
        },
      } as DriveItem,
    ];
    useDriveExplorerMock.mockReturnValue(
      makeExplorerState(items, false, {
        isSelectionMode: true,
        selectedIds: new Set(["file-1"]),
      }),
    );

    render(<MainContent {...baseProps} currentFolderId="root" />);

    expect(
      screen.getByRole("button", { name: en.drive.bulk_move }),
    ).toBeTruthy();
    expect(screen.getByRole("button", { name: en.drive.delete })).toBeTruthy();
    expect(screen.getByRole("button", { name: en.menu.download })).toBeTruthy();
  });

  it("Ctrl+Shift+N command is a no-op in a read-only shared root and works when canAddChildren is true", () => {
    useDriveExplorerMock.mockReturnValue(
      makeExplorerState(makeFileItems(), false),
    );
    useDriveStore.setState({
      rootFolders: [
        {
          id: "shared-root",
          name: "Shared",
          source: "shared",
          capabilities: { canAddChildren: false },
        },
      ],
    });

    const { rerender } = render(
      <MainContent {...baseProps} currentFolderId="shared-root" />,
    );
    act(() => {
      requestLibraryCommand("newFolder");
    });
    expect(screen.queryByRole("dialog")).toBeNull();

    useDriveStore.setState({
      rootFolders: [
        {
          id: "shared-root",
          name: "Shared",
          source: "shared",
          capabilities: { canAddChildren: true },
        },
      ],
    });
    rerender(<MainContent {...baseProps} currentFolderId="shared-root" />);
    act(() => {
      requestLibraryCommand("newFolder");
    });
    expect(
      screen.getByRole("dialog", { name: en.drive.new_folder_title }),
    ).toBeTruthy();
  });
});
