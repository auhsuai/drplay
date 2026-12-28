import { CircleAlert, LoaderCircle } from "lucide-react";
import { useTranslation } from "react-i18next";
import { useHhpandaListingRefresh } from "../../../hooks/useHhpandaListingRefresh";

/**
 * Compact one-line refresh status for the HHPanda root/show folder, reusing
 * the muted/error/retry styling of the listing error state. Cache rows stay
 * visible underneath while a stale refresh runs or fails.
 */
export function HhpandaListingStatus({
  currentFolderId,
}: {
  currentFolderId: string;
}) {
  const { t } = useTranslation();
  const refresh = useHhpandaListingRefresh(currentFolderId);
  if (!refresh.active || (!refresh.loading && !refresh.error)) return null;
  return (
    <div
      data-testid="hhpanda-listing-status"
      role="status"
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
      ) : (
        <span className="flex items-center gap-2">
          <LoaderCircle className="w-4 h-4 animate-spin" aria-hidden />
          {t("hhpanda.loading")}
        </span>
      )}
    </div>
  );
}
