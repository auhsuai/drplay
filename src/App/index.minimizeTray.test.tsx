// @vitest-environment jsdom
import { mocks } from "./testUtils";
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import App, { loadMinimizeToTrayState } from "./index";
import type { TabKey } from "../types";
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
