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
import { MainContent } from "./index";
import type { DriveItem } from "../../../types";
import { useDriveStore } from "../../../store/driveStore";
import { useAuthStore } from "../../../store/authStore";
import {
  requestLibraryCommand,
  resetLibraryCommandsForTests,
} from "../../../utils/libraryCommands";

const ROOT_ID = "telegram--1001";
const PEER_ID = "-1001";
const ACCOUNT = "telegram:42";

interface ScanOptions {
  accountId: string;
  peerId: string;
  signal?: AbortSignal;
  onProgress?: (progress: Record<string, unknown>) => void;
}

const scannerMock = vi.hoisted(() => ({
  calls: [] as Array<{
    options: ScanOptions;
    resolve: (result: "done" | "aborted") => void;
    reject: (err: unknown) => void;
  }>,
}));

vi.mock("../../../utils/telegramScanner", () => ({
  scanTelegramChannel: (options: ScanOptions): Promise<"done" | "aborted"> =>
    new Promise<"done" | "aborted">((resolve, reject) => {
      scannerMock.calls.push({ options, resolve, reject });
    }),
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
  const translate = (
    key: string,
    options?: Record<string, unknown>,
  ): string => {
    const template = resolveKey(key) ?? key;
    return template.replace(/\{\{(\w+)\}\}/g, (_m, name: string) => {
      const value = options?.[name];
      return typeof value === "string" || typeof value === "number"
        ? String(value)
        : "";
    });
  };
  return {
    useTranslation: () => ({ t: translate }),
    initReactI18next: { type: "3rdParty", init: () => {} },
  };
});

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

const { useDriveExplorerMock } = vi.hoisted(() => ({
  useDriveExplorerMock: vi.fn(),
}));

vi.mock("../../../hooks/useDriveExplorer", () => ({
  useDriveExplorer: useDriveExplorerMock,
}));

vi.mock("../components/SongCard", () => ({
  SongCard: ({
    item,
    hideMenu,
    sharedContext,
    onPlay,
  }: {
    item: DriveItem;
    hideMenu?: boolean;
    sharedContext?: boolean;
    onPlay?: (track: NonNullable<DriveItem["trackInfo"]>) => void;
  }) => (
    <button
      type="button"
      data-testid="song-card"
      data-item-id={item.id}
      data-hide-menu={String(hideMenu === true)}
      data-shared-context={String(sharedContext === true)}
      onClick={() => {
        if (item.trackInfo) onPlay?.(item.trackInfo);
      }}
    />
  ),
}));

const { pickerMock, copyMocks, queueMocks } = vi.hoisted(() => ({
  pickerMock: {
    props: null as null | {
      token?: string;
      onSelectFolder?: (folderId: string) => void;
      startAtDriveRoot?: boolean;
      searchModesEnabled?: boolean;
      title?: string;
    },
  },
  copyMocks: { enqueueTelegramCopyTracks: vi.fn() },
  queueMocks: { appendTracksToQueue: vi.fn() },
}));

vi.mock("../../../utils/telegramCopyEnqueue", () => ({
  enqueueTelegramCopyTracks: copyMocks.enqueueTelegramCopyTracks,
}));

vi.mock("../../../store/queueOps", () => ({
  appendTracksToQueue: queueMocks.appendTracksToQueue,
}));

vi.mock("../../FolderSelection/FolderSelectionScreen", () => ({
  FolderSelectionScreen: (props: {
    token?: string;
    onSelectFolder?: (folderId: string) => void;
    startAtDriveRoot?: boolean;
    searchModesEnabled?: boolean;
    title?: string;
  }) => {
    pickerMock.props = props;
    return (
      <button
        type="button"
        data-testid="copy-picker-choose"
        onClick={() => {
          props.onSelectFolder?.("google-dest");
        }}
      />
    );
  },
  MOVE_PICKER_OPEN_ATTR: "data-move-picker-open",
}));

function makeTelegramItems(): DriveItem[] {
  return [
    {
      id: `${PEER_ID}:10`,
      title: "Telegram Song",
      isFolder: false,
      sourceKind: "telegram",
      size: 2048,
      parentId: ROOT_ID,
      capabilities: {
        canDownload: true,
        canEdit: false,
        canAddChildren: false,
        canDelete: false,
      },
      trackInfo: {
        id: `${PEER_ID}:10`,
        title: "Telegram Song",
        artist: "Artist",
        streamUrl: "",
        source: "telegram",
        size: 2048,
        durationSecs: 180,
        originalName: "song.mp3",
        parentId: ROOT_ID,
        parentName: "Channel Music",
      },
    },
  ];
}

function makeExplorerState(
  items: DriveItem[],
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
  token: "tok",
  currentFolderId: ROOT_ID,
  onRefresh: vi.fn(),
  currentTrack: null,
};

function setTelegramRoot(): void {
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
}

function lastScan() {
  const call = scannerMock.calls[scannerMock.calls.length - 1];
  if (!call) throw new Error("expected scan start");
  return call;
}

beforeEach(() => {
  useDriveExplorerMock.mockReset();
  scannerMock.calls.length = 0;
  resetLibraryCommandsForTests();
  setTelegramRoot();
});

afterEach(() => {
  cleanup();
  resetLibraryCommandsForTests();
  act(() => {
    useDriveStore.setState({ rootFolders: [] });
    useAuthStore.setState({
      activeAccountId: null,
      googleConnected: false,
      accessToken: null,
      googleProfile: null,
    });
  });
});

describe("MainContent Telegram root scan status", () => {
  it("starts the scan, keeps scan status silent while cached rows exist, and keeps cached rows visible", () => {
    useDriveExplorerMock.mockReturnValue(
      makeExplorerState(makeTelegramItems()),
    );
    render(<MainContent {...baseProps} />);

    expect(scannerMock.calls).toHaveLength(1);
    expect(scannerMock.calls[0]?.options.accountId).toBe(ACCOUNT);
    expect(scannerMock.calls[0]?.options.peerId).toBe(PEER_ID);
    expect(screen.getByTestId("song-card").getAttribute("data-item-id")).toBe(
      `${PEER_ID}:10`,
    );

    const call = lastScan();
    const status = () => screen.queryByTestId("telegram-scan-status");
    expect(status()).toBeNull();

    act(() => {
      call.options.onProgress?.({
        peerId: PEER_ID,
        phase: "scanning",
        indexedCount: 3,
        mode: "initial",
      });
    });
    expect(status()).toBeNull();

    act(() => {
      call.options.onProgress?.({
        peerId: PEER_ID,
        phase: "waiting",
        indexedCount: 3,
        waitSeconds: 9,
        mode: "initial",
      });
    });
    expect(status()).toBeNull();

    act(() => {
      call.options.onProgress?.({
        peerId: PEER_ID,
        phase: "paused",
        indexedCount: 3,
        mode: "initial",
      });
    });
    expect(status()).toBeNull();

    act(() => {
      call.options.onProgress?.({
        peerId: PEER_ID,
        phase: "done",
        indexedCount: 3,
        mode: "initial",
      });
    });
    expect(status()).toBeNull();
    expect(screen.queryByText(en.telegram_root.up_to_date)).toBeNull();
    expect(screen.getByTestId("song-card")).toBeTruthy();
  });

  it("shows indexed progress while the list is still empty, then hides it on done", () => {
    useDriveExplorerMock.mockReturnValue(makeExplorerState([]));
    render(<MainContent {...baseProps} />);
    const call = lastScan();

    const status = () => screen.getByTestId("telegram-scan-status");
    expect(status().textContent).toContain(
      en.telegram_root.scanning.replace("{{indexed}}", "0"),
    );

    act(() => {
      call.options.onProgress?.({
        peerId: PEER_ID,
        phase: "scanning",
        indexedCount: 3,
        mode: "initial",
      });
    });
    expect(status().textContent).toContain(
      en.telegram_root.scanning.replace("{{indexed}}", "3"),
    );

    act(() => {
      call.options.onProgress?.({
        peerId: PEER_ID,
        phase: "waiting",
        indexedCount: 3,
        waitSeconds: 9,
        mode: "initial",
      });
    });
    expect(status().textContent).toContain(
      en.telegram_root.waiting.replace("{{seconds}}", "9"),
    );

    act(() => {
      call.options.onProgress?.({
        peerId: PEER_ID,
        phase: "paused",
        indexedCount: 3,
        mode: "initial",
      });
    });
    expect(status().textContent).toContain(en.telegram_root.paused);

    act(() => {
      call.options.onProgress?.({
        peerId: PEER_ID,
        phase: "done",
        indexedCount: 3,
        mode: "initial",
      });
    });
    expect(screen.queryByTestId("telegram-scan-status")).toBeNull();
    expect(screen.queryByText(en.telegram_root.up_to_date)).toBeNull();
  });

  it("shows the scan error with a retry button that restarts the scan", async () => {
    useDriveExplorerMock.mockReturnValue(
      makeExplorerState(makeTelegramItems()),
    );
    render(<MainContent {...baseProps} />);
    const call = lastScan();

    await act(async () => {
      call.options.onProgress?.({
        peerId: PEER_ID,
        phase: "error",
        indexedCount: 0,
        errorCode: "network",
        mode: "initial",
      });
      call.reject(new Error("network"));
      await Promise.resolve();
    });

    const status = screen.getByTestId("telegram-scan-status");
    expect(status.textContent).toContain(en.telegram_root.error);
    const retry = screen.getByRole("button", { name: en.common.retry });
    fireEvent.click(retry);
    expect(scannerMock.calls).toHaveLength(2);
    expect(screen.queryByTestId("telegram-scan-status")).toBeNull();
  });

  it("shows the Telegram empty copy when a completed scan indexed nothing", () => {
    useDriveExplorerMock.mockReturnValue(makeExplorerState([]));
    render(<MainContent {...baseProps} />);
    const call = lastScan();

    act(() => {
      call.options.onProgress?.({
        peerId: PEER_ID,
        phase: "done",
        indexedCount: 0,
        mode: "initial",
      });
    });

    expect(screen.getByText(en.telegram_root.empty)).toBeTruthy();
    expect(screen.queryByText(en.drive.no_audio)).toBeNull();
    expect(screen.queryByTestId("telegram-scan-status")).toBeNull();
  });

  it("handles a Telegram root without a peer id gracefully (no scan, empty copy)", () => {
    act(() => {
      useDriveStore.setState({
        rootFolders: [{ id: ROOT_ID, name: "Broken", source: "telegram" }],
      });
    });
    useDriveExplorerMock.mockReturnValue(makeExplorerState([]));
    render(<MainContent {...baseProps} currentFolderName="Broken" />);

    expect(scannerMock.calls).toHaveLength(0);
    expect(screen.queryByTestId("telegram-scan-status")).toBeNull();
    expect(screen.getByText(en.telegram_root.empty)).toBeTruthy();
  });
});

describe("MainContent Telegram root actions", () => {
  it("hides New Folder, Upload, and bulk write actions but keeps bulk download and row menus playable", () => {
    useDriveExplorerMock.mockReturnValue(
      makeExplorerState(makeTelegramItems(), {
        isSelectionMode: true,
        selectedIds: new Set([`${PEER_ID}:10`]),
        exitSelection: vi.fn(),
      }),
    );
    render(<MainContent {...baseProps} />);

    expect(screen.queryByText(en.drive.new_folder)).toBeNull();
    expect(screen.queryByTestId("upload-button")).toBeNull();
    expect(
      screen.queryByRole("button", { name: en.drive.bulk_move }),
    ).toBeNull();
    expect(screen.queryByRole("button", { name: en.drive.delete })).toBeNull();
    expect(screen.getByRole("button", { name: en.menu.download })).toBeTruthy();
    expect(screen.getByTestId("song-card").getAttribute("data-hide-menu")).toBe(
      "false",
    );

    act(() => {
      requestLibraryCommand("newFolder");
    });
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("wires Telegram selection toolbar actions: add to queue and copy to Google Drive", () => {
    copyMocks.enqueueTelegramCopyTracks.mockReset();
    queueMocks.appendTracksToQueue.mockReset();
    act(() => {
      useAuthStore.setState({
        googleConnected: true,
        accessToken: "google-tok",
        googleProfile: { name: "G", email: "g@example.com", picture: "" },
      });
    });
    const exitSelection = vi.fn();
    const setSelectedIds = vi.fn();
    const setIsSelectionMode = vi.fn();
    useDriveExplorerMock.mockReturnValue(
      makeExplorerState(makeTelegramItems(), {
        isSelectionMode: true,
        selectedIds: new Set([`${PEER_ID}:10`]),
        setSelectedIds,
        setIsSelectionMode,
        exitSelection,
      }),
    );
    render(<MainContent {...baseProps} token="google-tok" />);

    const queueButton = screen.getByRole("button", {
      name: en.menu.add_to_queue,
    });
    fireEvent.click(queueButton);
    expect(queueMocks.appendTracksToQueue).toHaveBeenCalledWith([
      expect.objectContaining({
        id: `${PEER_ID}:10`,
        source: "telegram",
      }),
    ]);

    const copyButton = screen.getByRole("button", { name: en.menu.copy_to });
    fireEvent.click(copyButton);
    expect(pickerMock.props?.token).toBe("google-tok");
    expect(pickerMock.props?.startAtDriveRoot).toBe(true);
    fireEvent.click(screen.getByTestId("copy-picker-choose"));
    expect(copyMocks.enqueueTelegramCopyTracks).toHaveBeenCalledWith(
      [
        expect.objectContaining({
          peerId: PEER_ID,
          messageId: 10,
          fileName: "song.mp3",
          totalSize: 2048,
        }),
      ],
      "google-dest",
    );
    expect(exitSelection).toHaveBeenCalled();
  });

  it("hides the copy-to-Google toolbar action when Google is disconnected", () => {
    act(() => {
      useAuthStore.setState({
        googleConnected: false,
        accessToken: null,
        googleProfile: null,
      });
    });
    useDriveExplorerMock.mockReturnValue(
      makeExplorerState(makeTelegramItems(), {
        isSelectionMode: true,
        selectedIds: new Set([`${PEER_ID}:10`]),
      }),
    );
    render(<MainContent {...baseProps} token={null} />);
    expect(screen.queryByRole("button", { name: en.menu.copy_to })).toBeNull();
  });

  it("forwards a Telegram track to the player with the Telegram context queue", () => {
    const onPlay = vi.fn();
    useDriveExplorerMock.mockReturnValue(
      makeExplorerState(makeTelegramItems()),
    );
    render(<MainContent {...baseProps} onPlay={onPlay} />);
    fireEvent.click(screen.getByTestId("song-card"));
    expect(onPlay).toHaveBeenCalledTimes(1);
    expect(onPlay).toHaveBeenCalledWith(
      expect.objectContaining({ id: `${PEER_ID}:10`, source: "telegram" }),
      [expect.objectContaining({ id: `${PEER_ID}:10`, source: "telegram" })],
    );
  });

  it("still plays Google root rows unchanged", () => {
    const onPlay = vi.fn();
    act(() => {
      useDriveStore.setState({
        rootFolders: [{ id: "google-root", name: "My Drive" }],
      });
    });
    useDriveExplorerMock.mockReturnValue(
      makeExplorerState([
        {
          id: "g-1",
          title: "Google Song",
          isFolder: false,
          trackInfo: {
            id: "g-1",
            title: "Google Song",
            artist: "",
            streamUrl: "",
            size: 1000,
            originalName: "google.mp3",
          },
        },
      ]),
    );
    render(
      <MainContent
        {...baseProps}
        currentFolderId="google-root"
        currentFolderName="My Drive"
        onPlay={onPlay}
      />,
    );
    fireEvent.click(screen.getByTestId("song-card"));
    expect(onPlay).toHaveBeenCalledTimes(1);
    expect(scannerMock.calls).toHaveLength(0);
  });
});
