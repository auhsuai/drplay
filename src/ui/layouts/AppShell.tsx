import type { ReactNode } from "react";
import { Suspense, useCallback } from "react";
import { useTranslation } from "react-i18next";
import { LoaderCircle } from "lucide-react";
import type { Track, TabKey, UserProfile } from "../../types";
import { TABS } from "../../utils/driveConstants";
import { Sidebar } from "../Sidebar/Sidebar";
import { PlayerBar } from "../PlayerBar/PlayerBar";
import { QueuePanel } from "../PlayerBar/QueuePanel";
import { SeekLabelHostContext } from "../components/seekLabelPlacement";
import {
  EditorTabTransitionContext,
  useEditorTabTransitionController,
} from "./editorTabTransition";

/**
 * Single source of truth for "a full-screen modal covers the shell".
 * AppShell uses it for inert/blur; App reuses the SAME predicate to hand
 * `isShellLocked` down to the Now Playing overlay, so the native video host
 * (which CSS cannot blur or clip) can never stay up behind a modal.
 * Extracted rather than duplicated because the two must not drift.
 */
export function isShellLocked(
  isLoggedIn: boolean,
  appRootFolder: string | null,
  showFolderSelection: boolean,
): boolean {
  if (!isLoggedIn) return true;
  return !appRootFolder || showFolderSelection;
}

// PlayerBar is 98px tall. Height and slide transform are driven imperatively
// from the shared rAF controller (editorTabTransition) so the editor layer and
// playerbar advance on the exact same progress p and reverse mid-flight
// without CSS transition locks.
// No overflow clip while the bar is visible: its top-edge seek rail sits flush
// with the bar's top edge, so the 12px thumb (and the rail's symmetric hover
// growth) intentionally paints a few px above that edge. The slot clips only
// while the bar is hidden/sliding (editor tab / behind NowPlaying), where the
// slide must not leak out.
const PLAYERBAR_EDITOR_SLOT_CLASS = "relative";
const PLAYERBAR_EDITOR_SLIDE_CLASS = "absolute bottom-0 left-0 right-0";

interface AppShellProps {
  isLoggedIn: boolean;
  appRootFolder: string | null;
  showFolderSelection: boolean;
  activeTab: TabKey;
  onTabChange: (tab: TabKey) => void;
  userProfile: UserProfile | null;
  onLogout: () => void;
  isSidebarOpen: boolean;
  onToggleSidebar: () => void;
  token: string | null;
  isNowPlayingOpen: boolean;
  currentTrack: Track | null;
  loadNonce: number;
  isPlaying: boolean;
  onTogglePlay: () => void;
  onNextTrack: (isAutoSkip?: boolean) => void;
  onPrevTrack: () => void;
  isDownloading: boolean;
  playMode: "normal" | "shuffle" | "repeat-all" | "repeat-one";
  onTogglePlayMode: () => void;
  onSelectTrack: (track: Track) => void;
  onExpandNowPlaying: () => void;
  isQueueOpen: boolean;
  onToggleQueue: () => void;
  onCloseQueue: () => void;
  tabContent: ReactNode;
}

export function AppShell({
  isLoggedIn,
  appRootFolder,
  showFolderSelection,
  activeTab,
  onTabChange,
  userProfile,
  onLogout,
  isSidebarOpen,
  onToggleSidebar,
  token,
  isNowPlayingOpen,
  currentTrack,
  loadNonce,
  isPlaying,
  onTogglePlay,
  onNextTrack,
  onPrevTrack,
  isDownloading,
  playMode,
  onTogglePlayMode,
  onSelectTrack,
  onExpandNowPlaying,
  isQueueOpen,
  onToggleQueue,
  onCloseQueue,
  tabContent,
}: AppShellProps) {
  const { t } = useTranslation();

  // Shell lock: a full-screen modal covers the shell in these states —
  // LoginScreen (!isLoggedIn) or FolderSelectionGate
  // (isLoggedIn && (!appRootFolder || showFolderSelection), see the gate).
  // inert/aria-hidden keep keyboard/AT (and pointer) out of the blurred
  // shell behind the modal, mirroring the QueuePanel drawer pattern.
  const shellLocked = isShellLocked(
    isLoggedIn,
    appRootFolder,
    showFolderSelection,
  );
  // Editor tabs (workspace + dashboard share activeTab === TABS.audioEditor)
  // hide the player bar without unmounting it, so playback state/position is
  // untouched when returning to another screen.
  const isEditorTab = activeTab === TABS.audioEditor;
  const isPlayerBarHidden = isNowPlayingOpen || isEditorTab;
  const editorTransition = useEditorTabTransitionController(isEditorTab);
  const slotRef = useCallback(
    (element: HTMLDivElement | null) => {
      editorTransition.setPlayerbarSlot(element);
    },
    [editorTransition],
  );
  const slideRef = useCallback(
    (element: HTMLDivElement | null) => {
      editorTransition.setPlayerbarSlide(element);
    },
    [editorTransition],
  );

  return (
    <EditorTabTransitionContext.Provider value={editorTransition}>
      {/* Shell grid: 2 columns × 2 rows. Row 1 = Sidebar (auto col) +
        #content-area (1fr col); row 2 = the PlayerBar wrapper spanning both
        columns (col-span-2), so the bar stretches the full window width while
        Sidebar/Main give up vertical space above it — in flow, not absolute.
        The blur/scale wrapper classes apply to the grid as a whole, so the
        player also locks (aria-hidden/inert) with the shell behind a modal. */}
      <div
        aria-hidden={shellLocked}
        inert={shellLocked}
        className={`grid grid-cols-[auto_minmax(0,1fr)] grid-rows-[minmax(0,1fr)_auto] flex-1 overflow-hidden transition-all duration-700 ease-in-out ${!isLoggedIn || (!appRootFolder && !showFolderSelection) ? "blur-xl scale-[0.97] opacity-40 pointer-events-none" : "blur-0 scale-100 opacity-100"}`}
      >
        <Sidebar
          activeTab={activeTab}
          onTabChange={onTabChange}
          userProfile={userProfile}
          onLogout={onLogout}
          isSidebarOpen={isSidebarOpen}
          onToggleSidebar={onToggleSidebar}
          token={token}
        />

        <div
          id="content-area"
          className="relative overflow-hidden flex flex-col"
        >
          {/* Row: tab content + queue pane side by side. The pane is an in-flow
            sibling (docked): opening it shrinks the list column
            (flex-1 min-w-0) instead of overlaying it, mirroring the sidebar
            on the other side; the row's overflow-hidden clips the pane's
            content while its width transition plays. */}
          <div className="flex-1 min-h-0 relative overflow-hidden flex">
            <div className="flex-1 min-w-0 min-h-0 flex flex-col">
              {/* Lazy tab chunks load on first visit — a compact blue spinner
                (the familiar pre-skeleton loading) instead of a heavy skeleton
                list: settings and other non-list tabs have no file rows to
                mirror, so a skeleton would just sit there unrelated. */}
              <Suspense
                fallback={
                  <div
                    role="status"
                    aria-label={t("loading")}
                    className="flex-1 flex items-center justify-center"
                  >
                    <LoaderCircle className="animate-spin h-10 w-10 text-brand-text stroke-[1.5]" />
                  </div>
                }
              >
                {tabContent}
              </Suspense>
            </div>

            <QueuePanel
              open={isQueueOpen}
              onClose={onCloseQueue}
              onSelectTrack={onSelectTrack}
              activeTab={activeTab}
            />
          </div>
        </div>

        <div
          aria-hidden={isPlayerBarHidden}
          inert={isPlayerBarHidden}
          data-testid="playerbar-slot"
          className={`col-span-2 ${isNowPlayingOpen ? "pointer-events-none" : ""}`}
        >
          {/* Rail labels (the seek tooltip and the skip prompt) are portalled, so
            they do NOT inherit this wrapper's inert while the bar is hidden.
            The portal target stays the body — the shell clips every rail
            ancestor, so anything inside it would be cut off again — but paint
            permission comes from here: with the bar hidden, the labels must
            not be rendered at all rather than floating over the editor or
            Now Playing, invisible yet still tabbable. */}
          <div
            ref={slotRef}
            data-testid="playerbar-editor-slot"
            data-hidden={String(isEditorTab)}
            className={`${PLAYERBAR_EDITOR_SLOT_CLASS}${
              isPlayerBarHidden ? " overflow-hidden" : ""
            }`}
          >
            <div
              ref={slideRef}
              data-testid="playerbar-editor-slide"
              data-hidden={String(isEditorTab)}
              className={PLAYERBAR_EDITOR_SLIDE_CLASS}
            >
              <SeekLabelHostContext.Provider
                value={{ element: null, enabled: !isPlayerBarHidden }}
              >
                <PlayerBar
                  currentTrack={currentTrack}
                  loadNonce={loadNonce}
                  isPlaying={isPlaying}
                  onTogglePlay={onTogglePlay}
                  onNextTrack={onNextTrack}
                  onPrevTrack={onPrevTrack}
                  isDownloading={isDownloading}
                  playMode={playMode}
                  onTogglePlayMode={onTogglePlayMode}
                  onSelectTrack={onSelectTrack}
                  onExpandNowPlaying={onExpandNowPlaying}
                  isQueueOpen={isQueueOpen}
                  onToggleQueue={onToggleQueue}
                />
              </SeekLabelHostContext.Provider>
            </div>
          </div>
        </div>
      </div>
    </EditorTabTransitionContext.Provider>
  );
}
