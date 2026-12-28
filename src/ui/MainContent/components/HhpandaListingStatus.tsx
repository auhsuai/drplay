import { CircleAlert, LoaderCircle, RefreshCw } from "lucide-react";
import { useTranslation } from "react-i18next";
import {
  useHhpandaListingRefresh,
  type HhpandaListingRefreshState,
} from "../../../hooks/useHhpandaListingRefresh";

function HhpandaHeaderRefreshView({
  refresh,
}: {
  refresh: HhpandaListingRefreshState;
}) {
  const { t } = useTranslation();
  if (!refresh.active) return null;
  const busy = refresh.loading || refresh.refreshing;
  return (
    <button
      type="button"
      data-testid="hhpanda-refresh-button"
      onClick={refresh.refreshNow}
      disabled={busy}
      aria-label={t("hhpanda.refresh")}
      title={t("hhpanda.refresh")}
      className="inline-flex items-center justify-center p-2 rounded-full text-gray-400 hover:bg-gray-100 dark:hover:bg-[#33343a] hover:text-gray-900 dark:hover:text-white disabled:opacity-50 disabled:cursor-not-allowed transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary/40"
    >
      <RefreshCw
        className={`w-4 h-4 ${refresh.refreshing ? "animate-spin" : ""}`}
        aria-hidden
      />
    </button>
  );
}

function HhpandaHeaderRefreshConnected({
  currentFolderId,
}: {
  currentFolderId: string;
}) {
  const refresh = useHhpandaListingRefresh(currentFolderId);
  return <HhpandaHeaderRefreshView refresh={refresh} />;
}

/**
 * Refresh control for the HHPanda root/show folder, rendered in the list
 * header's leading icon track. Hidden outside HHPanda folders. Accepts a
 * shared refresh state so the header button and the body status line stay in
 * sync; otherwise connects to the hook itself.
 */
export function HhpandaHeaderRefresh({
  currentFolderId,
  refresh,
}: {
  currentFolderId?: string;
  refresh?: HhpandaListingRefreshState | undefined;
}) {
  if (refresh) return <HhpandaHeaderRefreshView refresh={refresh} />;
  return (
    <HhpandaHeaderRefreshConnected currentFolderId={currentFolderId ?? ""} />
  );
}

function HhpandaListingStatusView({
  refresh,
}: {
  refresh: HhpandaListingRefreshState;
}) {
  const { t } = useTranslation();
  if (!refresh.active) return null;
  if (!refresh.error && !refresh.refreshing && !refresh.loading) return null;
  return (
    <div
      data-testid="hhpanda-listing-status"
      role="status"
      aria-live="polite"
      className="flex flex-wrap items-center gap-x-3 gap-y-1 pb-3 text-sm text-gray-500 dark:text-gray-400 animate-in fade-in duration-200"
    >
      {refresh.error ? (
        <span className="flex items-center gap-2 text-red-500">
          <CircleAlert className="w-4 h-4 shrink-0" aria-hidden />
          {t("hhpanda.load_failed")}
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
          {t("hhpanda.refreshing")}
        </span>
      ) : (
        <span className="flex items-center gap-2">
          <LoaderCircle className="w-4 h-4 animate-spin" aria-hidden />
          {t("hhpanda.loading")}
        </span>
      )}
    </div>
  );
}

function HhpandaListingStatusConnected({
  currentFolderId,
}: {
  currentFolderId: string;
}) {
  const refresh = useHhpandaListingRefresh(currentFolderId);
  return <HhpandaListingStatusView refresh={refresh} />;
}

/**
 * Compact one-line refresh status for the HHPanda root/show folder, reusing
 * the muted/error/retry styling of the listing error state. Cache rows stay
 * visible underneath while a stale/manual refresh runs or fails. The refresh
 * button itself lives in FileListHeader; this renders nothing while idle.
 */
export function HhpandaListingStatus({
  currentFolderId,
  refresh,
}: {
  currentFolderId?: string;
  refresh?: HhpandaListingRefreshState | undefined;
}) {
  if (refresh) return <HhpandaListingStatusView refresh={refresh} />;
  return (
    <HhpandaListingStatusConnected currentFolderId={currentFolderId ?? ""} />
  );
}
