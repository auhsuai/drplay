import { vi } from "vitest";

// Shared state for App-level mocks: authState is MUTABLE so tests can flip
// login state mid-test (logout -> login session-key contract).
export const defaultUserProfile = {
  name: "Test User",
  email: "test@example.com",
  picture: "",
};

export const mocks = {
  authState: {
    isLoggedIn: true,
    isAuthHydrated: true,
    accessTokenOverride: undefined as string | null | undefined,
    primaryProvider: null as "google" | "telegram" | null,
    activeAccountId: null as string | null,
    googleConnected: true,
    googleProfile: null as {
      name: string;
      email: string;
      picture: string;
    } | null,
    telegramConnected: false,
    telegramProfile: null as {
      id: number;
      firstName: string | null;
      lastName: string | null;
      fullName: string;
      username: string | null;
      avatarDataUrl: string | null;
    } | null,
    userProfile: {
      name: "Test User",
      email: "test@example.com",
      picture: "",
    } as { name: string; email: string; picture: string } | null,
  },
  disconnectGoogle: vi.fn(() => Promise.resolve()),
  disconnectTelegram: vi.fn(() => Promise.resolve()),
  handleLogout: vi.fn(() => Promise.resolve()),
  // Mutable drive values so the gate-hydration tests can flip them between
  // renders (defaults keep every pre-existing test on the old happy path).
  driveState: {
    value: {
      appRootFolder: "root" as string | null,
      isHydrated: true,
      rootFolders: [] as { id: string; name: string }[],
      currentFolderId: "root",
    },
  },
  // Handlers live in a mutable holder so a test can swap them between
  // renders and prove the App-level ref-delegate wrappers reach the
  // LATEST handlers (F1 — PlayerBar memo comparator ignores handlers).
  playerHandlers: {
    value: {
      handleTogglePlay: vi.fn(),
      handleNextTrack: vi.fn(),
      handlePrevTrack: vi.fn(),
      handleTogglePlayMode: vi.fn(),
    },
  },
  lastLogoutExt: { value: null as null | (() => void) },
  // Stable store action so logout-cleanup assertions can target the one
  // instance the getState() shim exposes.
  setRootFolders: vi.fn(),
  // Latest onLogoutExt callback App registered (captured by the useAuth
  // mock below) so logout-cleanup tests can invoke it directly.
  // Counts HomeTab mounts made with a non-null token ("session mounts").
  // The token-null remount that fires on logout is the intended data wipe
  // and is deliberately NOT counted — see the keep-alive describe below.
  homeMounts: { value: 0 },
  sidebarProps: {
    value: null as null | {
      onTabChange: (tab: unknown) => void;
      onLogout?: () => void;
      userProfile?: {
        name: string;
        email: string;
        picture: string;
      } | null;
    },
  },
  invoke: vi.fn(() => Promise.resolve(undefined)),
  useAuth: vi.fn((onLogoutExt?: () => void) => {
    mocks.lastLogoutExt.value = onLogoutExt ?? null;
    const accessToken =
      mocks.authState.accessTokenOverride !== undefined
        ? mocks.authState.accessTokenOverride
        : mocks.authState.isLoggedIn
          ? "tok"
          : null;
    return {
      isLoggedIn: mocks.authState.isLoggedIn,
      isAuthHydrated: mocks.authState.isAuthHydrated,
      // Mirrors real useAuth: logout clears the access token, login restores it.
      accessToken,
      userProfile: mocks.authState.userProfile,
      googleConnected: accessToken !== null && mocks.authState.googleConnected,
      googleProfile: mocks.authState.googleProfile,
      telegramAvailable: false,
      telegramConnected: mocks.authState.telegramConnected,
      telegramProfile: mocks.authState.telegramProfile,
      primaryProvider: mocks.authState.primaryProvider,
      activeAccountId: mocks.authState.activeAccountId,
      handleLoginSuccess: vi.fn(),
      handleLogout: mocks.handleLogout,
      connectTelegramSuccess: vi.fn(),
      disconnectGoogle: mocks.disconnectGoogle,
      disconnectTelegram: mocks.disconnectTelegram,
      switchActiveAccount: vi.fn(() => true),
      connectGoogleAccount: vi.fn(() => Promise.resolve(null)),
    };
  }),
  useDrive: vi.fn(() => ({
    appRootFolder: mocks.driveState.value.appRootFolder,
    rootFolders: mocks.driveState.value.rootFolders,
    isHydrated: mocks.driveState.value.isHydrated,
    setAppRootFolder: vi.fn(),
    currentFolderId: mocks.driveState.value.currentFolderId,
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
  })),
  usePlayer: vi.fn(() => ({
    currentTrack: null,
    isPlaying: false,
    isDownloading: false,
    playMode: "normal",
    handlePlayTrack: vi.fn(),
    handleNextTrack: vi.fn(),
    handlePrevTrack: vi.fn(),
    handleTogglePlay: vi.fn(),
    pausePlaybackIfPlaying: vi.fn(),
    handleTogglePlayMode: vi.fn(),
    loadNonce: 0,
  })),
  useTheme: vi.fn(() => ({ theme: "dark", setTheme: vi.fn() })),
  useServiceWorker: vi.fn(),
  useAppGlobalEvents: vi.fn(),
  useLocateFile: vi.fn(() => ({ highlightedFileId: null })),
  useDriveStore: Object.assign(
    vi.fn(() => ({
      setIsLoadingTracks: vi.fn(),
      isLoadingTracks: false,
    })),
    {
      getState: () => ({ setRootFolders: mocks.setRootFolders }),
    },
  ),
};
