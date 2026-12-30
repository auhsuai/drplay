import { CircleAlert, LoaderCircle, RefreshCw } from "lucide-react";
import { useTranslation } from "react-i18next";
import {
  useSportsListingRefresh,
  type SportsListingRefreshState,
} from "../../../hooks/useSportsListingRefresh";

export function SportsHeaderRefreshView({
  refresh,
}: {
  refresh: SportsListingRefreshState;
}) {
  const { t } = useTranslation();
  if (!refresh.active) return null;
  const busy = refresh.loading || refresh.refreshing;
  return (
    <button
      type="button"
      data-testid="sports-refresh-button"
      onClick={refresh.refreshNow}
      disabled={busy}
      aria-label={t("sports.refresh")}
      title={t("sports.refresh")}
      className="inline-flex items-center justify-center p-2 rounded-full text-gray-400 hover:bg-gray-100 dark:hover:bg-[#33343a] hover:text-gray-900 dark:hover:text-white disabled:opacity-50 disabled:cursor-not-allowed transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary/40"
    >
      <RefreshCw
        className={`w-4 h-4 ${refresh.refreshing ? "animate-spin" : ""}`}
        aria-hidden
      />
    </button>
  );
}

function SportsHeaderRefreshConnected({
  currentFolderId,
}: {
  currentFolderId: string;
}) {
  const refresh = useSportsListingRefresh(currentFolderId);
  return <SportsHeaderRefreshView refresh={refresh} />;
}

/** Refresh control for the sports root, placed in the header leading track. */
export function SportsHeaderRefresh({
  currentFolderId,
  refresh,
}: {
  currentFolderId?: string;
  refresh?: SportsListingRefreshState | undefined;
}) {
  if (refresh) return <SportsHeaderRefreshView refresh={refresh} />;
  return (
    <SportsHeaderRefreshConnected currentFolderId={currentFolderId ?? ""} />
  );
}

function SportsListingStatusView({
  refresh,
}: {
  refresh: SportsListingRefreshState;
}) {
  const { t } = useTranslation();
  if (!refresh.active) return null;
  if (!refresh.error && !refresh.refreshing && !refresh.loading) return null;
  return (
    <div
      data-testid="sports-listing-status"
      role="status"
      aria-live="polite"
      className="flex flex-wrap items-center gap-x-3 gap-y-1 pb-3 text-sm text-gray-500 dark:text-gray-400 animate-in fade-in duration-200"
    >
      {refresh.error ? (
        <span className="flex items-center gap-2 text-red-500">
          <CircleAlert className="w-4 h-4 shrink-0" aria-hidden />
          {t("sports.load_failed")}
          <button
            type="button"
            onClick={refresh.retry}
            className="px-3 py-1 bg-brand-primary hover:bg-brand-hover text-white rounded-lg text-xs font-medium transition-colors"
          >
            {t("common.retry")}
          </button>
        </span>
      ) : refresh.refreshing ? (
        <span className="flex items-center gap-2">
          <LoaderCircle className="w-4 h-4 animate-spin" aria-hidden />
          {t("sports.refreshing")}
        </span>
      ) : (
        <span className="flex items-center gap-2">
          <LoaderCircle className="w-4 h-4 animate-spin" aria-hidden />
          {t("sports.loading")}
        </span>
      )}
    </div>
  );
}

function SportsListingStatusConnected({
  currentFolderId,
}: {
  currentFolderId: string;
}) {
  const refresh = useSportsListingRefresh(currentFolderId);
  return <SportsListingStatusView refresh={refresh} />;
}

/**
 * Compact one-line status for the sports root (loading / refreshing / error +
 * retry). Cached rows stay visible underneath; renders nothing while idle.
 */
export function SportsListingStatus({
  currentFolderId,
  refresh,
}: {
  currentFolderId?: string;
  refresh?: SportsListingRefreshState | undefined;
}) {
  if (refresh) return <SportsListingStatusView refresh={refresh} />;
  return (
    <SportsListingStatusConnected currentFolderId={currentFolderId ?? ""} />
  );
}
