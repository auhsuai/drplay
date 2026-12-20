// @vitest-environment jsdom
import { defaultUserProfile, mocks } from "./testUtils";
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import App from "./index";
import type { TabKey } from "../types";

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
