import { useMemo, useState } from "react";
import { RefreshCw, X } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { Track } from "../../../types";
import { useSportsMatchSources } from "../../../hooks/useSportsMatchSources";
import {
  SPORTS_LED_CLASS,
  SPORTS_LED_LABEL_KEY,
} from "../../../utils/sportsFormat";
import {
  resolveSportsSourceLed,
  sortSportsSources,
  type SportsStreamSource,
} from "../../../utils/sportsSources";
import { switchSportsSourceManually } from "../../../utils/sportsSourceSwitch";
import { SportsLanguageBadge } from "../../components/SportsLanguageBadge";

const ITEM_CLASS =
  "w-full flex items-center gap-3 p-3 rounded-xl text-left transition-all duration-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary/40 disabled:opacity-60 disabled:cursor-wait";

export interface SportsSourcePanelProps {
  currentTrack: Track;
  onClose?: (() => void) | undefined;
}

/** In-player sports source list: LEDs + manual switch without leaving the player. */
export function SportsSourcePanel({
  currentTrack,
  onClose,
}: SportsSourcePanelProps) {
  const { t } = useTranslation();
  const sports = currentTrack.sports;
  const matchId = sports?.matchId ?? null;
  const { data, loading, error, refreshNow, retry } = useSportsMatchSources(
    matchId,
    matchId !== null,
  );
  const [switchingId, setSwitchingId] = useState<string | null>(null);
  const sources = useMemo(() => sortSportsSources(data?.sources ?? []), [data]);
  if (sports === undefined) return null;

  const currentSourceId = sports.sourceId;
  const currentSourceName = sports.sourceName;
  const hasExactCurrent = sources.some(
    (source) => source.id === currentSourceId,
  );
  const isCurrent = (source: SportsStreamSource): boolean =>
    source.id === currentSourceId ||
    (!hasExactCurrent && source.name === currentSourceName);
  const currentSource = sources.find(isCurrent);
  const currentSourceLanguage =
    currentSource?.language ?? sports.language ?? null;

  const handlePick = (source: SportsStreamSource): void => {
    if (switchingId !== null) return;
    setSwitchingId(source.id);
    void switchSportsSourceManually(currentTrack, source).finally(() => {
      setSwitchingId(null);
    });
  };

  return (
    <section
      data-testid="sports-source-panel"
      className="flex flex-col gap-2 p-3"
    >
      <div className="flex items-center justify-between gap-2">
        <div className="min-w-0">
          <h3 className="text-[15px] font-semibold text-gray-800 dark:text-gray-200 truncate">
            {t("sports.sources.title")}
          </h3>
          <p
            data-testid="sports-current-source"
            className="flex items-center gap-1.5 text-xs text-gray-500 dark:text-gray-400 truncate"
          >
            <span className="truncate">
              {t("sports.playback.current_source")}: {currentSourceName}
            </span>
            <SportsLanguageBadge
              language={currentSourceLanguage}
              testId="sports-current-source-language"
            />
          </p>
        </div>
        <div className="shrink-0 flex items-center gap-1">
          <button
            type="button"
            onClick={refreshNow}
            disabled={loading}
            aria-label={t("sports.sources.refresh")}
            title={t("sports.sources.refresh")}
            className="inline-flex items-center justify-center p-2 rounded-full text-gray-400 hover:bg-gray-100 dark:hover:bg-[#33343a] hover:text-gray-900 dark:hover:text-white disabled:opacity-50 transition-colors"
          >
            <RefreshCw
              className={`w-4 h-4 ${loading ? "animate-spin" : ""}`}
              aria-hidden
            />
          </button>
          {onClose !== undefined ? (
            <button
              type="button"
              onClick={onClose}
              aria-label={t("common.close")}
              className="inline-flex items-center justify-center p-2 rounded-full text-gray-400 hover:bg-gray-100 dark:hover:bg-[#33343a] hover:text-gray-900 dark:hover:text-white transition-colors"
            >
              <X className="w-4 h-4" aria-hidden />
            </button>
          ) : null}
        </div>
      </div>

      {loading && sources.length === 0 ? (
        <p role="status" className="text-sm text-gray-500 py-2">
          {t("sports.detail.loading")}
        </p>
      ) : null}

      {error && sources.length === 0 && !loading ? (
        <p
          role="status"
          className="flex items-center gap-2 text-sm text-red-500 py-2"
        >
          {t("sports.sources.load_failed")}
          <button
            type="button"
            onClick={retry}
            className="px-3 py-1 bg-brand-primary hover:bg-brand-hover text-white rounded-lg text-xs font-medium transition-colors"
          >
            {t("common.retry")}
          </button>
        </p>
      ) : null}

      {sources.length > 0 ? (
        <ul
          data-testid="sports-nowplaying-source-list"
          className="flex flex-col gap-2 list-none p-0 m-0"
        >
          {sources.map((source) => {
            const led = resolveSportsSourceLed(source.health);
            const ledLabel = t(SPORTS_LED_LABEL_KEY[led]);
            const current = isCurrent(source);
            const switching = switchingId === source.id;
            return (
              <li key={source.id}>
                <button
                  type="button"
                  data-testid="sports-nowplaying-source-item"
                  data-source-id={source.id}
                  data-led={led}
                  aria-pressed={current}
                  disabled={switchingId !== null}
                  onClick={() => {
                    handlePick(source);
                  }}
                  className={`${ITEM_CLASS} ${
                    current
                      ? "ring-2 ring-brand-primary bg-brand-primary/5"
                      : "bg-[#F8F9FA] dark:bg-[#202124] hover:shadow-md"
                  }`}
                >
                  <span
                    data-testid="sports-nowplaying-source-led"
                    data-led={led}
                    role="img"
                    aria-label={ledLabel}
                    className={`w-2.5 h-2.5 shrink-0 rounded-full ${SPORTS_LED_CLASS[led]}`}
                  />
                  <span className="flex-1 min-w-0 flex flex-col">
                    <span className="font-semibold text-[15px] truncate leading-tight text-gray-800 dark:text-gray-200">
                      {source.name}
                    </span>
                    <span className="text-xs text-gray-500 dark:text-gray-400 truncate">
                      {source.provider}
                    </span>
                  </span>
                  {current ? (
                    <span className="shrink-0 rounded bg-brand-primary/10 px-1.5 py-0.5 text-[11px] font-semibold leading-none text-brand-text">
                      {t("sports.playback.current_source")}
                    </span>
                  ) : null}
                  {switching ? (
                    <span role="status" className="text-xs text-gray-500">
                      {t("sports.playback.connecting")}
                    </span>
                  ) : null}
                  <SportsLanguageBadge
                    language={source.language}
                    testId="sports-nowplaying-source-language"
                  />
                  {source.qualityHint !== undefined ? (
                    <span className="shrink-0 rounded bg-brand-primary/10 px-1.5 py-0.5 text-[11px] font-semibold leading-none text-brand-text">
                      {source.qualityHint}
                    </span>
                  ) : null}
                </button>
              </li>
            );
          })}
        </ul>
      ) : null}
    </section>
  );
}
