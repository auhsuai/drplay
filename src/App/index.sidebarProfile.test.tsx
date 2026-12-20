// @vitest-environment jsdom
import { defaultUserProfile, mocks } from "./testUtils";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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
