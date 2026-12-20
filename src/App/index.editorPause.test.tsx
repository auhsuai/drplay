// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import App from "./index";
import type { TabKey } from "../types";
import { TABS } from "../utils/driveConstants";

const mocks = vi.hoisted(() => ({
  handleTogglePlay: vi.fn(),
  pausePlaybackIfPlaying: vi.fn(),
  sidebarProps: {
    value: null as null | { onTabChange: (tab: unknown) => void },
  },
  invoke: vi.fn(() => Promise.resolve(undefined)),
}));

vi.mock("@tauri-apps/api/core", () => ({
  invoke: mocks.invoke,
  isTauri: () => false,
}));
vi.mock("react-i18next", () => ({
  initReactI18next: { type: "3rdParty", init: () => undefined },
  useTranslation: () => ({
    t: (key: string, fallback?: string) => fallback ?? key,
  }),
}));
vi.mock("../hooks/useAuth", () => ({
  useAuth: () => ({
    isLoggedIn: true,
    isAuthHydrated: true,
    accessToken: "tok",
    userProfile: { name: "Test User", email: "t@example.com", picture: "" },
    handleLoginSuccess: vi.fn(),
    handleLogout: vi.fn(),
  }),
}));
vi.mock("../hooks/useDrive", () => ({
  useDrive: () => ({
    appRootFolder: "root",
    rootFolders: [{ id: "root", name: "Root" }],
    isHydrated: true,
    currentFolderId: "root",
    setCurrentFolderId: vi.fn(),
    currentFolderName: "My Drive",
    setCurrentFolderName: vi.fn(),
    folderHistory: [],
    setFolderHistory: vi.fn(),
    sortOption: "name",
    setSortOption: vi.fn(),
    handleOpenFolder: vi.fn(),
    handleBack: vi.fn(),
    handleBreadcrumbClick: vi.fn(),
    commitRootFolders: vi.fn(() => Promise.resolve(true)),
    handleSelectRootFolder: vi.fn(),
    configError: null,
    configSync: null,
    retryConfigSync: vi.fn(() => Promise.resolve()),
  }),
}));
vi.mock("../hooks/usePlayer", () => ({
  usePlayer: () => ({
    currentTrack: null,
    isPlaying: false,
    isDownloading: false,
    playMode: "normal",
    handlePlayTrack: vi.fn(),
    handleNextTrack: vi.fn(),
    handlePrevTrack: vi.fn(),
    handleTogglePlay: mocks.handleTogglePlay,
    handleTogglePlayMode: vi.fn(),
    handleSetPlayMode: vi.fn(),
    pausePlaybackIfPlaying: mocks.pausePlaybackIfPlaying,
    loadNonce: 0,
  }),
}));
vi.mock("../hooks/useTheme", () => ({
  useTheme: () => ({ theme: "dark", setTheme: vi.fn() }),
}));
vi.mock("../hooks/useServiceWorker", () => ({ useServiceWorker: vi.fn() }));
vi.mock("../hooks/useAppGlobalEvents", () => ({
  useAppGlobalEvents: vi.fn(),
}));
vi.mock("../hooks/useLocateFile", () => ({
  useLocateFile: () => ({ highlightedFileId: null }),
}));
vi.mock("../store/driveStore", () => ({
  useDriveStore: Object.assign(
    () => ({ setIsLoadingTracks: vi.fn(), isLoadingTracks: false }),
    { getState: () => ({ setRootFolders: vi.fn() }) },
  ),
}));
vi.mock("../player/usePlayerCommands", () => ({
  usePlayerCommands: vi.fn(),
}));
vi.mock("../ui/Sidebar/Sidebar", () => ({
  Sidebar: (props: { onTabChange: (tab: unknown) => void }) => {
    mocks.sidebarProps.value = props;
    return <div data-testid="sidebar-stub" />;
  },
}));
vi.mock("../ui/HomeTab/HomeTab", () => ({
  HomeTab: () => <div data-testid="home-tab">HOME</div>,
}));
vi.mock("../ui/AudioEditor/AudioEditorScreen", () => ({
  AudioEditorScreen: () => <div data-testid="editor-mock">EDITOR</div>,
}));
vi.mock("../ui/MainContent/MainContent", () => ({
  MainContent: () => <div data-testid="drive-mock">DRIVE</div>,
}));
vi.mock("../ui/LikedSongs/LikedSongs", () => ({ LikedSongs: () => null }));
vi.mock("../ui/Playlist/PlaylistView", () => ({
  PlaylistView: () => null,
}));
vi.mock("../ui/Settings/SettingsTab", () => ({
  SettingsTab: () => null,
}));
vi.mock("../ui/PlayerBar/PlayerBar", () => ({
  PlayerBar: () => <div data-testid="player-bar-stub" />,
}));
vi.mock("../ui/PlayerBar/QueuePanel", () => ({
  QueuePanel: () => null,
}));
vi.mock("../ui/NowPlaying/NowPlayingView", () => ({
  NowPlayingView: () => null,
}));
vi.mock("../ui/NowPlayingOverlay", () => ({
  NowPlayingOverlay: () => null,
}));
vi.mock("../ui/FolderSelection/FolderSelectionScreen", () => ({
  FolderSelectionScreen: () => null,
}));
vi.mock("../ui/Settings/TrashScreen", () => ({
  TrashScreen: () => null,
}));
vi.mock("../ui/Login/LoginScreen", () => ({
  LoginScreen: () => null,
}));

async function renderApp(): Promise<(tab: TabKey) => Promise<void>> {
  render(<App />);
  await screen.findByTestId("home-tab");
  await waitFor(() => {
    expect(mocks.sidebarProps.value).not.toBeNull();
  });
  const changeTab = mocks.sidebarProps.value?.onTabChange;
  if (!changeTab) throw new Error("sidebar onTabChange missing");
  return async (tab: TabKey) => {
    await act(async () => {
      changeTab(tab);
      await Promise.resolve();
    });
  };
}

describe("App pauses playback when entering Audio Editor", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.sidebarProps.value = null;
  });

  afterEach(() => {
    cleanup();
  });

  it("pauses once on home→audioEditor and never on leaving or non-editor tab changes", async () => {
    const changeTab = await renderApp();
    expect(mocks.pausePlaybackIfPlaying).not.toHaveBeenCalled();

    await changeTab(TABS.audioEditor);
    expect(mocks.pausePlaybackIfPlaying).toHaveBeenCalledTimes(1);
    expect(mocks.handleTogglePlay).not.toHaveBeenCalled();

    // Re-selecting the already active editor tab must not trigger another pause.
    await changeTab(TABS.audioEditor);
    expect(mocks.pausePlaybackIfPlaying).toHaveBeenCalledTimes(1);

    // Leaving editor and switching between non-editor tabs never pauses.
    await changeTab(TABS.myDrive);
    await changeTab(TABS.home);
    await changeTab(TABS.myDrive);
    expect(mocks.pausePlaybackIfPlaying).toHaveBeenCalledTimes(1);
    expect(mocks.handleTogglePlay).not.toHaveBeenCalled();

    // Entering editor again is another entry transition (the hook itself no-ops
    // when already paused, covered by usePlayer.test).
    await changeTab(TABS.audioEditor);
    expect(mocks.pausePlaybackIfPlaying).toHaveBeenCalledTimes(2);
    expect(mocks.handleTogglePlay).not.toHaveBeenCalled();
  });

  it("rapid editor↔other-tab toggling pauses on every entry, never toggles play", async () => {
    const changeTab = await renderApp();

    await changeTab(TABS.audioEditor);
    await changeTab(TABS.home);
    await changeTab(TABS.audioEditor);
    await changeTab(TABS.myDrive);
    await changeTab(TABS.audioEditor);
    await changeTab(TABS.home);

    expect(mocks.pausePlaybackIfPlaying).toHaveBeenCalledTimes(3);
    expect(mocks.handleTogglePlay).not.toHaveBeenCalled();
  });
});
