import React from "react";
import { useTranslation } from "react-i18next";
import { LoaderCircle } from "lucide-react";
import type { Track, TabKey, UserProfile } from "../../types";
import type { ThemeType } from "../../hooks/useTheme";
import { TABS } from "../../utils/driveConstants";
import { getActiveAccountId } from "../../utils/activeAccount";
import { writeScopedValue } from "../../utils/accountScopedStorage";
import { SORT_OPTION_KEY } from "../../utils/storageKeys";
import {
  EDITOR_FADE_SLIDE_CLASS,
  EDITOR_FADE_SLIDE_STYLE,
  EDITOR_HIDDEN_TRANSLATE_Y_PX,
  useEditorTabTransitionContext,
} from "./editorTabTransition";
import type { AccountConnectionsSectionProps } from "../Settings/components/AccountConnectionsSection";
import type { RootFolder } from "../../utils/rootFolders";
import type { LocateReturnContext } from "../../utils/locateReturn";

const MainContent = React.lazy(() =>
  import("../MainContent/MainContent").then((module) => ({
    default: module.MainContent,
  })),
);
const HomeTab = React.lazy(() =>
  import("../HomeTab/HomeTab").then((module) => ({
    default: module.HomeTab,
  })),
);
const LikedSongs = React.lazy(() =>
  import("../LikedSongs/LikedSongs").then((module) => ({
    default: module.LikedSongs,
  })),
);
const PlaylistView = React.lazy(() =>
  import("../Playlist/PlaylistView").then((module) => ({
    default: module.PlaylistView,
  })),
);
const SettingsTab = React.lazy(() =>
  import("../Settings/SettingsTab").then((module) => ({
    default: module.SettingsTab,
  })),
);
const AudioEditorScreen = React.lazy(() =>
  import("../AudioEditor/AudioEditorScreen").then((module) => ({
    default: module.AudioEditorScreen,
  })),
);

interface TabContentRouterProps {
  activeTab: TabKey;
  isLoggedIn: boolean;
  userProfile: UserProfile | null;
  token: string | null;
  currentTrack: Track | null;
  /** True while the current track is actually playing (vs paused). */
  isPlaying?: boolean | undefined;
  onPlayTrack: (track: Track, contextQueue?: Track[]) => void;
  onOpenFolder: (id: string, name: string) => void;
  onSwitchTab: (tab: TabKey) => void;
  isLoading: boolean;
  onBack: () => void;
  hasHistory: boolean;
  folderHistory: { id: string; name: string }[];
  currentFolderName: string;
  currentFolderId: string;
  onBreadcrumbClick: (id: string, name: string, index: number) => void;
  highlightedFileId: { id: string; ts: number; folderId: string } | null;
  clearHighlightedFile?: (() => void) | undefined;
  onRestoreLocateOrigin?: (() => LocateReturnContext | null) | undefined;
  sortOption: string;
  setSortOption: (val: string) => void;
  theme: ThemeType;
  setTheme: (t: ThemeType) => void;
  minimizeToTray: boolean;
  setMinimizeToTray: (minimize: boolean) => void;
  setShowFolderSelection: (val: boolean) => void;
  setShowTrashScreen: (val: boolean) => void;
  /** "unsaved" = local roots applied but the Drive config write failed. */
  configSync: "saved" | "unsaved" | null;
  /** Retry the unconfirmed cloud write without re-picking the roots. */
  onRetryConfigSync: () => Promise<void>;
  onConnectGoogle?:
    AccountConnectionsSectionProps["onConnectGoogle"] | undefined;
  onConnectTelegramSuccess?:
    AccountConnectionsSectionProps["onConnectTelegramSuccess"] | undefined;
  onDisconnectGoogle?:
    AccountConnectionsSectionProps["onDisconnectGoogle"] | undefined;
  onDisconnectTelegram?:
    AccountConnectionsSectionProps["onDisconnectTelegram"] | undefined;
  onSwitchActiveAccount?:
    AccountConnectionsSectionProps["onSwitchActiveAccount"] | undefined;
  // Fullscreen NowPlaying overlay state (from App): Backspace must stay a
  // no-op behind it in every tab it reaches.
  isNowPlayingOpen: boolean;
  // Root-list commit for the omnibox shared-link "Add to root" action.
  onCommitRoots?: ((roots: RootFolder[]) => Promise<boolean>) | undefined;
}

export function TabContentRouter({
  activeTab,
  isLoggedIn,
  userProfile,
  token,
  currentTrack,
  isPlaying,
  onPlayTrack,
  onOpenFolder,
  onSwitchTab,
  isLoading,
  onBack,
  hasHistory,
  folderHistory,
  currentFolderName,
  currentFolderId,
  onBreadcrumbClick,
  highlightedFileId,
  clearHighlightedFile,
  onRestoreLocateOrigin,
  sortOption,
  setSortOption,
  theme,
  setTheme,
  minimizeToTray,
  setMinimizeToTray,
  setShowFolderSelection,
  setShowTrashScreen,
  configSync,
  onRetryConfigSync,
  onConnectGoogle,
  onConnectTelegramSuccess,
  onDisconnectGoogle,
  onDisconnectTelegram,
  onSwitchActiveAccount,
  isNowPlayingOpen,
  onCommitRoots,
}: TabContentRouterProps) {
  const { t } = useTranslation();
  const editorTransition = useEditorTabTransitionContext();
  const isEditorTab = activeTab === TABS.audioEditor;
  const [editorMounted, setEditorMounted] = React.useState(isEditorTab);
  if (isEditorTab && !editorMounted) {
    setEditorMounted(true);
  }
  const showEditor = editorMounted || isEditorTab;
  const editorProgress = editorTransition
    ? editorTransition.getProgress()
    : isEditorTab
      ? 1
      : 0;
  const editorY =
    Math.round((editorProgress - 1) * EDITOR_HIDDEN_TRANSLATE_Y_PX * 1000) /
    1000;
  const editorStyle: React.CSSProperties = {
    height: "100vh",
    opacity: editorProgress,
    transform: `translate3d(0, ${String(editorY)}px, 0)`,
    visibility: editorProgress <= 0 && !isEditorTab ? "hidden" : "visible",
    pointerEvents: isEditorTab && editorProgress > 0 ? "auto" : "none",
  };
  const attachEditorLayer = React.useCallback(
    (element: HTMLDivElement | null) => {
      editorTransition?.setEditorElement(element);
    },
    [editorTransition],
  );
  const tabLoadingFallback = (
    <div
      role="status"
      aria-label={t("loading")}
      className="flex-1 flex items-center justify-center"
    >
      <LoaderCircle className="animate-spin h-10 w-10 text-brand-text stroke-[1.5]" />
    </div>
  );

  return (
    <div className="relative flex-1 min-w-0 min-h-0 flex flex-col">
      {/* HomeTab stays mounted across tab switches (keep-alive): hiding
          it with display:none instead of unmounting prevents the
          refetch-on-remount churn of every home data load
          (getRecentlyPlayed / getHeavyRotation / getRandomDiscoveries /
          getMostVisitedFolders / the db.files mirror query) and keeps
          scroll/greeting state. The key forces a clean remount per login
          session: logout -> login must not reuse the previous account's
          HomeTab state. accessToken is deliberately NOT the key — it
          rotates on every refresh and would remount constantly. */}
      <div
        className={
          activeTab === TABS.home
            ? `flex-1 min-h-0 flex flex-col ${EDITOR_FADE_SLIDE_CLASS}`
            : "hidden"
        }
        style={activeTab === TABS.home ? EDITOR_FADE_SLIDE_STYLE : undefined}
      >
        <React.Suspense fallback={tabLoadingFallback}>
          <HomeTab
            key={isLoggedIn ? "session-in" : "session-out"}
            isActive={activeTab === TABS.home}
            onPlay={(t: Track, c?: Track[]) => {
              onPlayTrack(t, c);
            }}
            onOpenFolder={(id, name) => {
              onOpenFolder(id, name);
              onSwitchTab(TABS.myDrive);
            }}
            token={token}
            userProfile={userProfile}
            currentTrack={currentTrack}
            isPlaying={isPlaying}
            isNowPlayingOpen={isNowPlayingOpen}
          />
        </React.Suspense>
      </div>
      {activeTab !== TABS.home && activeTab !== TABS.audioEditor ? (
        <div
          key={activeTab}
          data-testid="tab-panel-transition"
          className={`flex-1 min-h-0 flex flex-col ${EDITOR_FADE_SLIDE_CLASS}`}
          style={EDITOR_FADE_SLIDE_STYLE}
        >
          <React.Suspense fallback={tabLoadingFallback}>
            {activeTab === TABS.myDrive ? (
              <MainContent
                activeTab={activeTab}
                onPlay={onPlayTrack}
                isLoading={isLoading}
                onOpenFolder={onOpenFolder}
                onBack={onBack}
                hasHistory={hasHistory}
                folderHistory={folderHistory}
                currentFolderName={currentFolderName}
                currentFolderId={currentFolderId}
                onBreadcrumbClick={onBreadcrumbClick}
                token={token}
                currentTrack={currentTrack}
                isPlaying={isPlaying}
                highlightedFileId={highlightedFileId}
                clearHighlightedFile={clearHighlightedFile}
                onRestoreLocateOrigin={onRestoreLocateOrigin}
                onRefresh={() => {
                  /* No-op, sync runs in background */
                }}
                onRemoveItem={() => {
                  /* useLiveQuery handles UI updates automatically now */
                }}
                sortOption={sortOption}
                isNowPlayingOpen={isNowPlayingOpen}
                onCommitRoots={onCommitRoots}
                onSortChange={(val) => {
                  setSortOption(val);
                  writeScopedValue(
                    SORT_OPTION_KEY,
                    val,
                    getActiveAccountId(),
                    "sort-write",
                    "App",
                  );
                }}
              />
            ) : activeTab === TABS.likedSongs ? (
              <LikedSongs
                onPlay={(t: Track, c: Track[]) => {
                  onPlayTrack(t, c);
                }}
                currentTrack={currentTrack}
              />
            ) : activeTab.startsWith("playlist_") ? (
              <PlaylistView
                // Remount per playlist: playlist A → B must not keep A's header/
                // tracks on screen (or let A's late load overwrite B's state).
                key={activeTab}
                playlistId={activeTab.replace("playlist_", "")}
                onPlay={(t: Track, c?: Track[]) => {
                  onPlayTrack(t, c);
                }}
                currentTrack={currentTrack}
              />
            ) : activeTab === TABS.settings ? (
              <SettingsTab
                theme={theme}
                setTheme={setTheme}
                minimizeToTray={minimizeToTray}
                setMinimizeToTray={setMinimizeToTray}
                setShowFolderSelection={setShowFolderSelection}
                setShowTrashScreen={setShowTrashScreen}
                configSync={configSync}
                onRetryConfigSync={onRetryConfigSync}
                onConnectGoogle={onConnectGoogle}
                onConnectTelegramSuccess={onConnectTelegramSuccess}
                onDisconnectGoogle={onDisconnectGoogle}
                onDisconnectTelegram={onDisconnectTelegram}
                onSwitchActiveAccount={onSwitchActiveAccount}
              />
            ) : (
              <main className="flex-1 bg-white dark:bg-[#121212] overflow-y-auto flex items-center justify-center transition-colors duration-300">
                <h1 className="text-2xl text-gray-500">
                  {t("common.coming_soon")}: {activeTab}
                </h1>
              </main>
            )}
          </React.Suspense>
        </div>
      ) : null}
      {showEditor ? (
        <div
          ref={attachEditorLayer}
          data-testid="editor-tab-layer"
          aria-hidden={!isEditorTab}
          inert={!isEditorTab}
          className="absolute left-0 right-0 top-0 z-10 flex flex-col"
          style={editorStyle}
        >
          <React.Suspense fallback={tabLoadingFallback}>
            <AudioEditorScreen token={token} />
          </React.Suspense>
        </div>
      ) : null}
    </div>
  );
}
