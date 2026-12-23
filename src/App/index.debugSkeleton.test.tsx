// @vitest-environment jsdom
import { mocks } from "./testUtils";
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import App from "./index";
import type { TabKey } from "../types";
import { DEBUG_EVENTS } from "../ui/debug/debugEvents";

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

describe("App debug skeleton trigger (DEV only)", () => {
  afterEach(() => {
    cleanup();
  });

  // The useDriveStore mock returns a fresh object per call (App's bootstrap
  // plus DisplayFilterProvider both call it), so collect every setter created
  // during this test's render instead of assuming the last one is App's.
  function renderAppStoreSetters(): Array<ReturnType<typeof vi.fn>> {
    const start = mocks.useDriveStore.mock.results.length;
    render(<App />);
    const results = mocks.useDriveStore.mock.results.slice(start);
    const setters = results.map(
      (r) =>
        (r.value as { setIsLoadingTracks: ReturnType<typeof vi.fn> })
          .setIsLoadingTracks,
    );
    if (setters.length === 0) throw new Error("expected useDriveStore call");
    return setters;
  }

  it("flips setIsLoadingTracks(true) when the SKELETON event targets main-content", () => {
    const setters = renderAppStoreSetters();

    act(() => {
      window.dispatchEvent(
        new CustomEvent(DEBUG_EVENTS.SKELETON, {
          detail: { target: "main-content" },
        }),
      );
    });

    expect(
      setters.some((s) => s.mock.calls.some((call) => call[0] === true)),
    ).toBe(true);
  });

  it("ignores SKELETON events targeting another view (no store write)", () => {
    const setters = renderAppStoreSetters();

    act(() => {
      window.dispatchEvent(
        new CustomEvent(DEBUG_EVENTS.SKELETON, {
          detail: { target: "trash" },
        }),
      );
    });

    for (const setIsLoadingTracks of setters) {
      expect(setIsLoadingTracks).not.toHaveBeenCalled();
    }
  });

  it("ignores a raw SKELETON event with an unknown target (no crash)", () => {
    const setters = renderAppStoreSetters();

    expect(() => {
      act(() => {
        window.dispatchEvent(
          new CustomEvent(DEBUG_EVENTS.SKELETON, {
            detail: { target: "unknown" },
          }),
        );
      });
    }).not.toThrow();
    for (const setIsLoadingTracks of setters) {
      expect(setIsLoadingTracks).not.toHaveBeenCalled();
    }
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
