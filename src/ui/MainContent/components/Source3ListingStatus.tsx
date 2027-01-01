import { RefreshCw } from "lucide-react";
import { useTranslation } from "react-i18next";
import {
  useSource3ListingRefresh,
  type Source3ListingRefreshState,
} from "../../../hooks/useSource3ListingRefresh";
import { ListingStatus } from "./ListingStatus";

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
    <Source3HeaderRefreshConnected currentFolderId={currentFolderId ?? ""} />
  );
}

function Source3ListingStatusView({
  refresh,
}: {
  refresh: Source3ListingRefreshState;
}) {
  return (
    <ListingStatus
      refresh={refresh}
      testId="source3-listing-status"
      loadFailedKey="source3.load_failed"
      unopenableKey="source3.show_unopenable"
      openFailedKey="source3.show_open_failed"
    />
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
    <Source3ListingStatusConnected currentFolderId={currentFolderId ?? ""} />
  );
}
