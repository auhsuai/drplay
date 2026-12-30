import { CircleAlert, LoaderCircle, RefreshCw } from "lucide-react";
import { useTranslation } from "react-i18next";
import {
  useSieutamphimListingRefresh,
  type StpListingRefreshState,
} from "../../../hooks/useSieutamphimListingRefresh";

function SieutamphimHeaderRefreshView({
  refresh,
}: {
  refresh: StpListingRefreshState;
}) {
  const { t } = useTranslation();
  if (!refresh.active) return null;
  const busy = refresh.loading || refresh.refreshing;
  return (
    <button
      type="button"
      data-testid="stp-refresh-button"
      onClick={refresh.refreshNow}
      disabled={busy}
      aria-label={t("stp.refresh")}
      title={t("stp.refresh")}
      className="inline-flex items-center justify-center p-2 rounded-full text-gray-400 hover:bg-gray-100 dark:hover:bg-[#33343a] hover:text-gray-900 dark:hover:text-white disabled:opacity-50 disabled:cursor-not-allowed transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary/40"
    >
      <RefreshCw
        className={`w-4 h-4 ${refresh.refreshing ? "animate-spin" : ""}`}
        aria-hidden
      />
    </button>
  );
}

function SieutamphimHeaderRefreshConnected({
  currentFolderId,
}: {
  currentFolderId: string;
}) {
  const refresh = useSieutamphimListingRefresh(currentFolderId);
  return <SieutamphimHeaderRefreshView refresh={refresh} />;
}

/**
 * Refresh control for the SieuTamPhim root/show folder, rendered in the list
 * header's leading icon track. Hidden outside SieuTamPhim folders. Accepts a
 * shared refresh state so the header button and body status line stay in sync.
 */
export function SieutamphimHeaderRefresh({
  currentFolderId,
  refresh,
}: {
  currentFolderId?: string;
  refresh?: StpListingRefreshState | undefined;
}) {
  if (refresh) return <SieutamphimHeaderRefreshView refresh={refresh} />;
  return (
    <SieutamphimHeaderRefreshConnected
      currentFolderId={currentFolderId ?? ""}
    />
  );
}

function SieutamphimListingStatusView({
  refresh,
}: {
  refresh: StpListingRefreshState;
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
      data-testid="stp-listing-status"
      role="status"
      aria-live="polite"
      className="flex flex-wrap items-center gap-x-3 gap-y-1 pb-3 text-sm text-gray-500 dark:text-gray-400 animate-in fade-in duration-200"
    >
      {refresh.unopenable ? (
        <span className="flex items-center gap-2 text-red-500">
          <CircleAlert className="w-4 h-4 shrink-0" aria-hidden />
          {t("stp.show_unopenable")}
        </span>
      ) : refresh.openFailed ? (
        <span className="flex items-center gap-2 text-red-500">
          <CircleAlert className="w-4 h-4 shrink-0" aria-hidden />
          {t("stp.show_open_failed")}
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
          {t("stp.load_failed")}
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
          {t("stp.refreshing")}
        </span>
      ) : (
        <span className="flex items-center gap-2">
          <LoaderCircle className="w-4 h-4 animate-spin" aria-hidden />
          {t("stp.loading")}
        </span>
      )}
    </div>
  );
}

function SieutamphimListingStatusConnected({
  currentFolderId,
}: {
  currentFolderId: string;
}) {
  const refresh = useSieutamphimListingRefresh(currentFolderId);
  return <SieutamphimListingStatusView refresh={refresh} />;
}

/**
 * Compact one-line refresh status for the SieuTamPhim root/show folder. Cache
 * rows stay visible underneath while a stale/manual refresh runs or fails.
 * The refresh button itself lives in FileListHeader; renders nothing idle.
 */
export function SieutamphimListingStatus({
  currentFolderId,
  refresh,
}: {
  currentFolderId?: string;
  refresh?: StpListingRefreshState | undefined;
}) {
  if (refresh) return <SieutamphimListingStatusView refresh={refresh} />;
  return (
    <SieutamphimListingStatusConnected
      currentFolderId={currentFolderId ?? ""}
    />
  );
}
