import { CircleAlert, LoaderCircle, RefreshCw } from "lucide-react";
import { useTranslation } from "react-i18next";
import {
  useSource3ListingRefresh,
  type Source3ListingRefreshState,
} from "../../../hooks/useSource3ListingRefresh";

function Source3HeaderRefreshView({
  refresh,
}: {
  refresh: Source3ListingRefreshState;
}) {
  const { t } = useTranslation();
  if (!refresh.active) return null;
  const busy = refresh.loading || refresh.refreshing;
  return (
    <button
      type="button"
      data-testid="source3-refresh-button"
      onClick={refresh.refreshNow}
      disabled={busy}
      aria-label={t("source3.refresh")}
      title={t("source3.refresh")}
      className="inline-flex items-center justify-center p-2 rounded-full text-gray-400 hover:bg-gray-100 dark:hover:bg-[#33343a] hover:text-gray-900 dark:hover:text-white disabled:opacity-50 disabled:cursor-not-allowed transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary/40"
    >
      <RefreshCw
        className={`w-4 h-4 ${refresh.refreshing ? "animate-spin" : ""}`}
        aria-hidden
      />
    </button>
  );
}

function Source3HeaderRefreshConnected({
  currentFolderId,
}: {
  currentFolderId: string;
}) {
  const refresh = useSource3ListingRefresh(currentFolderId);
  return <Source3HeaderRefreshView refresh={refresh} />;
}

export function Source3HeaderRefresh({
  currentFolderId,
  refresh,
}: {
  currentFolderId?: string;
  refresh?: Source3ListingRefreshState | undefined;
}) {
  if (refresh) return <Source3HeaderRefreshView refresh={refresh} />;
  return (
    <Source3HeaderRefreshConnected
      currentFolderId={currentFolderId ?? ""}
    />
  );
}

function Source3ListingStatusView({
  refresh,
}: {
  refresh: Source3ListingRefreshState;
}) {
  const { t } = useTranslation();
  if (!refresh.active) return null;
  if (
    !refresh.unopenable &&
    !refresh.openFailed &&
    !refresh.error &&
    !refresh.refreshing &&
    !refresh.loading
  ) {
    return null;
  }
  return (
    <div
      data-testid="source3-listing-status"
      role="status"
      aria-live="polite"
      className="flex flex-wrap items-center gap-x-3 gap-y-1 pb-3 text-sm text-gray-500 dark:text-gray-400 animate-in fade-in duration-200"
    >
      {refresh.unopenable ? (
        <span className="flex items-center gap-2 text-red-500">
          <CircleAlert className="w-4 h-4 shrink-0" aria-hidden />
          {t("source3.show_unopenable")}
        </span>
      ) : refresh.openFailed ? (
        <span className="flex items-center gap-2 text-red-500">
          <CircleAlert className="w-4 h-4 shrink-0" aria-hidden />
          {t("source3.show_open_failed")}
          <button
            type="button"
            onClick={refresh.retry}
            className="px-3 py-1 bg-brand-primary hover:bg-brand-hover text-white rounded-lg text-xs font-medium transition-colors"
          >
            {t("common.retry")}
          </button>
        </span>
      ) : refresh.error ? (
        <span className="flex items-center gap-2 text-red-500">
          <CircleAlert className="w-4 h-4 shrink-0" aria-hidden />
          {t("source3.load_failed")}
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
          {t("source3.refreshing")}
        </span>
      ) : (
        <span className="flex items-center gap-2">
          <LoaderCircle className="w-4 h-4 animate-spin" aria-hidden />
          {t("source3.loading")}
        </span>
      )}
    </div>
  );
}

function Source3ListingStatusConnected({
  currentFolderId,
}: {
  currentFolderId: string;
}) {
  const refresh = useSource3ListingRefresh(currentFolderId);
  return <Source3ListingStatusView refresh={refresh} />;
}

export function Source3ListingStatus({
  currentFolderId,
  refresh,
}: {
  currentFolderId?: string;
  refresh?: Source3ListingRefreshState | undefined;
}) {
  if (refresh) return <Source3ListingStatusView refresh={refresh} />;
  return (
    <Source3ListingStatusConnected
      currentFolderId={currentFolderId ?? ""}
    />
  );
}
