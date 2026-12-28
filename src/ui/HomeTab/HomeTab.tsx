import { useCallback, useEffect, useState } from "react";
import type { Track } from "../../types";
import type { UserProfile } from "../../types";
import type { FolderVisitEntry } from "../../utils/history";
import { Clock, Sparkles, Folder, Repeat, PlusCircle } from "lucide-react";
import { useTranslation } from "react-i18next";
import { HomeSection, SectionSkeleton } from "./components/HomeSection";
import { PremiumGrid } from "./components/PremiumGrid";
import { FullRecentView } from "./components/FullRecentView";
import { RecentFolderCard } from "./RecentFolderCard";
import { useHomeData } from "./useHomeData";
import { toPlaybackTrack } from "./recentView";
import type { RecentItem } from "./recentView";
import {
  useDisplayFilteredFolders,
  useDisplayFilteredTracks,
} from "../../hooks/useDisplayFilteredItems";
import { usePinnedIds } from "../../hooks/usePinnedIds";
import { useResponsiveItems } from "../../hooks/useResponsiveItems";
import { useDriveStore } from "../../store/driveStore";
import { ROOT_FOLDER_ID } from "../../utils/driveConstants";
import {
  Skeleton,
  SkeletonCardGrid,
  SkeletonRowList,
} from "../components/Skeleton";
import { SkeletonTransition } from "../components/SkeletonTransition";

const EMPTY_RECENT: RecentItem[] = [];
const EMPTY_TRACKS: Track[] = [];
const EMPTY_FOLDERS: FolderVisitEntry[] = [];

export function HomeTab({
  onPlay,
  onOpenFolder,
  token,
  userProfile,
  currentTrack,
  isPlaying,
  isActive = true,
  isNowPlayingOpen = false,
}: {
  onPlay: (track: Track, contextQueue?: Track[]) => void;
  onOpenFolder: (id: string, name: string) => void;
  token: string | null;
  userProfile?: UserProfile | null;
  currentTrack?: Track | null;
  /** True while the current track is actually playing (vs paused). */
  isPlaying?: boolean | undefined;
  isActive?: boolean;
  // True while the fullscreen NowPlaying overlay is open (plumbed from App
  // through TabContentRouter, same as MainContent): Backspace must not close
  // the full view behind it. Optional; absent means "overlay closed".
  isNowPlayingOpen?: boolean;
}) {
  const { t } = useTranslation();
  const {
    recent,
    heavy,
    discover,
    mostVisitedFolders,
    recentlyAdded,
    greeting,
    subtitle,
  } = useHomeData(token);
  const visibleRecent = useDisplayFilteredTracks(recent ?? EMPTY_RECENT, "");
  const visibleHeavy = useDisplayFilteredTracks(heavy ?? EMPTY_TRACKS, "");
  const visibleDiscover = useDisplayFilteredTracks(
    discover ?? EMPTY_TRACKS,
    "",
  );
  const visibleRecentlyAdded = useDisplayFilteredTracks(
    recentlyAdded ?? EMPTY_RECENT,
    "",
  );
  const visibleMostVisitedFolders = useDisplayFilteredFolders(
    mostVisitedFolders ?? EMPTY_FOLDERS,
    "",
  );
  const [showFullRecent, setShowFullRecent] = useState(false);
  // One live pins read for the Jump Back In folder cards; each card receives a
  // boolean instead of subscribing to the pin table itself.
  const pinnedIds = usePinnedIds();
  // Independent from showFullRecent: the two full views are mutually exclusive
  // by construction (each grid card routes to exactly one of them), and keeping
  // separate states means Back never has to guess which view it closes.
  const [showFullRecentlyAdded, setShowFullRecentlyAdded] = useState(false);

  // Block the WebView's default find dialog on Home: Home has no search box,
  // and the app's only other Ctrl+F handler (MyDrive's search focus) lives in
  // MainContent, which is mounted solely on the MyDrive tab. The guard MUST be
  // gated on isActive because HomeTab is keep-alive (TabContentRouter hides it
  // with display:none instead of unmounting) — an always-on listener would
  // swallow Ctrl+F on other tabs too, breaking MyDrive's search shortcut.
  useEffect(() => {
    if (!isActive) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "f") {
        e.preventDefault();
      }
      // Backspace closes the open full view (back to the grid). Same guard
      // discipline as the other Backspace owners: gated on isActive (this
      // tab is keep-alive), editable focus and modifier chords are skipped,
      // and the NowPlaying overlay on top wins.
      if (e.key !== "Backspace") return;
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      const active = document.activeElement;
      const focusedEditable =
        active instanceof HTMLElement &&
        (active.tagName === "INPUT" ||
          active.tagName === "TEXTAREA" ||
          active.isContentEditable);
      if (focusedEditable) return;
      if (isNowPlayingOpen) return;
      if (showFullRecent) {
        setShowFullRecent(false);
      } else if (showFullRecentlyAdded) {
        setShowFullRecentlyAdded(false);
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => {
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [isActive, showFullRecent, showFullRecentlyAdded, isNowPlayingOpen]);

  const visibleCount = useResponsiveItems();
  // First configured root (or plain My Drive) for the empty-state CTA.
  const rootFolders = useDriveStore((state) => state.rootFolders);
  const allSectionsLoaded =
    recent !== null &&
    heavy !== null &&
    discover !== null &&
    mostVisitedFolders !== null &&
    recentlyAdded !== null;
  const allSectionsEmpty =
    allSectionsLoaded &&
    visibleRecent.length === 0 &&
    visibleHeavy.length === 0 &&
    visibleDiscover.length === 0 &&
    visibleMostVisitedFolders.length === 0 &&
    visibleRecentlyAdded.length === 0;

  // Playback boundary for the home grids: quickAccess/recentlyAddedItems are
  // RecentItems (viewDate = last-played / modifiedTime), but PremiumGrid hands
  // the raw objects to onPlay — the strip must happen HERE (HomeTab owns the
  // onPlay prop; PremiumGrid/PremiumCard are shared components that also
  // serve non-Recent items). Same contract as FullRecentView's
  // handleCardPlay: strip viewDate from BOTH the selected track and every
  // context item, without mutating the display/prefetch data.
  const handleHomeSectionPlay = useCallback(
    (track: Track, contextQueue?: Track[]) => {
      onPlay(toPlaybackTrack(track), contextQueue?.map(toPlaybackTrack));
    },
    [onPlay],
  );

  const homeViewKey = showFullRecent
    ? "recent-files"
    : showFullRecentlyAdded
      ? "recently-added"
      : "home";

  const quickAccess = visibleRecent.slice(0, visibleCount);
  const discoverItems = visibleDiscover.slice(0, visibleCount);
  const heavyItems = visibleHeavy.slice(0, visibleCount);
  const recentlyAddedItems = visibleRecentlyAdded.slice(0, visibleCount);

  return (
    <SkeletonTransition
      loading={false}
      contentKey={homeViewKey}
      className="flex-1 min-h-0 flex flex-col"
      contentClassName="flex-1 min-h-0 flex flex-col"
      data-testid="home-view-transition"
      skeleton={null}
    >
      {showFullRecent ? (
        <FullRecentView
          recent={recent ?? EMPTY_RECENT}
          onBack={() => {
            setShowFullRecent(false);
          }}
          onPlay={onPlay}
          token={token}
          currentTrack={currentTrack}
          isPlaying={isPlaying}
        />
      ) : showFullRecentlyAdded ? (
        <FullRecentView
          recent={recentlyAdded ?? EMPTY_RECENT}
          title={t("home.recently_added")}
          onBack={() => {
            setShowFullRecentlyAdded(false);
          }}
          onPlay={onPlay}
          token={token}
          currentTrack={currentTrack}
          isPlaying={isPlaying}
        />
      ) : (
        <main className="flex-1 bg-white dark:bg-[#0A0A0A] overflow-y-auto custom-scrollbar transition-colors duration-300">
          <div className="max-w-6xl mx-auto p-8 pb-32">
            <SkeletonTransition
              loading={recent === null}
              data-testid="home-greeting-transition"
              skeleton={
                <div
                  data-testid="home-greeting-skeleton"
                  className="mb-10 mt-4 flex flex-col gap-1"
                >
                  <Skeleton className="h-9 w-64" />
                  <Skeleton className="h-5 w-40" />
                </div>
              }
            >
              <header className="mb-10 mt-4 flex flex-col gap-1">
                <h2 className="text-3xl font-bold tracking-tight text-gray-900 dark:text-white">
                  {greeting}
                  {userProfile?.name
                    ? `, ${userProfile.name.split(" ")[0] ?? ""}`
                    : ""}
                </h2>
                <p className="text-sm font-medium text-gray-500 dark:text-gray-400">
                  {subtitle}
                </p>
              </header>
            </SkeletonTransition>

            {/* QUICK ACCESS: Sleek List View */}
            <SkeletonTransition
              loading={recent === null}
              data-testid="home-recent-transition"
              skeleton={
                <SectionSkeleton>
                  <Skeleton className="h-5 w-32 mb-4" />
                  <SkeletonCardGrid rows={1} cols={visibleCount} />
                </SectionSkeleton>
              }
            >
              {quickAccess.length > 0 ? (
                <HomeSection
                  icon={Clock}
                  title={t("home.recent_files")}
                  justifyBetween
                >
                  <PremiumGrid
                    items={quickAccess}
                    onPlay={handleHomeSectionPlay}
                    token={token}
                    isOverlay={(_track, index) =>
                      index === visibleCount - 1 &&
                      visibleRecent.length > visibleCount
                    }
                    onOverlayClick={() => {
                      setShowFullRecent(true);
                    }}
                  />
                </HomeSection>
              ) : null}
            </SkeletonTransition>

            {/* RECENTLY ADDED TO DRIVE */}
            <SkeletonTransition
              loading={recentlyAdded === null}
              data-testid="home-recently-added-transition"
              skeleton={
                <SectionSkeleton>
                  <Skeleton className="h-5 w-32 mb-4" />
                  <SkeletonCardGrid rows={1} cols={visibleCount} />
                </SectionSkeleton>
              }
            >
              {recentlyAdded !== null && visibleRecentlyAdded.length > 0 ? (
                <HomeSection
                  icon={PlusCircle}
                  title={t("home.recently_added")}
                  justifyBetween
                >
                  {/* Mirror of the Recent Files overlay contract, with one
                  deliberate difference: `>=` instead of `>`. The list is
                  capped at the mirror query's limit (100), so a list exactly
                  as long as the grid (e.g. 5 == visibleCount on desktop)
                  means more files may exist behind it, and the last card must
                  open the full view. Recent Files keeps `>`: its data is an
                  unbounded local history slice. */}
                  <PremiumGrid
                    items={recentlyAddedItems}
                    onPlay={handleHomeSectionPlay}
                    token={token}
                    isOverlay={(_track, index) =>
                      index === visibleCount - 1 &&
                      visibleRecentlyAdded.length >= visibleCount
                    }
                    onOverlayClick={() => {
                      setShowFullRecentlyAdded(true);
                    }}
                  />
                </HomeSection>
              ) : null}
            </SkeletonTransition>

            {/* JUMP BACK IN: Most Visited Folders */}
            <SkeletonTransition
              loading={mostVisitedFolders === null}
              data-testid="home-folders-transition"
              skeleton={
                <SectionSkeleton>
                  <Skeleton className="h-5 w-32 mb-4" />
                  <SkeletonRowList
                    rows={4}
                    variant="recent"
                    containerClassName="grid grid-cols-2 md:grid-cols-4 gap-4"
                  />
                </SectionSkeleton>
              }
            >
              {mostVisitedFolders !== null &&
              visibleMostVisitedFolders.length > 0 ? (
                <HomeSection icon={Folder} title={t("home.jump_back_in")}>
                  <div className="grid grid-cols-2 md:grid-cols-4 gap-4 editor-stagger-rows">
                    {visibleMostVisitedFolders.map((folder) => (
                      <RecentFolderCard
                        key={folder.id}
                        folder={folder}
                        onOpenFolder={onOpenFolder}
                        isPinned={pinnedIds.has(folder.id)}
                      />
                    ))}
                  </div>
                </HomeSection>
              ) : null}
            </SkeletonTransition>

            {/* HEAVY ROTATION */}
            <SkeletonTransition
              loading={heavy === null}
              data-testid="home-heavy-transition"
              skeleton={
                <SectionSkeleton>
                  <Skeleton className="h-5 w-32 mb-4" />
                  <SkeletonCardGrid rows={1} cols={visibleCount} />
                </SectionSkeleton>
              }
            >
              {heavyItems.length > 0 ? (
                <HomeSection icon={Repeat} title={t("home.heavy_rotation")}>
                  <PremiumGrid
                    items={heavyItems}
                    onPlay={onPlay}
                    token={token}
                  />
                </HomeSection>
              ) : null}
            </SkeletonTransition>

            {/* DISCOVER: Premium Cards */}
            <SkeletonTransition
              loading={discover === null}
              data-testid="home-discover-transition"
              skeleton={
                <SectionSkeleton>
                  <Skeleton className="h-5 w-32 mb-4" />
                  <SkeletonCardGrid rows={1} cols={visibleCount} />
                </SectionSkeleton>
              }
            >
              {discoverItems.length > 0 ? (
                <HomeSection icon={Sparkles} title={t("home.discover")}>
                  <PremiumGrid
                    items={discoverItems}
                    onPlay={onPlay}
                    token={token}
                  />
                </HomeSection>
              ) : null}
            </SkeletonTransition>

            {/* Fully-empty Home: greeting alone gives a new user nothing to do. */}
            {allSectionsEmpty && (
              <div className="flex flex-col items-center gap-3 py-16 text-center">
                <p className="font-medium text-gray-700 dark:text-gray-300">
                  {t("home.empty_title")}
                </p>
                <p className="text-sm text-gray-500 dark:text-gray-400">
                  {t("home.empty_subtitle")}
                </p>
                <button
                  type="button"
                  onClick={() => {
                    const firstRoot = rootFolders[0];
                    onOpenFolder(
                      firstRoot?.id ?? ROOT_FOLDER_ID,
                      firstRoot?.name ?? t("sidebar.my_drive"),
                    );
                  }}
                  className="mt-2 px-5 py-2.5 bg-brand-primary hover:bg-brand-hover text-white rounded-xl text-sm font-medium transition-colors"
                >
                  {t("home.empty_cta")}
                </button>
              </div>
            )}
          </div>
        </main>
      )}
    </SkeletonTransition>
  );
}
