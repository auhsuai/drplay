import { useState } from "react";
import { Shield } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { SportsFixtureRow } from "../../../db/types";
import { useSportsNow } from "../../../hooks/useSportsNow";
import type { SportsTeamKind } from "../../../utils/sportsApi";
import {
  getSportsScoreDisplay,
  getSportsStatusLabelKey,
  getSportsTimeDisplay,
  resolveSportsLed,
  SPORTS_LED_CLASS,
  SPORTS_LED_LABEL_KEY,
} from "../../../utils/sportsFormat";
import { notifySportsHalftimeOnEnter } from "../../../utils/sportsNotification";
import { sportsLogoUrl } from "../../../utils/sportsSources";
import { LIST_GAP } from "./listColumnLayout";
import { cardStateClass } from "./SongCard/songCardModel";
import {
  SPORTS_CARD_PADDING,
  SPORTS_LEAGUE_TRACK,
  SPORTS_NAME_TRACK,
  SPORTS_TIME_TRACK,
} from "./sportsColumnLayout";

/**
 * One team's badge/flag shown inline before the team name: the provider image
 * directly on the card background (no app-added tile/background), or a neutral
 * shield of the same size when the logo is missing or fails to load. A failed
 * image is remembered by src so a later refresh with a fixed URL can retry,
 * while an unchanged URL never resets or reloads.
 */
function TeamBadge({
  side,
  teamName,
  logoId,
  kind,
}: {
  side: "home" | "away";
  teamName: string;
  logoId: string | undefined;
  kind: SportsTeamKind | undefined;
}) {
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  const logo = sportsLogoUrl(logoId);
  if (logo !== undefined && logo !== failedSrc) {
    return (
      <img
        data-testid="sports-team-badge"
        data-side={side}
        data-team-kind={kind ?? "unknown"}
        src={logo}
        alt={teamName}
        title={teamName}
        loading="lazy"
        decoding="async"
        draggable={false}
        onError={() => {
          setFailedSrc(logo);
        }}
        className="w-6 h-6 shrink-0 object-contain"
      />
    );
  }
  return (
    <span
      data-testid="sports-team-badge-fallback"
      data-side={side}
      data-team-kind={kind ?? "unknown"}
      role="img"
      aria-label={teamName}
      title={teamName}
      className="inline-flex w-6 h-6 shrink-0 items-center justify-center text-gray-400 dark:text-gray-500"
    >
      <Shield className="w-4 h-4" aria-hidden="true" />
    </span>
  );
}

function TeamName({
  side,
  teamName,
  logoId,
  kind,
}: {
  side: "home" | "away";
  teamName: string;
  logoId: string | undefined;
  kind: SportsTeamKind | undefined;
}) {
  return (
    <span
      data-testid={`sports-${side}-team-group`}
      className="inline-flex items-center gap-1 min-w-0"
    >
      <TeamBadge side={side} teamName={teamName} logoId={logoId} kind={kind} />
      <span
        data-testid={`sports-${side}-team`}
        className="truncate min-w-0 transition-colors group-hover:text-brand-text"
      >
        {teamName}
      </span>
    </span>
  );
}

/**
 * One flat sports match row. Displays league, teams with their inline
 * badges/flags (home then away) and live score/HT/FT/penalties, status
 * metadata, headline (only when the source supplies one), countdown/time and
 * the top-right health LED. Clicking opens the match detail (Sports-B2) via
 * `onOpen`; during half-time it also shows the half-time notice.
 */
export function SportsMatchCard({
  match,
  onOpen,
}: {
  match: SportsFixtureRow;
  onOpen?: (() => void) | undefined;
}) {
  const { t } = useTranslation();
  const now = useSportsNow(match);
  const time = getSportsTimeDisplay(match, now);
  const score = getSportsScoreDisplay(match);
  const statusKey = getSportsStatusLabelKey(match, now);
  const led = resolveSportsLed(match, now);
  const stageText = score.stageLabel ?? score.clock;
  const ledLabel = led !== null ? t(SPORTS_LED_LABEL_KEY[led]) : "";

  let timeText = time.text;
  if (time.kind === "countdown") {
    timeText = t("sports.countdown", { time: time.text });
  } else if (time.kind === "waiting") {
    timeText = t("sports.status.waiting");
  }
  const timeClass = time.soon
    ? "text-brand-primary font-semibold"
    : "text-gray-600 dark:text-gray-300";

  const handleClick = (): void => {
    if (match.status === "halftime") {
      notifySportsHalftimeOnEnter([match]);
    }
    onOpen?.();
  };

  return (
    <div className="group relative w-full rounded-xl transition-all duration-300 hover:-translate-y-1 cursor-pointer">
      {/* min-h-[72px] matches the standard row (p-3 24px + 48px content) so
          sports rows keep the same height without a leading icon track. */}
      <div
        data-testid="sports-match-card"
        data-match-id={match.id}
        role="button"
        tabIndex={0}
        onClick={handleClick}
        onKeyDown={(event) => {
          if (event.key !== "Enter" && event.key !== " ") return;
          event.preventDefault();
          handleClick();
        }}
        className={`relative ${SPORTS_CARD_PADDING} min-h-[72px] rounded-xl transition-all duration-300 flex items-center ${LIST_GAP} w-full cursor-pointer hover:shadow-md active:scale-[0.98] ${cardStateClass(false, false, false)}`}
      >
        <div
          className={`${SPORTS_NAME_TRACK} overflow-hidden flex flex-col justify-center min-w-0`}
        >
          <h3
            className="font-semibold text-[15px] truncate leading-tight mb-0.5 text-gray-800 dark:text-gray-200 transition-colors group-hover:text-brand-text"
            title={match.title}
          >
            {score.hasScore ? (
              <span className="flex items-center gap-1.5 min-w-0">
                <TeamName
                  side="home"
                  teamName={match.homeTeam}
                  logoId={match.homeTeamLogoId}
                  kind={match.homeTeamKind}
                />
                <span
                  data-testid="sports-score"
                  className="shrink-0 font-semibold tabular-nums text-gray-900 dark:text-white transition-colors group-hover:text-brand-text"
                >
                  {score.home} - {score.away}
                </span>
                <TeamName
                  side="away"
                  teamName={match.awayTeam}
                  logoId={match.awayTeamLogoId}
                  kind={match.awayTeamKind}
                />
                {stageText !== null && stageText !== "" ? (
                  <span
                    data-testid="sports-score-stage"
                    className="shrink-0 rounded bg-brand-primary/10 px-1.5 py-0.5 text-[11px] font-semibold leading-none text-brand-text"
                  >
                    {stageText}
                  </span>
                ) : null}
              </span>
            ) : (
              <span
                data-testid="sports-title"
                className="flex items-center gap-1.5 min-w-0"
              >
                <TeamName
                  side="home"
                  teamName={match.homeTeam}
                  logoId={match.homeTeamLogoId}
                  kind={match.homeTeamKind}
                />
                <span className="shrink-0 transition-colors group-hover:text-brand-text">
                  {" vs "}
                </span>
                <TeamName
                  side="away"
                  teamName={match.awayTeam}
                  logoId={match.awayTeamLogoId}
                  kind={match.awayTeamKind}
                />
              </span>
            )}
          </h3>
          {statusKey !== null || match.headline !== undefined ? (
            <div
              data-testid="sports-meta"
              className="flex items-center gap-2 text-[13px] text-gray-500 dark:text-gray-400 mt-0.5 min-w-0"
            >
              {statusKey !== null ? (
                <span
                  data-testid="sports-status-label"
                  className="shrink-0 font-medium"
                >
                  {t(statusKey)}
                </span>
              ) : null}
              {match.headline !== undefined ? (
                <span
                  data-testid="sports-headline"
                  title={match.headline}
                  className="truncate text-[11px] font-medium tracking-wide min-w-0"
                >
                  {match.headline}
                </span>
              ) : null}
            </div>
          ) : null}
        </div>

        <span
          data-testid="sports-league"
          title={match.leagueName}
          className={`${SPORTS_LEAGUE_TRACK} truncate text-sm font-medium text-gray-700 dark:text-gray-300`}
        >
          {match.leagueName}
        </span>

        <span
          data-testid="sports-time"
          data-kind={time.kind}
          data-soon={time.soon ? "true" : "false"}
          className={`${SPORTS_TIME_TRACK} text-sm tabular-nums ${timeClass}`}
        >
          {timeText}
        </span>

        {led !== null ? (
          <span
            data-testid="sports-led"
            data-led={led}
            role="img"
            aria-label={ledLabel}
            title={
              match.healthReason !== undefined
                ? `${ledLabel} — ${match.healthReason}`
                : ledLabel
            }
            className={`absolute right-2 top-2 w-2.5 h-2.5 rounded-full ${SPORTS_LED_CLASS[led]} ring-2 ring-white dark:ring-[#202124]`}
          />
        ) : null}
      </div>
    </div>
  );
}
