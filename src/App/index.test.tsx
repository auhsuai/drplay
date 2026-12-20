// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import App, { loadMinimizeToTrayState } from "./index";
import type { TabKey } from "../types";
import {
  TABS,
  VIRTUAL_ROOT_ID,
  VIRTUAL_ROOT_NAME,
} from "../utils/driveConstants";
import { DEBUG_EVENTS } from "../ui/debug/debugEvents";
import {
  LS_CURRENT_FOLDER_ID,
  LS_CURRENT_FOLDER_NAME,
  LS_FOLDER_HISTORY,
  LS_ROOT_FOLDER,
} from "../appUiState";
import {
  ROOT_FOLDERS_KEY,
  ROOT_FOLDERS_UPDATED_KEY,
  ROOT_FOLDER_KEY,
  accountRootFolderKey,
  accountRootFoldersKey,
  accountSortOptionKey,
  accountDbNavStateKey,
  SORT_OPTION_KEY,
} from "../utils/storageKeys";

// Shared state for App-level mocks: hoisted so vi.mock factories (which are
// hoisted above imports) can reach it. authState is MUTABLE so tests can flip
// login state mid-test (logout -> login session-key contract).
const defaultUserProfile = {
  name: "Test User",
  email: "test@example.com",
  picture: "",
};

const mocks = vi.hoisted(() => {
  const authState = {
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
  };
  const disconnectGoogle = vi.fn(() => Promise.resolve());
  const disconnectTelegram = vi.fn(() => Promise.resolve());
  const handleLogout = vi.fn(() => Promise.resolve());
  // Mutable drive values so the gate-hydration tests can flip them between
  // renders (defaults keep every pre-existing test on the old happy path).
  const driveState = {
    value: {
      appRootFolder: "root" as string | null,
      isHydrated: true,
      rootFolders: [] as { id: string; name: string }[],
      currentFolderId: "root",
    },
  };
  // Handlers live in a mutable holder so a test can swap them between
  // renders and prove the App-level ref-delegate wrappers reach the
  // LATEST handlers (F1 — PlayerBar memo comparator ignores handlers).
  const playerHandlers = {
    value: {
      handleTogglePlay: vi.fn(),
      handleNextTrack: vi.fn(),
      handlePrevTrack: vi.fn(),
      handleTogglePlayMode: vi.fn(),
    },
  };
  const lastLogoutExt = { value: null as null | (() => void) };
  // Stable store action so logout-cleanup assertions can target the one
  // instance the getState() shim exposes.
  const setRootFolders = vi.fn();
  return {
    authState,
    driveState,
    playerHandlers,
    // Latest onLogoutExt callback App registered (captured by the useAuth
    // mock below) so logout-cleanup tests can invoke it directly.
    lastLogoutExt,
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
    setRootFolders,
    disconnectGoogle,
    disconnectTelegram,
    handleLogout,
    invoke: vi.fn(() => Promise.resolve(undefined)),
    useAuth: vi.fn((onLogoutExt?: () => void) => {
      lastLogoutExt.value = onLogoutExt ?? null;
      const accessToken =
        authState.accessTokenOverride !== undefined
          ? authState.accessTokenOverride
          : authState.isLoggedIn
            ? "tok"
            : null;
      return {
        isLoggedIn: authState.isLoggedIn,
        isAuthHydrated: authState.isAuthHydrated,
        // Mirrors real useAuth: logout clears the access token, login restores it.
        accessToken,
        userProfile: authState.userProfile,
        googleConnected: accessToken !== null && authState.googleConnected,
        googleProfile: authState.googleProfile,
        telegramAvailable: false,
        telegramConnected: authState.telegramConnected,
        telegramProfile: authState.telegramProfile,
        primaryProvider: authState.primaryProvider,
        activeAccountId: authState.activeAccountId,
        handleLoginSuccess: vi.fn(),
        handleLogout,
        connectTelegramSuccess: vi.fn(),
        disconnectGoogle,
        disconnectTelegram,
        switchActiveAccount: vi.fn(() => true),
        connectGoogleAccount: vi.fn(() => Promise.resolve(null)),
      };
    }),
    useDrive: vi.fn(() => ({
      appRootFolder: driveState.value.appRootFolder,
      rootFolders: driveState.value.rootFolders,
      isHydrated: driveState.value.isHydrated,
      setAppRootFolder: vi.fn(),
      currentFolderId: driveState.value.currentFolderId,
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
        getState: () => ({ setRootFolders }),
      },
    ),
  };
});

// `isTauri` is part of the stub for the same reason `initReactI18next` is: the
// real `src/i18n.ts` calls it when the language finishes loading (tray labels),
// and there is no Tauri bridge in jsdom.
vi.mock("@tauri-apps/api/core", () => ({
  invoke: mocks.invoke,
  isTauri: () => false,
}));

// App now consumes react-i18next (Suspense fallback + unknown-tab label);
// stub useTranslation to return the fallback passed to t(), matching every
// other component test in the repo.
//
// `initReactI18next` is part of the stub because `src/i18n.ts` calls
// `i18n.use(initReactI18next)` at module load, and App now reaches that module
// through the account-sync hook (which reads the sync settings allowlist). The
// shape i18next's `use()` validates is `{ type: "3rdParty", init }`.
vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, fallback?: string) => fallback ?? key,
  }),
  initReactI18next: { type: "3rdParty", init: () => undefined },
}));

vi.mock("../hooks/useAuth", () => ({ useAuth: mocks.useAuth }));
vi.mock("../hooks/useDrive", () => ({ useDrive: mocks.useDrive }));
vi.mock("../hooks/usePlayer", () => ({ usePlayer: mocks.usePlayer }));
vi.mock("../hooks/useTheme", () => ({ useTheme: mocks.useTheme }));
vi.mock("../hooks/useServiceWorker", () => ({
  useServiceWorker: mocks.useServiceWorker,
}));
vi.mock("../hooks/useAppGlobalEvents", () => ({
  useAppGlobalEvents: mocks.useAppGlobalEvents,
}));
vi.mock("../hooks/useLocateFile", () => ({
  useLocateFile: mocks.useLocateFile,
}));
vi.mock("../store/driveStore", () => ({ useDriveStore: mocks.useDriveStore }));

// Sidebar stub captures the live props so tests can switch tabs like a real
// click and renders the real bottom profile section for profile assertions.
vi.mock("../ui/Sidebar/Sidebar", async () => {
  const { UserProfileSection } =
    await import("../ui/Sidebar/UserProfileSection");
  return {
    Sidebar: (props: {
      onTabChange: (tab: unknown) => void;
      activeTab: TabKey;
      isSidebarOpen: boolean;
      userProfile?: { name: string; email: string; picture: string } | null;
      onLogout?: () => void;
    }) => {
      mocks.sidebarProps.value = props;
      return (
        <div data-testid="sidebar-stub">
          <UserProfileSection
            userProfile={props.userProfile}
            onLogout={props.onLogout}
            isSidebarOpen={props.isSidebarOpen}
            activeTab={props.activeTab}
            onTabChange={(tab) => {
              props.onTabChange(tab);
            }}
          />
        </div>
      );
    },
  };
});
vi.mock("../ui/NowPlaying/NowPlayingView", () => ({
  NowPlayingView: () => null,
}));
vi.mock("../ui/PlayerBar/PlayerBar", () => ({ PlayerBar: () => null }));
// AppShell renders the queue drawer directly now (it no longer rides inside
// PlayerBar): the real QueuePanel drags MoreMenu → src/i18n, which calls
// i18n.use(initReactI18next) on the stubbed react-i18next module. The drawer
// itself is covered by QueuePanel.test.tsx + AppShell.test.tsx.
vi.mock("../ui/PlayerBar/QueuePanel", () => ({ QueuePanel: () => null }));
vi.mock("../ui/FolderSelection/FolderSelectionScreen", () => ({
  FolderSelectionScreen: () => <div data-testid="folder-picker-stub" />,
}));
vi.mock("../ui/FolderSelection/RootFolderSetupFlow", () => ({
  RootFolderSetupFlow: () => <div data-testid="root-setup-flow-stub" />,
}));
vi.mock("../ui/Settings/TrashScreen", () => ({ TrashScreen: () => null }));
vi.mock("../ui/Login/LoginScreen", () => ({
  LoginScreen: () => <div data-testid="login-screen-stub" />,
}));
vi.mock("../ui/MainContent/MainContent", () => ({
  MainContent: () => <div data-testid="main-content" />,
}));
vi.mock("../ui/LikedSongs/LikedSongs", () => ({ LikedSongs: () => null }));
vi.mock("../ui/Playlist/PlaylistView", () => ({ PlaylistView: () => null }));
vi.mock("../ui/Settings/SettingsTab", () => ({ SettingsTab: () => null }));

// HomeTab mock counts MOUNTS (not renders): useEffect with [] runs once per
// mount, so tab switches that only re-render the parent cannot inflate it.
vi.mock("../ui/HomeTab/HomeTab", async () => {
  const { useEffect } = await import("react");
  return {
    HomeTab: ({ token }: { token?: string | null }) => {
      useEffect(() => {
        if (token) mocks.homeMounts.value += 1;
        // eslint-disable-next-line react-hooks/exhaustive-deps -- mount counter: must run exactly once per mount, token changes must NOT recount
      }, []);
      return <div data-testid="home-tab">HOME</div>;
    },
  };
});

// Lazy-useState initializer for the minimize-to-tray preference. Extracted
// from the inline initializer so the localStorage contract (default on first
// launch, strict 'true' match, tolerate blocked storage) is testable without
// mounting the whole lazy-loaded app tree.
describe("loadMinimizeToTrayState", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    localStorage.clear();
  });

  it("defaults to true when the key is missing (first launch — tray minimized)", () => {
    expect(loadMinimizeToTrayState()).toBe(true);
  });

  it("returns true when the stored value is exactly 'true'", () => {
    localStorage.setItem("drplay_minimize_to_tray", "true");
    expect(loadMinimizeToTrayState()).toBe(true);
  });

  it("returns false for any other stored value ('false' / corrupt)", () => {
    localStorage.setItem("drplay_minimize_to_tray", "false");
    expect(loadMinimizeToTrayState()).toBe(false);
    localStorage.setItem("drplay_minimize_to_tray", "garbage");
    expect(loadMinimizeToTrayState()).toBe(false);
  });

  it("falls back to true when localStorage.getItem throws (SecurityError)", () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new DOMException("blocked", "SecurityError");
    });

    expect(loadMinimizeToTrayState()).toBe(true);
  });
});

// B20-2 regression: onLogoutExt used to run 4 removeItem calls inside ONE try
// block — the first SecurityError aborted the remaining 3, so the next account
// could inherit stale folder state. Each key now goes through the SSOT helper
// independently: one blocked key must not skip the other three.
describe("onLogoutExt folder-state cleanup (B20-2)", () => {
  beforeEach(() => {
    mocks.lastLogoutExt.value = null;
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("attempts every root/nav-key removal even when the first removeItem throws", () => {
    render(<App />);
    const onLogoutExt = mocks.lastLogoutExt.value;
    if (onLogoutExt === null)
      throw new Error("expected App to register an onLogoutExt callback");

    const removeSpy = vi
      .spyOn(Storage.prototype, "removeItem")
      .mockImplementationOnce(() => {
        throw new DOMException("blocked", "SecurityError");
      });

    act(() => {
      onLogoutExt();
    });

    expect(removeSpy).toHaveBeenCalledWith(LS_ROOT_FOLDER);
    expect(removeSpy).toHaveBeenCalledWith(ROOT_FOLDERS_KEY);
    expect(removeSpy).toHaveBeenCalledWith(ROOT_FOLDERS_UPDATED_KEY);
    expect(removeSpy).toHaveBeenCalledWith(LS_CURRENT_FOLDER_ID);
    expect(removeSpy).toHaveBeenCalledWith(LS_CURRENT_FOLDER_NAME);
    expect(removeSpy).toHaveBeenCalledWith(LS_FOLDER_HISTORY);
  });

  it("preserves account-scoped root/nav/sort keys while removing legacy unscoped keys", () => {
    const account = "a@example.com";
    localStorage.setItem(accountRootFolderKey(account), "root-A");
    localStorage.setItem(
      accountRootFoldersKey(account),
      JSON.stringify([{ id: "root-A", name: "Root A" }]),
    );
    localStorage.setItem(accountSortOptionKey(account), "name");
    localStorage.setItem(accountDbNavStateKey(account), "scoped-nav");
    localStorage.setItem(ROOT_FOLDER_KEY, "legacy-root");
    localStorage.setItem(ROOT_FOLDERS_KEY, "[]");
    localStorage.setItem(SORT_OPTION_KEY, "legacy-sort");

    render(<App />);
    const onLogoutExt = mocks.lastLogoutExt.value;
    if (onLogoutExt === null)
      throw new Error("expected App to register an onLogoutExt callback");
    act(() => {
      onLogoutExt();
    });

    expect(localStorage.getItem(accountRootFolderKey(account))).toBe("root-A");
    expect(localStorage.getItem(accountRootFoldersKey(account))).not.toBeNull();
    expect(localStorage.getItem(accountSortOptionKey(account))).toBe("name");
    expect(localStorage.getItem(accountDbNavStateKey(account))).toBe(
      "scoped-nav",
    );
    expect(localStorage.getItem(ROOT_FOLDER_KEY)).toBeNull();
    expect(localStorage.getItem(SORT_OPTION_KEY)).toBeNull();
    localStorage.clear();
  });
});

// Regression: HomeTab was conditionally rendered (`activeTab === home ?
// <HomeTab/> : ...`), so every tab switch unmounted it and the mount-effect
// refetched all home data (Recently Added etc.). The fix keeps HomeTab always
// mounted and hides it with display:none, keyed by login session so
// logout -> login still remounts cleanly.
describe("HomeTab keep-alive across tab switches", () => {
  beforeEach(() => {
    mocks.homeMounts.value = 0;
    mocks.authState.isLoggedIn = true;
  });

  afterEach(() => {
    cleanup();
  });

  it("(a) home -> myDrive -> home keeps HomeTab mounted (no refetch remount)", async () => {
    render(<App />);
    await waitFor(() => {
      expect(mocks.homeMounts.value).toBe(1);
    });

    await act(async () => {
      mocks.sidebarProps.value?.onTabChange(TABS.myDrive);
      await Promise.resolve();
    });
    await screen.findByTestId("main-content");
    await act(async () => {
      mocks.sidebarProps.value?.onTabChange(TABS.home);
      await Promise.resolve();
    });
    await screen.findByTestId("home-tab");

    await waitFor(() => {
      expect(mocks.homeMounts.value).toBe(1);
    });
  });

  it("(b) home -> likedSongs -> home keeps HomeTab mounted", async () => {
    render(<App />);
    await waitFor(() => {
      expect(mocks.homeMounts.value).toBe(1);
    });

    await act(async () => {
      mocks.sidebarProps.value?.onTabChange(TABS.likedSongs);
      await Promise.resolve();
    });
    await act(async () => {
      mocks.sidebarProps.value?.onTabChange(TABS.home);
      await Promise.resolve();
    });
    await screen.findByTestId("home-tab");

    await waitFor(() => {
      expect(mocks.homeMounts.value).toBe(1);
    });
  });

  it("(c) logout then login remounts HomeTab with a fresh session", async () => {
    const { rerender } = render(<App />);
    await waitFor(() => {
      expect(mocks.homeMounts.value).toBe(1);
    });

    mocks.authState.isLoggedIn = false;
    await act(async () => {
      rerender(<App />);
      await Promise.resolve();
    });
    mocks.authState.isLoggedIn = true;
    await act(async () => {
      rerender(<App />);
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(mocks.homeMounts.value).toBe(2);
    });
  });

  it("(d) HomeTab stays in the DOM hidden while another tab is active", async () => {
    render(<App />);
    await screen.findByTestId("home-tab");

    await act(async () => {
      mocks.sidebarProps.value?.onTabChange(TABS.myDrive);
      await Promise.resolve();
    });
    await screen.findByTestId("main-content");

    const homeTab = screen.getByTestId("home-tab");
    expect(homeTab).toBeTruthy();
    const homeParent = homeTab.parentElement;
    expect(homeParent).not.toBeNull();
    if (homeParent) {
      expect(homeParent.className).toContain("hidden");
    }

    await act(async () => {
      mocks.sidebarProps.value?.onTabChange(TABS.home);
      await Promise.resolve();
    });
    const homeParent2 = screen.getByTestId("home-tab").parentElement;
    expect(homeParent2).not.toBeNull();
    if (homeParent2) {
      expect(homeParent2.className).not.toContain("hidden");
    }
  });
});

describe("App debug skeleton trigger (DEV only)", () => {
  afterEach(() => {
    cleanup();
  });

  // The useDriveStore mock returns a fresh object per call; grab the setters
  // from the LAST render (the one this test mounted).
  function lastStoreSetters() {
    const results = mocks.useDriveStore.mock.results;
    const store = results[results.length - 1]?.value as
      { setIsLoadingTracks: ReturnType<typeof vi.fn> } | undefined;
    if (store === undefined) throw new Error("expected useDriveStore call");
    return store.setIsLoadingTracks;
  }

  it("flips setIsLoadingTracks(true) when the SKELETON event targets main-content", () => {
    render(<App />);
    const setIsLoadingTracks = lastStoreSetters();

    act(() => {
      window.dispatchEvent(
        new CustomEvent(DEBUG_EVENTS.SKELETON, {
          detail: { target: "main-content" },
        }),
      );
    });

    expect(setIsLoadingTracks).toHaveBeenCalledWith(true);
  });

  it("ignores SKELETON events targeting another view (no store write)", () => {
    render(<App />);
    const setIsLoadingTracks = lastStoreSetters();

    act(() => {
      window.dispatchEvent(
        new CustomEvent(DEBUG_EVENTS.SKELETON, {
          detail: { target: "trash" },
        }),
      );
    });

    expect(setIsLoadingTracks).not.toHaveBeenCalled();
  });

  it("ignores a raw SKELETON event with an unknown target (no crash)", () => {
    render(<App />);
    const setIsLoadingTracks = lastStoreSetters();

    expect(() => {
      act(() => {
        window.dispatchEvent(
          new CustomEvent(DEBUG_EVENTS.SKELETON, {
            detail: { target: "unknown" },
          }),
        );
      });
    }).not.toThrow();
    expect(setIsLoadingTracks).not.toHaveBeenCalled();
  });

  it("removes the listener on unmount (no crash on a later dispatch)", () => {
    const { unmount } = render(<App />);
    unmount();

    expect(() => {
      act(() => {
        window.dispatchEvent(
          new CustomEvent(DEBUG_EVENTS.SKELETON, {
            detail: { target: "main-content" },
          }),
        );
      });
    }).not.toThrow();
  });
});

// P2-04-8/P2-04-9: App must thread the hydration flags through to the gates,
// so neither overlay paints before its store hydrate has settled.
describe("Gate hydration wiring (P2-04-8/P2-04-9)", () => {
  afterEach(() => {
    cleanup();
    mocks.driveState.value.appRootFolder = "root";
    mocks.driveState.value.isHydrated = true;
    mocks.authState.isAuthHydrated = true;
    mocks.authState.isLoggedIn = true;
  });

  it("P2-04-8: setup flow stays hidden while drive is hydrating, appears once it settles with no root", async () => {
    mocks.driveState.value.appRootFolder = null;
    mocks.driveState.value.isHydrated = false;
    const { rerender } = render(<App />);

    expect(screen.queryByTestId("root-setup-flow-stub")).toBeNull();

    mocks.driveState.value.isHydrated = true;
    await act(async () => {
      rerender(<App />);
      await Promise.resolve();
    });

    expect(screen.getByTestId("root-setup-flow-stub")).toBeTruthy();
  });

  it("P2-04-9: login overlay stays hidden until auth hydration settles", async () => {
    mocks.authState.isLoggedIn = false;
    mocks.authState.isAuthHydrated = false;
    const { rerender } = render(<App />);

    expect(screen.queryByTestId("login-screen-stub")).toBeNull();

    mocks.authState.isAuthHydrated = true;
    await act(async () => {
      rerender(<App />);
      await Promise.resolve();
    });

    expect(screen.getByTestId("login-screen-stub")).toBeTruthy();
  });
});

describe("Telegram-only session shell (Slice 3A, slice 2 QA B1)", () => {
  afterEach(() => {
    cleanup();
    mocks.driveState.value.appRootFolder = "root";
    mocks.driveState.value.isHydrated = true;
    mocks.authState.isLoggedIn = true;
    mocks.authState.isAuthHydrated = true;
    mocks.authState.accessTokenOverride = undefined;
    mocks.authState.primaryProvider = null;
    mocks.authState.activeAccountId = null;
    mocks.authState.googleConnected = true;
    mocks.authState.googleProfile = null;
    mocks.authState.telegramConnected = false;
    mocks.authState.telegramProfile = null;
    mocks.authState.userProfile = {
      name: defaultUserProfile.name,
      email: defaultUserProfile.email,
      picture: defaultUserProfile.picture,
    };
  });

  function setTelegramOnlySession(): void {
    mocks.authState.isLoggedIn = true;
    mocks.authState.isAuthHydrated = true;
    mocks.authState.accessTokenOverride = null;
    mocks.authState.primaryProvider = "telegram";
    mocks.authState.activeAccountId = "telegram:42";
    mocks.authState.telegramConnected = true;
    mocks.authState.userProfile = {
      name: "An Nguyen",
      email: "@an",
      picture: "",
    };
    mocks.driveState.value.isHydrated = true;
  }

  it("opens the root setup flow with no root and locks the app shell behind it", async () => {
    setTelegramOnlySession();
    mocks.driveState.value.appRootFolder = null;

    render(<App />);
    await act(async () => {
      await Promise.resolve();
    });

    expect(screen.queryByTestId("login-screen-stub")).toBeNull();
    expect(screen.getByTestId("root-setup-flow-stub")).toBeTruthy();
    expect(screen.queryByTestId("config-unavailable-gate")).toBeNull();

    const shell = screen.getByTestId("sidebar-stub")
      .parentElement as HTMLElement;
    expect(shell.getAttribute("aria-hidden")).toBe("true");
    expect(shell.hasAttribute("inert")).toBe(true);
  });

  it("with a configured root keeps the app shell interactive and passes the telegram profile to Sidebar", async () => {
    setTelegramOnlySession();
    mocks.driveState.value.appRootFolder = "root";

    render(<App />);
    await act(async () => {
      await Promise.resolve();
    });

    expect(screen.queryByTestId("login-screen-stub")).toBeNull();
    expect(screen.queryByTestId("root-setup-flow-stub")).toBeNull();
    expect(screen.queryByTestId("config-unavailable-gate")).toBeNull();

    const shell = screen.getByTestId("sidebar-stub")
      .parentElement as HTMLElement;
    expect(shell.getAttribute("aria-hidden")).toBe("false");
    expect(shell.hasAttribute("inert")).toBe(false);
    expect(mocks.sidebarProps.value?.userProfile).toEqual({
      name: "An Nguyen",
      email: "@an",
      picture: "",
    });
  });
});

describe("Sidebar profile follows the active library account", () => {
  const googleProfile = {
    name: "An Ng",
    email: "an@example.com",
    picture: "https://example.com/g.jpg",
  };
  const telegramProfile = {
    id: 42,
    firstName: "Nguyen Tan",
    lastName: "An",
    fullName: "Nguyen Tan An",
    username: "nguyen_tan_an",
    avatarDataUrl: "data:image/jpeg;base64,TG",
  };
  const telegramUserProfile = {
    name: "Nguyen Tan An",
    email: "@nguyen_tan_an",
    picture: "data:image/jpeg;base64,TG",
  };

  function setBothSourcesActive(activeAccountId: string): void {
    mocks.authState.isLoggedIn = true;
    mocks.authState.isAuthHydrated = true;
    mocks.authState.accessTokenOverride = "tok";
    mocks.authState.primaryProvider = "google";
    mocks.authState.activeAccountId = activeAccountId;
    mocks.authState.googleConnected = true;
    mocks.authState.googleProfile = googleProfile;
    mocks.authState.telegramConnected = true;
    mocks.authState.telegramProfile = telegramProfile;
    // Primary display profile stays Google even when Telegram is active.
    mocks.authState.userProfile = googleProfile;
  }

  beforeEach(() => {
    mocks.disconnectGoogle.mockClear();
    mocks.disconnectTelegram.mockClear();
    mocks.handleLogout.mockClear();
  });

  afterEach(() => {
    cleanup();
    mocks.authState.isLoggedIn = true;
    mocks.authState.isAuthHydrated = true;
    mocks.authState.accessTokenOverride = undefined;
    mocks.authState.primaryProvider = null;
    mocks.authState.activeAccountId = null;
    mocks.authState.googleConnected = true;
    mocks.authState.googleProfile = null;
    mocks.authState.telegramConnected = false;
    mocks.authState.telegramProfile = null;
    mocks.authState.userProfile = {
      name: defaultUserProfile.name,
      email: defaultUserProfile.email,
      picture: defaultUserProfile.picture,
    };
  });

  it("shows the Google profile and signs out only Google when Google is active", () => {
    setBothSourcesActive("an@example.com");
    render(<App />);

    expect(mocks.sidebarProps.value?.userProfile).toEqual(googleProfile);
    expect(screen.getByAltText("common.profile_alt").getAttribute("src")).toBe(
      googleProfile.picture,
    );
    expect(screen.getByText("An Ng")).toBeTruthy();
    expect(screen.getByText("an@example.com")).toBeTruthy();

    fireEvent.click(screen.getByTitle("sidebar.log_out"));
    expect(mocks.disconnectGoogle).toHaveBeenCalledTimes(1);
    expect(mocks.disconnectTelegram).not.toHaveBeenCalled();
    expect(mocks.handleLogout).not.toHaveBeenCalled();
  });

  it("shows the Telegram profile and signs out only Telegram when Telegram is active", () => {
    setBothSourcesActive("telegram:42");
    render(<App />);

    expect(mocks.sidebarProps.value?.userProfile).toEqual(telegramUserProfile);
    expect(screen.getByAltText("common.profile_alt").getAttribute("src")).toBe(
      telegramUserProfile.picture,
    );
    expect(screen.getByText("Nguyen Tan An")).toBeTruthy();
    expect(screen.getByText("@nguyen_tan_an")).toBeTruthy();
    expect(screen.queryByText("An Ng")).toBeNull();

    fireEvent.click(screen.getByTitle("sidebar.log_out"));
    expect(mocks.disconnectTelegram).toHaveBeenCalledTimes(1);
    expect(mocks.disconnectGoogle).not.toHaveBeenCalled();
    expect(mocks.handleLogout).not.toHaveBeenCalled();
  });

  it("updates the profile and sign-out target immediately when the active library switches", () => {
    setBothSourcesActive("an@example.com");
    const { rerender } = render(<App />);
    expect(mocks.sidebarProps.value?.userProfile).toEqual(googleProfile);
    const profileText = screen.getByText("An Ng");
    expect(profileText).toBeTruthy();

    mocks.authState.activeAccountId = "telegram:42";
    act(() => {
      rerender(<App />);
    });
    expect(mocks.sidebarProps.value?.userProfile).toEqual(telegramUserProfile);
    // Same mounted sidebar node updated in place — no reload/remount.
    expect(screen.getByText("Nguyen Tan An")).toBe(profileText);
    expect(screen.getByText("@nguyen_tan_an")).toBeTruthy();
    expect(screen.queryByText("An Ng")).toBeNull();
    expect(screen.getByAltText("common.profile_alt").getAttribute("src")).toBe(
      telegramUserProfile.picture,
    );

    fireEvent.click(screen.getByTitle("sidebar.log_out"));
    expect(mocks.disconnectTelegram).toHaveBeenCalledTimes(1);
    expect(mocks.disconnectGoogle).not.toHaveBeenCalled();

    mocks.authState.activeAccountId = "an@example.com";
    act(() => {
      rerender(<App />);
    });
    expect(mocks.sidebarProps.value?.userProfile).toEqual(googleProfile);
    expect(screen.getByText("An Ng")).toBe(profileText);
    expect(screen.getByText("an@example.com")).toBeTruthy();
  });
});

describe("handleTabChange My Drive landing", () => {
  afterEach(() => {
    cleanup();
    mocks.driveState.value.rootFolders = [];
    mocks.driveState.value.currentFolderId = "root";
  });

  function lastDriveSetters() {
    const results = mocks.useDrive.mock.results;
    const drive = results[results.length - 1]?.value as
      | {
          setCurrentFolderId: ReturnType<typeof vi.fn>;
          setCurrentFolderName: ReturnType<typeof vi.fn>;
          setFolderHistory: ReturnType<typeof vi.fn>;
        }
      | undefined;
    if (drive === undefined) throw new Error("expected useDrive call");
    return drive;
  }

  async function clickMyDrive() {
    await act(async () => {
      mocks.sidebarProps.value?.onTabChange(TABS.myDrive);
      await Promise.resolve();
    });
  }

  it("(a) single-root tab SWITCH keeps the open folder and history untouched", async () => {
    mocks.driveState.value.rootFolders = [{ id: "root-A", name: "Root A" }];
    mocks.driveState.value.currentFolderId = "folder-X";
    render(<App />);
    const setters = lastDriveSetters();

    await clickMyDrive();

    // Home -> My Drive is a tab switch, not a re-click: no landing reset.
    expect(setters.setCurrentFolderId).not.toHaveBeenCalled();
    expect(setters.setCurrentFolderName).not.toHaveBeenCalled();
    expect(setters.setFolderHistory).not.toHaveBeenCalled();
    expect(mocks.driveState.value.currentFolderId).toBe("folder-X");
  });

  it("(b) single-root re-click on the active My Drive tab resets to appRootFolder", async () => {
    mocks.driveState.value.rootFolders = [{ id: "root-A", name: "Root A" }];
    mocks.driveState.value.currentFolderId = "folder-X";
    render(<App />);

    // First click: Home -> My Drive (just makes My Drive active).
    await clickMyDrive();
    const setters = lastDriveSetters();

    // Second click: active My Drive tab -> legacy landing reset.
    await clickMyDrive();

    expect(setters.setCurrentFolderId).toHaveBeenCalledWith("root");
    expect(setters.setCurrentFolderName).toHaveBeenCalledWith("My Drive");
    expect(setters.setFolderHistory).toHaveBeenCalledWith([]);
  });

  it("(c) multi-root re-click on the active My Drive tab lands on the virtual root", async () => {
    mocks.driveState.value.rootFolders = [
      { id: "root-A", name: "Root A" },
      { id: "root-B", name: "Root B" },
    ];
    mocks.driveState.value.currentFolderId = "root-A";
    render(<App />);

    await clickMyDrive();
    const setters = lastDriveSetters();

    await clickMyDrive();

    expect(setters.setCurrentFolderId).toHaveBeenCalledWith(VIRTUAL_ROOT_ID);
    expect(setters.setCurrentFolderName).toHaveBeenCalledWith(
      VIRTUAL_ROOT_NAME,
    );
    expect(setters.setFolderHistory).toHaveBeenCalledWith([]);
  });

  it("(d) multi-root tab SWITCH keeps the current folder (no virtual landing)", async () => {
    mocks.driveState.value.rootFolders = [
      { id: "root-A", name: "Root A" },
      { id: "root-B", name: "Root B" },
    ];
    mocks.driveState.value.currentFolderId = "root-A";
    render(<App />);
    const setters = lastDriveSetters();

    await clickMyDrive();

    expect(setters.setCurrentFolderId).not.toHaveBeenCalled();
    expect(setters.setCurrentFolderName).not.toHaveBeenCalled();
    expect(setters.setFolderHistory).not.toHaveBeenCalled();
    expect(mocks.driveState.value.currentFolderId).toBe("root-A");
  });
});
