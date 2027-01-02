import { useEffect, useState, useMemo, useRef } from "react";
import type { Track } from "../../types";
import type { FolderVisitEntry, RecentPlayedEntry } from "../../utils/history";
import { getRecentlyPlayedWithDates } from "../../utils/history";
import {
  getHeavyRotation,
  getRandomDiscoveries,
  getMostVisitedFolders,
} from "../../utils/history";
import type { RecentItem } from "./recentView";
import { db } from "../../db/db";
import { useActiveAccountId } from "../../utils/activeAccount";
import { isPlayableMediaFile } from "../../utils/mediaKind";
import { SYNC_EVENT_NAMES } from "../../utils/proSyncManager";
import { DRIVE_FILES_CHANGED_EVENT } from "../../utils/driveConstants";
import { prefetchVisibleTracks } from "../../utils/streamPrefetcher";
import rawGreetingsData from "../../data/greetings.json";
import { useTranslation } from "react-i18next";
import { captureError } from "../../utils/errorLog";
import { showErrorToast } from "../../utils/simpleToast";
import { DEBUG_EVENTS, onDebugEvent } from "../debug/debugEvents";

interface GreetingsEntry {
  en: string;
  vi: string;
}
const greetingsData = rawGreetingsData;

const HOME_TAB_MODULE = "HomeTab";

// sessionStorage access is blocked (SecurityError) in some hardened/private
// webview contexts. Raw access on the render path (the lazy initializer below)
// or in the visit effect would crash HomeTab, so both go through these guards
// — mirroring the safeLocalStorage* helpers in utils/storageKeys.ts (same
// `<label>-failed:<err.name|unknown>` message contract, level warn).
const SESSION_VISIT_KEY = "drplay_home_visit";

function sessionVisitFailureMessage(label: string, err: unknown): string {
  return `${label}-failed:${
    err instanceof Error || err instanceof DOMException ? err.name : "unknown"
  }`;
}

function readSessionVisitCount(): number {
  try {
    return parseInt(sessionStorage.getItem(SESSION_VISIT_KEY) || "0", 10);
  } catch (err) {
    void captureError({
      level: "warn",
      source: HOME_TAB_MODULE,
      message: sessionVisitFailureMessage("session-visit-read", err),
    });
    return 0;
  }
}

function writeSessionVisitCount(nextCount: number): void {
  try {
    sessionStorage.setItem(SESSION_VISIT_KEY, nextCount.toString());
  } catch (err) {
    void captureError({
      level: "warn",
      source: HOME_TAB_MODULE,
      message: sessionVisitFailureMessage("session-visit-write", err),
    });
  }
}
// Trailing-edge debounce window for the delta refresh (lodash
// `_.debounce(func, wait)` default semantics — fire once, `wait` ms after
// the LAST call of a burst; lodash/debounce.js 4.17.21: leading=false,
// trailing=true). The pro-sync worker fires pro-sync-complete once per poll
// result, so a burst of events is collapsed into ONE refetch fired 1s after
// the last event, while a single event's result still appears promptly.
const DELTA_REFRESH_DEBOUNCE_MS = 1000;

// "Recently Added to Drive" cap. Bounds the rendered list and must exceed
// every responsive grid count (2/4/5) so the grid can always tell "list is
// full → more files may exist" apart from "list really is that short"
// (the overlay contract in HomeTab.tsx keys off `>=` visibleCount).
const RECENTLY_ADDED_LIMIT = 100;

// Data + greeting layer of the Home tab, extracted verbatim from HomeTab.tsx.
// Pure hook — all JSX/render stays in HomeTab.tsx (the public facade), so the
// export path and rendered DOM are untouched. The full-view navigation state
// (showFullRecent/showFullRecentlyAdded) stays in HomeTab.tsx because it is
// view-layer state.
export function useHomeData(token: string | null) {
  const { t, i18n } = useTranslation();
  const activeAccountId = useActiveAccountId();
  // null = first load still in flight (skeleton); [] = genuinely empty.
  // Recent Items carry an optional viewDate (epoch ms): last-played for the
  // Recent Files source, modifiedTime for the Recently Added source — it
  // feeds FullRecentView's real-date sorting and display. A plain Track[]
  // elsewhere (heavy/discover) never gets one.
  const [recent, setRecent] = useState<RecentItem[] | null>(null);
  const [heavy, setHeavy] = useState<Track[] | null>(null);
  const [discover, setDiscover] = useState<Track[] | null>(null);
  const [mostVisitedFolders, setMostVisitedFolders] = useState<
    FolderVisitEntry[] | null
  >(null);
  const [recentlyAdded, setRecentlyAdded] = useState<RecentItem[] | null>(null);
  const [loadedAccountId, setLoadedAccountId] = useState(activeAccountId);
  // Account switch: drop the previous account's home rows during render so the
  // other account's data is never painted while the new reads settle.
  if (loadedAccountId !== activeAccountId) {
    setLoadedAccountId(activeAccountId);
    setRecent(null);
    setHeavy(null);
    setDiscover(null);
    setMostVisitedFolders(null);
    setRecentlyAdded(null);
  }
  // Guards the Recently Added refetch against overlapping responses:
  // a poll burst triggers overlapping fetches. Every call bumps the
  // generation and only the NEWEST call may write state — a slow stale
  // response must never clobber the fresh result. The same bump in the effect
  // cleanup also invalidates in-flight fetches after unmount.
  const recentlyAddedLoadGenRef = useRef(0);
  // Independent generation guard for the full loadData flow (recent/heavy/
  // discover/folders). Kept separate from recentlyAddedLoadGenRef so a delta
  // refresh (which only re-reads Recently Added) can never cancel an in-flight
  // loadData — only a NEWER loadData may. Bumped in the cleanup so a stale
  // flow cannot write state after unmount.
  const loadDataGenRef = useRef(0);
  // Pending trailing-debounce timer for the delta refresh; cancelled on
  // unmount so a queued refetch can never run after the component is gone.
  const deltaRefreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(
    null,
  );

  // Read visit count + pick the random greeting object exactly ONCE per mount.
  // Reading sessionStorage and calling Math.random() inside useMemo caused the
  // subtitle to reshuffle on every render (incl. StrictMode double-invoke).
  // A lazy useState initializer keeps the impure reads out of the render path
  // (the compiler treats initializers as an allowed escape hatch) while still
  // running only once.
  const [randomGreeting] = useState<{ randomObj: GreetingsEntry }>(() => {
    const visitCount = readSessionVisitCount();
    // Cycle: Time-specific -> General -> General -> Time-specific ...
    const isTimeSpecific = visitCount % 3 === 0;
    const hour = new Date().getHours();
    let timeKey: "morning" | "afternoon" | "evening";
    if (hour < 12) timeKey = "morning";
    else if (hour < 18) timeKey = "afternoon";
    else timeKey = "evening";
    const possibleSubtitles = isTimeSpecific
      ? greetingsData[timeKey]
      : greetingsData.general;
    const randomObj = possibleSubtitles[
      Math.floor(Math.random() * possibleSubtitles.length)
    ] ??
      possibleSubtitles[0] ?? { en: "", vi: "" };
    return { randomObj };
  });

  const { greeting, subtitle } = useMemo(() => {
    const hour = new Date().getHours();
    let greetingText = "";
    if (hour < 12) {
      greetingText = t("home.good_morning");
    } else if (hour < 18) {
      greetingText = t("home.good_afternoon");
    } else {
      greetingText = t("home.good_evening");
    }

    const lang = i18n.language.startsWith("vi") ? "vi" : "en";
    const randomObj = randomGreeting.randomObj;
    const randomSubtitle = randomObj[lang] || randomObj["en"];

    return { greeting: greetingText, subtitle: randomSubtitle };
  }, [t, i18n.language, randomGreeting]);

  useEffect(() => {
    // The generation counters are shared between the loaders and the cleanup;
    // capture the (stable) ref objects once so the cleanup does not touch the
    // outer-scope refs directly (react-hooks/exhaustive-deps).
    const loadGenRef = recentlyAddedLoadGenRef;
    const loadDataRef = loadDataGenRef;
    const deltaTimerRef = deltaRefreshTimerRef;
    const visitCount = readSessionVisitCount();
    writeSessionVisitCount(visitCount + 1);

    // Reads the local IDB mirror (db.files) instead of the Drive API: the
    // mirror is maintained by fullSync/deltaSync and updated incrementally as
    // new files arrive, so this section loads instantly like the four other
    // local sections instead of waiting on a multi-second Drive round trip.
    // Rows carry the same ISO modifiedTime strings Drive reports, so a plain
    // lexicographic desc sort orders newest-first; missing modifiedTime sorts
    // oldest. The null-token guard stays: logged-out means no Recently Added.
    const loadRecentlyAdded = (activeToken: string | null): void => {
      if (!activeToken) return;
      const generation = ++loadGenRef.current;
      db.files
        .where("userEmail")
        .equals(activeAccountId)
        .toArray()
        .then((rows) => {
          if (generation !== loadGenRef.current) return;
          // Direct parent name is the fallback folder level when the mirror
          // parent chain cannot be resolved; never fabricated from the file.
          const folderNameById = new Map<string, string>();
          for (const row of rows) {
            if (row.isFolder && row.name.trim() !== "") {
              folderNameById.set(row.id, row.name);
            }
          }
          setRecentlyAdded(
            rows
              .filter(
                (row) =>
                  // Phase A: both kinds qualify — an audio-only predicate here
                  // hides every freshly uploaded movie from "Recently Added"
                  // even though its row is in the mirror.
                  !row.isFolder &&
                  !row.trashed &&
                  isPlayableMediaFile(row.name),
              )
              .sort((a, b) => {
                const at = a.modifiedTime ?? "";
                const bt = b.modifiedTime ?? "";
                if (at !== bt) return bt.localeCompare(at);
                return a.id.localeCompare(b.id);
              })
              .slice(0, RECENTLY_ADDED_LIMIT)
              .map((row) => {
                // Invalid/missing modifiedTime → undefined (NOT NaN): a NaN
                // viewDate would crash the Date cell transport
                // (toISOString) and pollute date sorting.
                const parsed = row.modifiedTime
                  ? new Date(row.modifiedTime).getTime()
                  : Number.NaN;
                const parentName = folderNameById.get(row.parentId);
                return {
                  id: row.id,
                  title: row.name,
                  artist: "",
                  streamUrl: "",
                  originalName: row.name,
                  parentId: row.parentId,
                  ...(parentName !== undefined ? { parentName } : undefined),
                  size: row.size,
                  // The mirror row's own file VERSION, carried for caches keyed
                  // on it (the chapter cache: a re-encode that keeps the byte
                  // count is otherwise indistinguishable). It is a different
                  // concern from `viewDate` below, which is the epoch-ms the
                  // date cell renders — this one is the raw Drive timestamp.
                  modifiedTime: row.modifiedTime,
                  // Real Drive modifiedTime (ISO) as the view date (epoch ms) —
                  // feeds FullRecentView's date column and real-date sorting.
                  // Invalid → undefined = "no date" (cell renders "—").
                  viewDate: Number.isFinite(parsed) ? parsed : undefined,
                };
              }),
          );
        })
        .catch((err: unknown) => {
          if (generation !== loadGenRef.current) return;
          // A failed FIRST load must not leave recentlyAdded null (= skeleton)
          // forever: fall back to [] so the section hides like a genuinely
          // empty list. A failed refetch keeps the previous data — `prev ?? []`
          // only applies while the state is still null.
          setRecentlyAdded((prev) => prev ?? []);
          void captureError({
            level: "warn",
            source: HOME_TAB_MODULE,
            message: `failed-to-load-recently-added: ${err instanceof Error ? err.message : String(err)}`,
          });
        });
    };

    const loadData = async () => {
      const generation = ++loadDataRef.current;
      const recentEntries = await getRecentlyPlayedWithDates();
      if (generation !== loadDataRef.current) return;
      setRecent(
        recentEntries.map((entry: RecentPlayedEntry) => ({
          ...entry.track,
          viewDate: entry.createdAt,
          // Per-file last playhead, view-only (stripped at the playback
          // boundary in recentView.toPlaybackTrack) — feeds the card's top
          // watch bar. Spread conditionally so a row without them stays
          // absent rather than becoming an explicit `undefined` key.
          ...(entry.watchPosition !== undefined
            ? { watchPosition: entry.watchPosition }
            : undefined),
          ...(entry.watchDuration !== undefined
            ? { watchDuration: entry.watchDuration }
            : undefined),
        })),
      );
      const heavy = await getHeavyRotation();
      if (generation !== loadDataRef.current) return;
      setHeavy(heavy);
      const discover = await getRandomDiscoveries();
      if (generation !== loadDataRef.current) return;
      setDiscover(discover);
      const mostVisitedFolders = await getMostVisitedFolders();
      if (generation !== loadDataRef.current) return;
      setMostVisitedFolders(mostVisitedFolders);

      loadRecentlyAdded(token);
    };
    loadData().catch((err: unknown) => {
      // A failed FIRST load must not leave any section null (= skeleton)
      // forever: fall back to [] so the sections render empty instead of
      // spinning, and tell the user (the recentlyAdded loader already
      // follows the same `prev ?? []` rule below).
      setRecent((prev) => prev ?? []);
      setHeavy((prev) => prev ?? []);
      setDiscover((prev) => prev ?? []);
      setMostVisitedFolders((prev) => prev ?? []);
      showErrorToast(t("home.load_error"));
      void captureError({
        level: "error",
        source: HOME_TAB_MODULE,
        message: `failed-to-load-home-data: ${err instanceof Error ? err.message : String(err)}`,
      });
    });

    const handleUpdate = () => {
      void loadData().catch((err: unknown) => {
        // A failed refetch keeps previous data; the `prev ?? []` guards only
        // apply while a section is still null (same rule as the initial load).
        setRecent((prev) => prev ?? []);
        setHeavy((prev) => prev ?? []);
        setDiscover((prev) => prev ?? []);
        setMostVisitedFolders((prev) => prev ?? []);
        void captureError({
          level: "error",
          source: HOME_TAB_MODULE,
          message: `failed-to-load-home-data: ${err instanceof Error ? err.message : String(err)}`,
        });
      });
    };
    // Delta sync: refresh ONLY the Recently Added section (light, no re-running
    // the heavy local loads). Fired by the proSync worker completing a
    // background poll (pro-sync-complete — the only way files added from OTHER
    // devices/web reach the UI without a reload). Funneled through a trailing
    // debounce (see DELTA_REFRESH_DEBOUNCE_MS) so a burst of events collapses
    // into a single refetch instead of jumping the list N times.
    // The initial load and 'recent-updated' (a user-driven full reload of all
    // sections) stay undebounced on purpose.
    const scheduleDeltaRefresh = () => {
      if (deltaTimerRef.current !== null) {
        clearTimeout(deltaTimerRef.current);
      }
      deltaTimerRef.current = setTimeout(() => {
        deltaTimerRef.current = null;
        loadRecentlyAdded(token);
      }, DELTA_REFRESH_DEBOUNCE_MS);
    };
    const handleDeltaRefresh = () => {
      scheduleDeltaRefresh();
    };
    window.addEventListener("recent-updated", handleUpdate);
    window.addEventListener(SYNC_EVENT_NAMES.complete, handleDeltaRefresh);
    // On-demand folder fetch writes pages straight into the db.files mirror
    // without going through the pro-sync worker, so its writes never fire
    // pro-sync-complete. This event is its write-through invalidation signal
    // — same debounced delta-refresh path, one refetch per burst.
    window.addEventListener(DRIVE_FILES_CHANGED_EVENT, handleDeltaRefresh);
    return () => {
      window.removeEventListener("recent-updated", handleUpdate);
      window.removeEventListener(SYNC_EVENT_NAMES.complete, handleDeltaRefresh);
      window.removeEventListener(DRIVE_FILES_CHANGED_EVENT, handleDeltaRefresh);
      // Cancel a pending debounced delta refresh: no fetch may run after
      // unmount (a stale list write or a captureError with no UI left).
      if (deltaTimerRef.current !== null) {
        clearTimeout(deltaTimerRef.current);
        deltaTimerRef.current = null;
      }
      loadGenRef.current++;
      loadDataRef.current++;
    };
    // loadData/loadRecentlyAdded are effect-local closures; only `token`
    // (used by the recently-added fetch) can change the effect's behavior,
    // and re-running on token change re-registers the delta listeners with a
    // fresh closure. The ref-mutation in the cleanup is intentionally not a
    // dependency (refs are stable).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeAccountId]);

  useEffect(() => {
    // Spread without `?? []` would throw "null is not iterable" while any of
    // the five states is still null on the first load — prefetch must be
    // null-safe and only ever see real track arrays.
    const tracks = [
      ...(recent ?? []),
      ...(heavy ?? []),
      ...(discover ?? []),
      ...(recentlyAdded ?? []),
    ];
    if (tracks.length > 0) prefetchVisibleTracks(tracks);
  }, [recent, heavy, discover, recentlyAdded]);

  // DEV-only debug trigger (Ctrl+Shift+D panel → "Loading / MainContent"):
  // returns every section to its null = skeleton state (the same branch the
  // first load shows). HomeTab fetches internally, so the data states are the
  // only lever; the next mount (tab switch / session change) reloads it like a
  // fresh visit. onDebugEvent no-ops in production builds.
  useEffect(() => {
    return onDebugEvent(DEBUG_EVENTS.SKELETON, (detail) => {
      if (detail.target === "home") {
        setRecent(null);
        setHeavy(null);
        setDiscover(null);
        setMostVisitedFolders(null);
        setRecentlyAdded(null);
      }
    });
  }, []);

  return {
    recent,
    heavy,
    discover,
    mostVisitedFolders,
    recentlyAdded,
    greeting,
    subtitle,
  };
}
