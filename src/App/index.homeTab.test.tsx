// @vitest-environment jsdom
import { mocks } from "./testUtils";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import App from "./index";
import type { TabKey } from "../types";
import {
  TABS,
  VIRTUAL_ROOT_ID,
  VIRTUAL_ROOT_NAME,
} from "../utils/driveConstants";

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
