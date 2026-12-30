import { useSyncExternalStore } from "react";
import { RefreshCw } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { SportsListingRefreshState } from "../../../hooks/useSportsListingRefresh";
import {
  getSportsSort,
  setSportsSort,
  subscribeSportsSort,
  type SportsSortKey,
} from "../../../utils/sportsSort";
import { LIST_GAP } from "./listColumnLayout";
import {
  SPORTS_HEADER_PADDING,
  SPORTS_LEAGUE_TRACK,
  SPORTS_NAME_TRACK,
  SPORTS_TIME_TRACK,
} from "./sportsColumnLayout";

const getServerSportsSort = (): SportsSortKey => "time";

const HEADER_BUTTON_CLASS =
  "flex w-full min-w-0 items-center gap-1 truncate text-[15px] font-semibold text-gray-500 dark:text-gray-400 hover:text-gray-900 dark:hover:text-white transition-colors cursor-pointer";

type SportsSortLabelKey =
  | "sports.sort.name"
  | "sports.sort.league"
  | "sports.sort.time";

const SORT_COLUMNS: readonly {
  key: SportsSortKey;
  labelKey: SportsSortLabelKey;
  headerClass: string;
  buttonClass: string;
}[] = [
  {
    key: "name",
    labelKey: "sports.sort.name",
    headerClass: `${SPORTS_NAME_TRACK} flex items-center gap-1`,
    buttonClass: `${HEADER_BUTTON_CLASS} text-left`,
  },
  {
    key: "league",
    labelKey: "sports.sort.league",
    headerClass: SPORTS_LEAGUE_TRACK,
    buttonClass: `${HEADER_BUTTON_CLASS} text-left`,
  },
  {
    key: "time",
    labelKey: "sports.sort.time",
    headerClass: `${SPORTS_TIME_TRACK} flex justify-end`,
    buttonClass: `${HEADER_BUTTON_CLASS} justify-end text-right`,
  },
];

function SortIndicator() {
  return (
    <span
      aria-hidden="true"
      data-testid="sports-sort-indicator"
      className="flex w-[22px] h-[22px] shrink-0 items-center justify-center rounded-full bg-brand-primary text-white"
    >
      <svg
        xmlns="http://www.w3.org/2000/svg"
        width="16"
        height="16"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="3"
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        <path d="m5 12 7-7 7 7" />
        <path d="M12 19V5" />
      </svg>
    </span>
  );
}

/**
 * Sortable header for the flat sports root list: Name / League / Time columns
 * (replaces the Drive Name/Date modified/Size header there). The sort choice
 * is persisted under its own localStorage key via sportsSort, never through
 * the Drive/Telegram sortOption. Cards have no leading icon column (team
 * badges sit inline before the names), so the refresh button lives at the
 * start of the Name header cell and the column boundaries stay aligned.
 */
export function SportsListHeader({
  refresh,
}: {
  refresh?: SportsListingRefreshState | undefined;
}) {
  const { t } = useTranslation();
  const activeSort = useSyncExternalStore(
    subscribeSportsSort,
    getSportsSort,
    getServerSportsSort,
  );
  const refreshActive = refresh?.active === true;
  const busy = refreshActive && (refresh.loading || refresh.refreshing);
  return (
    <div
      role="presentation"
      data-testid="sports-list-header"
      className={`mt-2.5 flex items-center ${LIST_GAP} ${SPORTS_HEADER_PADDING}`}
    >
      {SORT_COLUMNS.map(({ key, labelKey, headerClass, buttonClass }) => {
        const isActive = activeSort === key;
        return (
          <span
            key={key}
            role="columnheader"
            aria-sort={isActive ? "ascending" : "none"}
            data-testid={`sports-col-${key}`}
            className={headerClass}
          >
            {key === "name" && refreshActive ? (
              <button
                type="button"
                data-testid="sports-refresh-button"
                onClick={refresh.refreshNow}
                disabled={busy}
                aria-label={t("sports.refresh")}
                title={t("sports.refresh")}
                className="inline-flex shrink-0 items-center justify-center p-2 rounded-full text-gray-400 hover:bg-gray-100 dark:hover:bg-[#33343a] hover:text-gray-900 dark:hover:text-white disabled:opacity-50 disabled:cursor-not-allowed transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary/40"
              >
                <RefreshCw
                  className={`w-4 h-4 ${refresh.refreshing ? "animate-spin" : ""}`}
                  aria-hidden
                />
              </button>
            ) : null}
            <button
              type="button"
              data-testid={`sports-sort-${key}`}
              onClick={() => {
                setSportsSort(key);
              }}
              className={buttonClass}
            >
              <span className="truncate">{t(labelKey)}</span>
              {isActive ? <SortIndicator /> : null}
            </button>
          </span>
        );
      })}
    </div>
  );
}
