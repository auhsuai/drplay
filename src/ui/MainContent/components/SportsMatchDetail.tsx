import { useEffect, useMemo, useRef, useState } from "react";
import { CircleAlert, Play, RefreshCw } from "lucide-react";
import { useLiveQuery } from "dexie-react-hooks";
import { useTranslation } from "react-i18next";
import { db } from "../../../db/db";
import type { SportsFixtureRow } from "../../../db/types";
import { Skeleton } from "../../components/Skeleton";
import { SkeletonTransition } from "../../components/SkeletonTransition";
import { SportsLanguageBadge } from "../../components/SportsLanguageBadge";
import { useSportsMatchSources } from "../../../hooks/useSportsMatchSources";
import { useSportsNow } from "../../../hooks/useSportsNow";
import { useActiveAccountId } from "../../../utils/activeAccount";
import { useHhpandaGateEnabled } from "../../../hooks/useHhpandaGateEnabled";
import {
  getSportsScoreDisplay,
  SPORTS_LED_CLASS,
  SPORTS_LED_LABEL_KEY,
} from "../../../utils/sportsFormat";
import { SPORTS_ROOT_SOURCE, sportsSourceId } from "../../../utils/sportsRoot";
import { SPORTS_CHANGE_SOURCE_EVENT } from "../../../utils/sportsPlayback";
import {
  isSportsSourcesFetchable,
  resolveSportsSourceLed,
  sortSportsSources,
  type SportsStreamSource,
} from "../../../utils/sportsSources";
import { usePlayerStore } from "../../../store/playerStore";
import {
  activeRecordingForMatch,
  useSportsRecordingStore,
} from "../../../store/sportsRecordingStore";
import type { Track } from "../../../types";
import { playerErrorText } from "../../PlayerBar/ErrorToast";
import { SportsRecordingControl } from "../../components/SportsRecordingControl";
import { SportsRecordingScheduleControl } from "../../components/SportsRecordingScheduleControl";

const EMPTY_SHAPE = { status: "upcoming", kickoff: 0 };

const SOURCE_ITEM_CLASS =
  "flex-1 min-w-0 flex items-center gap-3 p-3 rounded-xl text-left transition-all duration-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary/40";

const SOURCES_SKELETON_ROWS = 3;

function SourcesSkeleton() {
  return (
    <ul
      data-testid="sports-sources-skeleton"
      className="flex flex-col gap-2 list-none p-0 m-0 pb-3"
      aria-hidden="true"
    >
      {Array.from({ length: SOURCES_SKELETON_ROWS }).map((_, index) => (
        <li
          key={index}
          className="w-full flex items-center gap-3 p-3 rounded-xl bg-[#F8F9FA] dark:bg-[#202124]"
        >
          <Skeleton className="w-2.5 h-2.5 shrink-0 rounded-full" />
          <span className="flex-1 min-w-0 flex flex-col gap-1">
            <Skeleton className="h-4 w-2/3 rounded" />
            <Skeleton className="h-3 w-1/3 rounded" />
          </span>
        </li>
      ))}
    </ul>
  );
}

function SourceRow({
  matchId,
  matchName,
  fixture,
  source,
  selected,
  showRecord,
  onSelect,
}: {
  matchId: string;
  matchName: string;
  fixture: SportsFixtureRow;
  source: SportsStreamSource;
  selected: boolean;
  showRecord: boolean;
  onSelect: (id: string) => void;
}) {
  const { t } = useTranslation();
  const led = resolveSportsSourceLed(source.health);
  const ledLabel = t(SPORTS_LED_LABEL_KEY[led]);
  const title =
    source.healthReason !== undefined
      ? `${ledLabel} — ${source.healthReason}`
      : ledLabel;
  return (
    <li className="flex items-center gap-1.5">
      <button
        type="button"
        data-testid="sports-source-item"
        data-source-id={source.id}
        data-source-key={sportsSourceId(matchId, source.id)}
        data-source-name={source.name}
        data-led={led}
        aria-pressed={selected}
        onClick={() => {
          onSelect(source.id);
        }}
        className={`${SOURCE_ITEM_CLASS} ${
          selected
            ? "ring-2 ring-brand-primary bg-brand-primary/5"
            : "bg-[#F8F9FA] dark:bg-[#202124] hover:shadow-md"
        }`}
      >
        <span
          data-testid="sports-source-led"
          data-led={led}
          role="img"
          aria-label={ledLabel}
          title={title}
          className={`w-2.5 h-2.5 shrink-0 rounded-full ${SPORTS_LED_CLASS[led]}`}
        />
        <span className="flex-1 min-w-0 flex flex-col">
          <span
            data-testid="sports-source-name"
            className="font-semibold text-[15px] truncate leading-tight text-gray-800 dark:text-gray-200"
          >
            {source.name}
          </span>
          <span className="text-xs text-gray-500 dark:text-gray-400 truncate">
            {source.provider}
          </span>
        </span>
        <SportsLanguageBadge
          language={source.language}
          testId="sports-source-language"
        />
        {source.qualityHint !== undefined ? (
          <span
            data-testid="sports-source-quality"
            className="shrink-0 rounded bg-brand-primary/10 px-1.5 py-0.5 text-[11px] font-semibold leading-none text-brand-text"
          >
            {source.qualityHint}
          </span>
        ) : null}
      </button>
      {showRecord ? (
        <SportsRecordingControl
          matchId={matchId}
          matchName={matchName}
          sourceId={source.id}
          homeTeam={fixture.homeTeam}
          awayTeam={fixture.awayTeam}
          leagueName={fixture.leagueName}
          kickoffUtc={fixture.kickoffUtc}
          scoreHome={fixture.scoreHome}
          scoreAway={fixture.scoreAway}
          testId="sports-source-record"
        />
      ) : null}
    </li>
  );
}

/**
 * Match detail (Sports-B2/C2): match header + all playable sources with
 * per-source health LEDs, sorted green -> orange -> red -> unknown then name
 * A->Z, plus pre-live/unavailable notices. Selecting a source starts live
 * playback through the shared player; failures show an inline change-source
 * action.
 */
export function SportsMatchDetail({
  matchId,
  fallbackName,
  onPlay,
}: {
  matchId: string;
  fallbackName: string;
  onPlay?: ((track: Track) => void) | undefined;
}) {
  const { t } = useTranslation();
  const gateEnabled = useHhpandaGateEnabled();
  const accountId = useActiveAccountId();
  const row = useLiveQuery(
    async () =>
      gateEnabled
        ? ((await db.sportsFixtures.get([accountId, matchId])) ?? null)
        : null,
    [accountId, gateEnabled, matchId],
  );
  const now = useSportsNow(row ?? EMPTY_SHAPE);
  const eligible = row != null && isSportsSourcesFetchable(row, now);
  const sourcesState = useSportsMatchSources(
    gateEnabled ? matchId : null,
    eligible,
  );
  const [selectedSourceId, setSelectedSourceId] = useState<string | null>(null);
  const activeRecording = useSportsRecordingStore((state) =>
    activeRecordingForMatch(state.recordings, matchId),
  );
  const errorInfo = usePlayerStore((state) => state.errorInfo);
  const setErrorInfo = usePlayerStore((state) => state.setErrorInfo);
  const sourceListRef = useRef<HTMLUListElement | null>(null);
  const sortedSources = useMemo(
    () => sortSportsSources(sourcesState.data?.sources ?? []),
    [sourcesState.data],
  );
  const bestSource = sortedSources[0];

  const focusSourceList = () => {
    const list = sourceListRef.current;
    if (list === null) return;
    list
      .querySelector<HTMLButtonElement>(
        'button[data-testid="sports-source-item"]',
      )
      ?.focus();
  };

  useEffect(() => {
    const onChangeSource = (event: Event) => {
      const detail = (event as CustomEvent<{ matchId: string | null }>).detail;
      if (detail.matchId !== null && detail.matchId !== matchId) return;
      setErrorInfo(null);
      focusSourceList();
    };
    window.addEventListener(SPORTS_CHANGE_SOURCE_EVENT, onChangeSource);
    return () => {
      window.removeEventListener(SPORTS_CHANGE_SOURCE_EVENT, onChangeSource);
    };
  }, [matchId, setErrorInfo]);

  if (!gateEnabled) return null;

  if (row === undefined) {
    return (
      <div
        data-testid="sports-match-detail"
        className="pt-4 text-center text-gray-500"
      >
        <span role="status">{t("sports.detail.loading")}</span>
      </div>
    );
  }

  if (row === null) {
    return (
      <div
        data-testid="sports-match-detail"
        className="pt-4 text-center text-gray-500"
      >
        <span data-testid="sports-detail-missing">
          {t("sports.detail.not_found")}
        </span>
      </div>
    );
  }

  const score = getSportsScoreDisplay(row);
  const metaLine = score.hasScore
    ? `${row.homeTeam} ${score.home} - ${score.away} ${row.awayTeam}${
        score.stageLabel !== null
          ? ` · ${score.stageLabel}`
          : score.clock !== null
            ? ` · ${score.clock}`
            : ""
      }`
    : `${row.homeTeam} vs ${row.awayTeam}`;

  const playSource = (picked: SportsStreamSource): void => {
    setSelectedSourceId(picked.id);
    if (onPlay === undefined) return;
    if (errorInfo !== null) setErrorInfo(null);
    onPlay({
      id: sportsSourceId(matchId, picked.id),
      title: row.title || fallbackName,
      artist: `${row.leagueName} · ${picked.name}`,
      streamUrl: "",
      source: SPORTS_ROOT_SOURCE,
      originalName: `${row.title || fallbackName}.mp4`,
      sports: {
        matchId,
        sourceId: picked.id,
        sourceName: picked.name,
        leagueName: row.leagueName,
        homeTeam: row.homeTeam,
        awayTeam: row.awayTeam,
        status: row.status,
        ...(row.clock !== undefined ? { clock: row.clock } : {}),
        ...(row.scoreHome !== undefined ? { scoreHome: row.scoreHome } : {}),
        ...(row.scoreAway !== undefined ? { scoreAway: row.scoreAway } : {}),
        ...(picked.language === "vi" || picked.language === "en"
          ? { language: picked.language }
          : {}),
      },
    });
  };

  const data = sourcesState.data;
  const playError =
    errorInfo !== null &&
    (errorInfo.sportsMatchId === matchId ||
      (errorInfo.code === "sports_stream_error" &&
        errorInfo.sportsMatchId === undefined))
      ? errorInfo
      : null;
  let noticeMessage: string | null = null;
  if (!eligible) {
    noticeMessage =
      row.status === "finished"
        ? t("sports.sources.finished")
        : t("sports.sources.not_open_yet");
  } else if (data !== null) {
    if (data.state === "pre_live") {
      noticeMessage = t("sports.sources.pre_live");
    } else if (sortedSources.length === 0) {
      noticeMessage =
        data.state === "unavailable"
          ? t("sports.sources.unavailable")
          : t("sports.sources.empty");
    }
  }

  return (
    <section
      data-testid="sports-match-detail"
      className="pt-2 flex flex-col gap-4"
    >
      <div className="rounded-xl bg-[#F8F9FA] dark:bg-[#202124] p-4 flex items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <h2
            data-testid="sports-detail-title"
            className="font-semibold text-lg text-gray-900 dark:text-white truncate"
            title={row.title || fallbackName}
          >
            {row.title || fallbackName}
          </h2>
          <p
            data-testid="sports-detail-meta"
            className="text-sm text-gray-500 dark:text-gray-400 truncate"
          >
            {row.leagueName} · {metaLine}
          </p>
          <SportsRecordingScheduleControl
            matchId={matchId}
            matchName={row.title || fallbackName}
            kickoffUtc={row.kickoffUtc}
            homeTeam={row.homeTeam}
            awayTeam={row.awayTeam}
            leagueName={row.leagueName}
            leagueKey={row.leagueKey}
            canSchedule={row.status === "upcoming"}
            bestSource={
              bestSource !== undefined
                ? {
                    name: bestSource.name,
                    language: bestSource.language,
                    qualityHint: bestSource.qualityHint,
                  }
                : undefined
            }
            testId="sports-match-schedule"
          />
        </div>
        {eligible || activeRecording !== undefined ? (
          <SportsRecordingControl
            matchId={matchId}
            matchName={row.title || fallbackName}
            homeTeam={row.homeTeam}
            awayTeam={row.awayTeam}
            leagueName={row.leagueName}
            kickoffUtc={row.kickoffUtc}
            scoreHome={row.scoreHome}
            scoreAway={row.scoreAway}
            testId="sports-match-record"
          />
        ) : null}
      </div>

      {eligible || activeRecording !== undefined ? (
        <div
          data-testid="sports-live-actions"
          className="flex flex-wrap items-center gap-2"
        >
          <button
            type="button"
            data-testid="sports-watch-best"
            disabled={bestSource === undefined}
            onClick={() => {
              if (bestSource !== undefined) playSource(bestSource);
            }}
            className="inline-flex items-center gap-1.5 rounded-full bg-brand-primary hover:bg-brand-hover px-3.5 py-1.5 text-xs font-semibold text-white disabled:opacity-50 disabled:cursor-not-allowed transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary/40"
          >
            <Play className="w-3.5 h-3.5 shrink-0 fill-current" aria-hidden />
            {t("sports.detail.watch_best_source")}
          </button>
          {activeRecording === undefined ? (
            <SportsRecordingControl
              matchId={matchId}
              matchName={row.title || fallbackName}
              homeTeam={row.homeTeam}
              awayTeam={row.awayTeam}
              leagueName={row.leagueName}
              kickoffUtc={row.kickoffUtc}
              scoreHome={row.scoreHome}
              scoreAway={row.scoreAway}
              showIdleLabel
              testId="sports-live-record-action"
            />
          ) : null}
        </div>
      ) : null}

      <div>
        <div className="flex items-center justify-between gap-3 mb-2">
          <h3
            data-testid="sports-sources-title"
            className="text-[15px] font-semibold text-gray-800 dark:text-gray-200"
          >
            {t("sports.sources.title")}
          </h3>
          {eligible ? (
            <button
              type="button"
              data-testid="sports-sources-refresh"
              onClick={sourcesState.refreshNow}
              disabled={sourcesState.loading || sourcesState.refreshing}
              aria-label={t("sports.sources.refresh")}
              title={t("sports.sources.refresh")}
              className="inline-flex items-center justify-center p-2 rounded-full text-gray-400 hover:bg-gray-100 dark:hover:bg-[#33343a] hover:text-gray-900 dark:hover:text-white disabled:opacity-50 disabled:cursor-not-allowed transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary/40"
            >
              <RefreshCw
                className={`w-4 h-4 ${sourcesState.refreshing ? "animate-spin" : ""}`}
                aria-hidden
              />
            </button>
          ) : null}
        </div>

        <SkeletonTransition
          loading={eligible && sourcesState.loading}
          hasData={sourcesState.data !== null}
          onRetry={sourcesState.retry}
          timeoutErrorMessage={t("sports.sources.load_failed")}
          skeleton={<SourcesSkeleton />}
        >
          {eligible && sourcesState.error ? (
            <p
              data-testid="sports-sources-error"
              role="status"
              aria-live="polite"
              className="flex flex-wrap items-center gap-2 text-sm text-red-500 pb-3"
            >
              <CircleAlert className="w-4 h-4 shrink-0" aria-hidden />
              {t("sports.sources.load_failed")}
              <button
                type="button"
                data-testid="sports-sources-retry"
                onClick={sourcesState.retry}
                className="px-3 py-1 bg-brand-primary hover:bg-brand-hover text-white rounded-lg text-xs font-medium transition-colors"
              >
                {t("common.retry")}
              </button>
            </p>
          ) : null}

          {playError !== null ? (
            <p
              data-testid="sports-play-error"
              role="alert"
              className="flex flex-wrap items-center gap-2 text-sm text-red-500 pb-3"
            >
              <CircleAlert className="w-4 h-4 shrink-0" aria-hidden />
              <span>{playerErrorText(playError, t)}</span>
              <button
                type="button"
                data-testid="sports-play-change-source"
                onClick={() => {
                  setErrorInfo(null);
                  focusSourceList();
                }}
                className="px-3 py-1 bg-brand-primary hover:bg-brand-hover text-white rounded-lg text-xs font-medium transition-colors"
              >
                {t("sports.playback.change_source")}
              </button>
            </p>
          ) : null}

          {noticeMessage !== null ? (
            <p
              data-testid="sports-sources-message"
              role="status"
              className="rounded-xl bg-[#F8F9FA] dark:bg-[#202124] p-4 text-sm text-gray-500 dark:text-gray-400"
            >
              {noticeMessage}
            </p>
          ) : null}

          {eligible && sortedSources.length > 0 && noticeMessage === null ? (
            <ul
              ref={sourceListRef}
              data-testid="sports-source-list"
              className="flex flex-col gap-2 list-none p-0 m-0"
            >
              {sortedSources.map((source) => (
                <SourceRow
                  key={source.id}
                  matchId={matchId}
                  matchName={row.title || fallbackName}
                  fixture={row}
                  source={source}
                  selected={selectedSourceId === source.id}
                  showRecord={activeRecording === undefined}
                  onSelect={(id) => {
                    const picked = sortedSources.find((item) => item.id === id);
                    if (picked !== undefined) playSource(picked);
                  }}
                />
              ))}
            </ul>
          ) : null}
        </SkeletonTransition>
      </div>
    </section>
  );
}
