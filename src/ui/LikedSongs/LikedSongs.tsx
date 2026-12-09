import React, { useEffect, useState, useRef, useCallback } from "react";
import { Play, Heart, Music } from "lucide-react";
import { useTranslation } from "react-i18next";
import { useVirtualizer, type VirtualItem } from "@tanstack/react-virtual";
import type { Track } from "../../types";
import {
  getFavorites,
  removeFavorite,
  FAVORITES_UPDATED_EVENT,
} from "../../utils/favorites";
import { showErrorToast } from "../../utils/simpleToast";
import { MoreMenu } from "../components/MoreMenu";
import { prefetchVisibleTracks } from "../../utils/streamPrefetcher";
import { captureError } from "../../utils/errorLog";
import { DEBUG_EVENTS, onDebugEvent } from "../debug/debugEvents";
import { VIEW_SCROLL_IDS, useDriveStore } from "../../store/driveStore";
import { useViewScrollScope } from "../../hooks/useViewScrollScope";

const LIKED_SONGS_MODULE = "LikedSongs";

// How long the list waits after the last scroll notification before recording
// its resting position. A scroll fires many notifications per frame and every
// one would otherwise allocate a measurements snapshot; the store only needs
// the position at rest (and the final one on unmount). Same value as the My
// Drive list (VirtualizedSongList.tsx).
const POSITION_REPORT_DEBOUNCE_MS = 200;

interface LikedSongsProps {
  onPlay: (track: Track, context: Track[], startIndex?: number) => void;
  currentTrack?: Track | null;
}

export function LikedSongs({ onPlay, currentTrack }: LikedSongsProps) {
  const { t } = useTranslation();
  const [favorites, setFavorites] = useState<Track[]>([]);
  const scrollRef = useRef<HTMLElement>(null);

  useEffect(() => {
    // loadFavorites swallows + logs its own failures (single error source) —
    // a .catch here was dead code and a second captureError path.
    void loadFavorites();

    const handleUpdate = () => {
      void loadFavorites();
    };
    window.addEventListener(FAVORITES_UPDATED_EVENT, handleUpdate);
    window.addEventListener("user-changed", handleUpdate);
    return () => {
      window.removeEventListener(FAVORITES_UPDATED_EVENT, handleUpdate);
      window.removeEventListener("user-changed", handleUpdate);
    };
  }, []);

  const loadFavorites = async () => {
    try {
      const favs = await getFavorites();
      setFavorites(favs);
    } catch (e) {
      void captureError({
        level: "error",
        source: LIKED_SONGS_MODULE,
        message: `failed-to-load-favorites: ${e instanceof Error ? e.message : String(e)}`,
      });
    }
  };

  useEffect(() => {
    if (favorites.length > 0) prefetchVisibleTracks(favorites);
  }, [favorites]);

  // DEV-only debug trigger (Ctrl+Shift+D panel → "Empty states"): forces the
  // empty state by clearing the loaded favorites. onDebugEvent no-ops in
  // production builds; the listener never runs there. A later real
  // favorites-updated / user-changed event legitimately reloads and
  // overwrites the debug state.
  useEffect(() => {
    return onDebugEvent(DEBUG_EVENTS.LIKED_EMPTY, () => {
      setFavorites([]);
    });
  }, []);

  // --- Tab-switch scroll restore -----------------------------------------
  // TabContentRouter unmounts this view when the user opens another tab (only
  // HomeTab is kept alive), so the `<main>` scroller and the virtualizer die
  // with it. The record below is the only thing that survives, and the next
  // mount replays it through the virtualizer's one-shot mount options — the
  // same mechanism the My Drive list uses (commit 8c1561f3).
  const viewScope = useViewScrollScope(VIEW_SCROLL_IDS.likedSongs);
  const setViewScroll = useDriveStore((state) => state.setViewScroll);

  // Read the record ONCE per mount, before anything can write to it: the
  // virtualizer consumes these options on its own first measurement pass.
  // An empty favorites list at mount is fine — the value is held until rows
  // actually render (see restoreConsumedRef below).
  const [restoreClaim] = useState<{
    scope: string;
    offset: number;
    snapshot: VirtualItem[];
  } | null>(() => {
    const record = useDriveStore.getState().viewScroll[viewScope];
    // The key already encodes the account; checking the record's own scope is
    // the same defence My Drive's restore applies — a record is only usable by
    // the view it was captured for.
    if (
      record === undefined ||
      record.scope !== viewScope ||
      record.offset <= 0
    ) {
      return null;
    }
    return {
      scope: record.scope,
      offset: record.offset,
      snapshot: record.snapshot,
    };
  });

  // The claim is for the FIRST list this mount renders. Once rows are on
  // screen the virtualizer has already consumed the options, so a later remount
  // of the list (favorites reloading, an unlike, a user-changed reload) must
  // not resurrect a position the user has left. A ref, not state: handing the
  // position over is not a reason to re-render.
  const restoreConsumedRef = useRef(false);

  // --- Position reporting (debounced) ------------------------------------
  // The virtualizer notifies on every observed offset change (many times per
  // frame while scrolling). Taking a measurements snapshot there would
  // allocate on every notification, so the notification only parks the
  // instance in a ref and (re)arms a timer; the snapshot is taken once, when
  // the list comes to rest. Nothing here touches React state, so a scroll can
  // never trigger a re-render loop.
  const instanceRef = useRef<{
    scrollOffset: number | null;
    takeSnapshot: () => VirtualItem[];
  } | null>(null);
  const reportTimerRef = useRef<number | null>(null);
  // Latest-ref: the writer closes over the CURRENT scope without making the
  // flush callback change identity (it is a cleanup dependency).
  const viewScopeRef = useRef(viewScope);
  useEffect(() => {
    viewScopeRef.current = viewScope;
  });

  const flushPosition = useCallback(() => {
    if (reportTimerRef.current !== null) {
      window.clearTimeout(reportTimerRef.current);
      reportTimerRef.current = null;
    }
    const instance = instanceRef.current;
    if (instance === null) return;
    setViewScroll(viewScopeRef.current, {
      scope: viewScopeRef.current,
      offset: instance.scrollOffset ?? 0,
      snapshot: instance.takeSnapshot(),
    });
  }, [setViewScroll]);

  // eslint-disable-next-line react-hooks/incompatible-library -- the react-hooks compiler cannot analyze @tanstack/react-virtual's internals; the options object is a plain data bag and the hook result is used normally below.
  const rowVirtualizer = useVirtualizer({
    count: favorites.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => 64,
    overscan: 3,
    // Consumed on the first measurement pass only, so they can never fight a
    // later user scroll (virtual-core index.d.ts:72 initialOffset,
    // :78 initialMeasurementsCache).
    initialOffset: restoreClaim?.offset ?? 0,
    initialMeasurementsCache: restoreClaim?.snapshot ?? [],
    onChange: (instance) => {
      // Outside React's render path. Parking the instance in a ref keeps this
      // free of state (no re-render per frame); the snapshot is taken at rest.
      instanceRef.current = instance;
      if (reportTimerRef.current !== null) {
        window.clearTimeout(reportTimerRef.current);
      }
      reportTimerRef.current = window.setTimeout(() => {
        reportTimerRef.current = null;
        flushPosition();
      }, POSITION_REPORT_DEBOUNCE_MS);
    },
  });

  // Once the list actually renders rows, the mount-time options have been
  // consumed: the position must not be replayed into a later remount, and a
  // PENDING restore has to be applied by hand. Unlike My Drive (which mounts
  // its list only when rows exist), this view mounts the virtualizer with
  // count=0 while favorites load, and a real browser clamps the mount-time
  // initialOffset to the header-only scroll height — 0. Re-applying once, now
  // that the rows exist, is what makes the saved pixel survive. One shot,
  // guarded by the consume-once ref, so it can never fight a later user scroll.
  useEffect(() => {
    if (restoreConsumedRef.current) return;
    if (favorites.length === 0) return;
    restoreConsumedRef.current = true;
    if (restoreClaim === null) return;
    rowVirtualizer.scrollToOffset(restoreClaim.offset);
  }, [favorites.length, restoreClaim, rowVirtualizer]);

  // Unmount capture. React runs cleanups BEFORE removing the nodes, and the
  // virtualizer instance still holds its last observed offset + measurements,
  // so the list can report where it stood although the scroller is about to
  // disappear — this is the tab switch that destroys the view.
  useEffect(() => {
    return () => {
      flushPosition();
    };
  }, [flushPosition]);

  const handleUnlike = async (e: React.MouseEvent, trackId: string) => {
    e.stopPropagation();
    try {
      await removeFavorite(trackId);
    } catch (e) {
      showErrorToast(t("liked_songs.remove_failed"));
      void captureError({
        level: "error",
        source: LIKED_SONGS_MODULE,
        message: `remove-favorite-failed: ${e instanceof Error ? e.message : String(e)}`,
      });
    }
  };

  return (
    <main
      ref={scrollRef}
      className="flex-1 bg-white dark:bg-[#121212] overflow-y-auto flex flex-col relative transition-colors duration-300"
    >
      {/* Header Gradient */}
      <div className="h-64 bg-gradient-to-b from-brand-primary to-white dark:to-[#121212] flex items-end p-8 flex-shrink-0">
        <div className="flex items-end gap-6">
          <div className="w-48 h-48 bg-gradient-to-br from-brand-primary to-[#66a3ff] shadow-2xl flex items-center justify-center text-white rounded-md">
            <Heart className="w-20 h-20" fill="currentColor" />
          </div>
          <div className="text-gray-900 dark:text-gray-100 mb-2">
            <p className="text-sm font-medium uppercase tracking-wider mb-2">
              {t("playlist_name")}
            </p>
            <h1 className="text-6xl font-bold mb-4 tracking-tight">
              {t("liked_songs.title")}
            </h1>
            <p className="text-sm font-medium opacity-80">
              {t("song", { count: favorites.length })}
            </p>
          </div>
        </div>
      </div>

      {/* Action Bar */}
      <div className="px-8 py-6 flex-shrink-0">
        <button
          onClick={() => {
            if (favorites.length > 0) {
              const first = favorites[0];
              if (first === undefined) return;
              onPlay(first, favorites, 0);
            }
          }}
          className="w-14 h-14 bg-brand-primary hover:bg-blue-600 rounded-full flex items-center justify-center text-white shadow-lg transition-transform hover:scale-105 active:scale-95 disabled:opacity-50"
          disabled={favorites.length === 0}
          aria-label={t("player.play")}
        >
          <Play className="w-6 h-6 ml-1" fill="currentColor" />
        </button>
      </div>

      {/* Track List */}
      <div className="px-8 pb-24 flex-1 min-h-0">
        {favorites.length === 0 ? (
          <div className="text-gray-500 dark:text-gray-400 text-center py-20">
            <Music className="w-16 h-16 mx-auto mb-4 opacity-50" />
            <h3 className="text-xl font-medium mb-2">
              {t("liked_songs.empty_title")}
            </h3>
            <p className="text-sm">{t("liked_songs.empty_subtitle")}</p>
          </div>
        ) : (
          <div className="w-full">
            <div className="flex text-gray-500 text-[11px] pb-2 mb-2 px-2 uppercase tracking-widest font-bold">
              <div className="w-12 text-center">#</div>
              <div className="flex-1">{t("title")}</div>
              <div className="w-12"></div>
            </div>

            <div
              className="flex flex-col relative w-full"
              style={{
                height: `${String(rowVirtualizer.getTotalSize())}px`,
                // `strict` includes paint containment, which clips the row hover
                // lift (hover:-translate-y-1) and its shadow at the container's
                // top/bottom edge. Dropping only `paint` (keeping
                // size/layout/style) restores MyDrive's unclipped hover; `size`
                // still pins the box to the explicit height above, so
                // getTotalSize/scroll offsets are unchanged.
                contain: "size layout style",
              }}
            >
              {rowVirtualizer.getVirtualItems().map((virtualRow) => {
                const track = favorites[virtualRow.index];
                if (track === undefined) return null;
                return (
                  <div
                    key={virtualRow.key}
                    style={{
                      position: "absolute",
                      left: 0,
                      width: "100%",
                      height: `${String(virtualRow.size)}px`,
                      transform: `translateY(${String(virtualRow.start)}px)`,
                    }}
                  >
                    <div
                      role="button"
                      tabIndex={0}
                      onClick={() => {
                        onPlay(track, favorites, virtualRow.index);
                      }}
                      onKeyDown={(e) => {
                        // Nested controls own their keys: Enter/Space on the
                        // Unlike or More button must not also play the row.
                        if (e.target !== e.currentTarget) return;
                        if (e.key === "Enter" || e.key === " ") {
                          e.preventDefault();
                          onPlay(track, favorites, virtualRow.index);
                        }
                      }}
                      onContextMenu={(e) => {
                        e.preventDefault();
                        window.dispatchEvent(
                          new CustomEvent("locate-file", {
                            detail: {
                              fileId: track.id,
                              parentId: track.parentId,
                              parentName: track.parentName,
                            },
                          }),
                        );
                      }}
                      className={`flex items-center gap-4 p-2 rounded-lg group cursor-pointer transition-all duration-300 hover:shadow-md hover:-translate-y-1 active:scale-[0.99] ${
                        currentTrack?.id === track.id
                          ? "bg-gray-100 dark:bg-[#2A2A2A]"
                          : "hover:bg-gray-100 dark:hover:bg-[#2A2A2A]"
                      }`}
                    >
                      <div
                        className={`w-12 text-center text-sm ${currentTrack?.id === track.id ? "text-brand-text hidden group-hover:block" : "text-gray-400 group-hover:hidden"}`}
                      >
                        {currentTrack?.id === track.id ? (
                          <Music className="w-4 h-4 mx-auto" />
                        ) : (
                          virtualRow.index + 1
                        )}
                      </div>
                      <div
                        className={`w-12 text-center items-center justify-center ${currentTrack?.id === track.id ? "flex group-hover:hidden" : "hidden group-hover:flex"}`}
                      >
                        <Play
                          className={`w-4 h-4 ${currentTrack?.id === track.id ? "text-brand-text" : "text-gray-900 dark:text-white"}`}
                          fill="currentColor"
                        />
                      </div>

                      <div
                        className={`w-10 h-10 rounded-md flex items-center justify-center shrink-0 overflow-hidden ${currentTrack?.id === track.id ? "bg-brand-primary/10 text-brand-text" : "bg-gradient-to-br from-brand-primary/10 to-[#34A853]/10 text-brand-text"}`}
                      >
                        <Music className="w-5 h-5 opacity-80" />
                      </div>

                      <div className="flex-1 min-w-0 flex flex-col justify-center">
                        <h4
                          className={`text-[15px] font-semibold truncate transition-colors leading-tight mb-0.5 ${currentTrack?.id === track.id ? "text-brand-text" : "text-gray-900 dark:text-white group-hover:text-brand-text"}`}
                          title={track.title}
                        >
                          {track.title}
                        </h4>
                        <p className="text-[13px] text-gray-500 truncate leading-tight">
                          {track.artist || t("unknown_artist")}
                        </p>
                      </div>

                      <div className="flex items-center gap-2 opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 transition-opacity">
                        <button
                          onClick={(e) => {
                            void handleUnlike(e, track.id);
                          }}
                          className="p-2 hover:bg-gray-200 dark:hover:bg-gray-700 rounded-full transition-all text-brand-text hover:scale-110"
                          title={t("menu.remove_from_liked")}
                        >
                          <Heart className="w-4 h-4" fill="currentColor" />
                        </button>
                        <MoreMenu track={track} />
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        )}
      </div>
    </main>
  );
}
