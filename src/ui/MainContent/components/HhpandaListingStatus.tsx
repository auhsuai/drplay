import { CircleAlert, LoaderCircle, RefreshCw } from "lucide-react";
import { useTranslation } from "react-i18next";
import { useHhpandaListingRefresh } from "../../../hooks/useHhpandaListingRefresh";

/**
 * Compact one-line refresh status for the HHPanda root/show folder, reusing
 * the muted/error/retry styling of the listing error state. Cache rows stay
 * visible underneath while a stale/manual refresh runs or fails; the refresh
 * icon is always available so the user can force a refresh ignoring the TTL.
 */
export function HhpandaListingStatus({
  currentFolderId,
}: {
  currentFolderId: string;
}) {
  const { t } = useTranslation();
  const refresh = useHhpandaListingRefresh(currentFolderId);
  if (!refresh.active) return null;
  const busy = refresh.loading || refresh.refreshing;
  return (
    <div
      data-testid="hhpanda-listing-status"
      role="status"
      aria-live="polite"
      className="flex flex-wrap items-center gap-x-3 gap-y-1 pb-3 text-sm text-gray-500 dark:text-gray-400 animate-in fade-in duration-200"
    >
      <button
        type="button"
        data-testid="hhpanda-refresh-button"
        onClick={refresh.refreshNow}
        disabled={busy}
        aria-label={t("hhpanda.refresh")}
        title={t("hhpanda.refresh")}
        className="inline-flex items-center justify-center p-1.5 rounded-lg text-gray-500 dark:text-gray-400 hover:bg-gray-100 dark:hover:bg-[#2A2A2A] hover:text-gray-900 dark:hover:text-white disabled:opacity-50 disabled:cursor-not-allowed transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary/50"
      >
        <RefreshCw
          className={`w-4 h-4 ${refresh.refreshing ? "animate-spin" : ""}`}
          aria-hidden
        />
      </button>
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
      ) : refresh.loading ? (
        <span className="flex items-center gap-2">
          <LoaderCircle className="w-4 h-4 animate-spin" aria-hidden />
          {t("hhpanda.loading")}
        </span>
      ) : null}
    </div>
  );
}
