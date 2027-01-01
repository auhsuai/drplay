import { RefreshCw } from "lucide-react";
import { useTranslation } from "react-i18next";
import {
  useSieutamphimListingRefresh,
  type StpListingRefreshState,
} from "../../../hooks/useSieutamphimListingRefresh";
import { ListingStatus } from "./ListingStatus";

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
  return (
    <ListingStatus
      refresh={refresh}
      testId="stp-listing-status"
      loadFailedKey="stp.load_failed"
      unopenableKey="stp.show_unopenable"
      openFailedKey="stp.show_open_failed"
    />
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
