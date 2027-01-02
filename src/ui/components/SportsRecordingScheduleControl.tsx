import { useState } from "react";
import { CalendarClock } from "lucide-react";
import { useTranslation } from "react-i18next";
import {
  isActiveSchedule,
  scheduleForMatch,
  useSportsScheduleStore,
} from "../../store/sportsScheduleStore";
import { captureError } from "../../utils/errorLog";
import { formatSportsCountdown } from "../../utils/sportsFormat";
import {
  addSportsRecordingSchedule,
  cancelSportsRecordingSchedule,
} from "../../utils/sportsSchedule";
import { showErrorToast } from "../../utils/simpleToast";
import { useSportsNow } from "../../hooks/useSportsNow";

export interface SportsRecordingScheduleControlProps {
  matchId: string;
  matchName: string;
  kickoffUtc: string;
  homeTeam?: string | undefined;
  awayTeam?: string | undefined;
  leagueName?: string | undefined;
  leagueKey?: string | undefined;
  canSchedule?: boolean | undefined;
  bestSource?:
    | {
        name: string;
        language?: "vi" | "en" | null | undefined;
        qualityHint?: string | undefined;
      }
    | undefined;
  testId?: string | undefined;
}

/**
 * Minimal schedule toggle for one match (Slice R4). Scheduling is persisted
 * and executed by the Rust scheduler, independent of the player/tab; this
 * control only toggles add/cancel and shows the countdown + condition hint.
 * Full list badge/context-menu/toast actions land in the UI/UX Sports slice.
 */
export function SportsRecordingScheduleControl({
  matchId,
  matchName,
  kickoffUtc,
  homeTeam,
  awayTeam,
  leagueName,
  leagueKey,
  canSchedule = true,
  bestSource,
  testId = "sports-schedule-button",
}: SportsRecordingScheduleControlProps) {
  const { t } = useTranslation();
  const schedule = useSportsScheduleStore((state) =>
    scheduleForMatch(state.schedules, matchId),
  );
  const active = isActiveSchedule(schedule) ? schedule : undefined;
  const parsedKickoff = Date.parse(kickoffUtc);
  const kickoff = Number.isFinite(parsedKickoff) ? parsedKickoff : 0;
  const now = useSportsNow({ status: "upcoming", kickoff });
  const [busy, setBusy] = useState(false);

  if (active === undefined && !canSchedule) return null;

  const handleClick = (): void => {
    if (busy) return;
    setBusy(true);
    if (active !== undefined) {
      void cancelSportsRecordingSchedule(matchId)
        .catch((error: unknown) => {
          void captureError({
            level: "warn",
            source: "sportsScheduleControl",
            message: `sports-schedule-cancel-failed:${
              error instanceof Error ? error.name : "unknown"
            }`,
          });
          showErrorToast(t("sports.schedule.cancel_failed"));
        })
        .finally(() => {
          setBusy(false);
        });
      return;
    }
    void addSportsRecordingSchedule({
      matchId,
      matchName,
      kickoffUtc,
      ...(homeTeam !== undefined ? { homeTeam } : {}),
      ...(awayTeam !== undefined ? { awayTeam } : {}),
      ...(leagueName !== undefined ? { leagueName } : {}),
      ...(leagueKey !== undefined ? { leagueKey } : {}),
    })
      .catch((error: unknown) => {
        void captureError({
          level: "warn",
          source: "sportsScheduleControl",
          message: `sports-schedule-add-failed:${
            error instanceof Error ? error.name : "unknown"
          }`,
        });
        showErrorToast(t("sports.schedule.add_failed"));
      })
      .finally(() => {
        setBusy(false);
      });
  };

  let statusText = "";
  if (active !== undefined) {
    if (active.status === "starting") {
      statusText = t("sports.schedule.starting");
    } else if (active.status === "recording") {
      statusText = t("sports.schedule.recording");
    } else {
      const remaining = kickoff - now;
      statusText =
        remaining > 0
          ? t("sports.schedule.countdown", {
              time: formatSportsCountdown(remaining),
            })
          : t("sports.status.waiting");
    }
  }

  const bestSourceParts: string[] = [];
  if (bestSource !== undefined) {
    bestSourceParts.push(bestSource.name);
    if (bestSource.language === "vi") {
      bestSourceParts.push(t("sports.language.vi"));
    } else if (bestSource.language === "en") {
      bestSourceParts.push(t("sports.language.en"));
    }
    if (
      bestSource.qualityHint !== undefined &&
      bestSource.qualityHint.trim() !== ""
    ) {
      bestSourceParts.push(bestSource.qualityHint.trim());
    }
  }
  const sourceHintText =
    bestSourceParts.length > 0
      ? t("sports.schedule.best_source", {
          source: bestSourceParts.join(" · "),
        })
      : t("sports.schedule.source_hint");

  const idleClass =
    "inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-xs font-medium text-gray-600 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-[#33343a] hover:text-brand-text disabled:opacity-50 disabled:cursor-not-allowed transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary/40";
  const activeClass =
    "inline-flex items-center gap-1.5 rounded-full border border-brand-primary/30 bg-brand-primary/10 px-2.5 py-1 text-xs font-semibold text-brand-text hover:bg-brand-primary/20 disabled:opacity-50 disabled:cursor-not-allowed transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary/40";

  return (
    <div
      data-testid={`${testId}-wrap`}
      className="mt-2 flex flex-col items-start gap-1 min-w-0"
    >
      <button
        type="button"
        data-testid={testId}
        data-scheduled={active !== undefined ? "true" : "false"}
        disabled={busy}
        onClick={handleClick}
        aria-label={
          active !== undefined
            ? t("sports.schedule.cancel")
            : t("sports.schedule.add")
        }
        title={
          active !== undefined
            ? t("sports.schedule.cancel")
            : t("sports.schedule.add")
        }
        className={active !== undefined ? activeClass : idleClass}
      >
        <CalendarClock className="w-3.5 h-3.5 shrink-0" aria-hidden />
        <span>
          {active !== undefined
            ? t("sports.schedule.scheduled")
            : t("sports.schedule.add")}
        </span>
      </button>
      {active !== undefined ? (
        <div
          data-testid="sports-schedule-info"
          className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[11px] text-gray-500 dark:text-gray-400"
        >
          <span
            data-testid="sports-schedule-countdown"
            className="font-medium tabular-nums text-brand-text"
          >
            {statusText}
          </span>
          <span aria-hidden>·</span>
          <span data-testid="sports-schedule-hint">{sourceHintText}</span>
          <span aria-hidden>·</span>
          <span data-testid="sports-schedule-condition">
            {t("sports.schedule.condition")}
          </span>
        </div>
      ) : null}
    </div>
  );
}
