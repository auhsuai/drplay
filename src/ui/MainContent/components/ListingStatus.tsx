import type { ParseKeys } from "i18next";
import { CircleAlert } from "lucide-react";
import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";

export interface ListingStatusRefresh {
  active: boolean;
  unopenable?: boolean | undefined;
  openFailed?: boolean | undefined;
  error: boolean;
  retry: () => void;
}

interface ListingStatusProps {
  refresh: ListingStatusRefresh;
  testId: string;
  loadFailedKey: ParseKeys;
  unopenableKey?: ParseKeys | undefined;
  openFailedKey?: ParseKeys | undefined;
}

/**
 * Shared one-line listing error status. Loading and refreshing are silent
 * (the header refresh icon spins instead), so only errors render here.
 */
export function ListingStatus({
  refresh,
  testId,
  loadFailedKey,
  unopenableKey,
  openFailedKey,
}: ListingStatusProps) {
  const { t } = useTranslation();
  if (!refresh.active) return null;
  const retryButton = (
    <button
      type="button"
      onClick={refresh.retry}
      className="px-3 py-1 bg-brand-primary hover:bg-brand-hover text-white rounded-lg text-xs font-medium transition-colors"
    >
      {t("common.retry")}
    </button>
  );
  let content: ReactNode = null;
  if (refresh.unopenable === true && unopenableKey !== undefined) {
    content = (
      <span className="flex items-center gap-2 text-red-500">
        <CircleAlert className="w-4 h-4 shrink-0" aria-hidden />
        {t(unopenableKey)}
      </span>
    );
  } else if (refresh.openFailed === true && openFailedKey !== undefined) {
    content = (
      <span className="flex items-center gap-2 text-red-500">
        <CircleAlert className="w-4 h-4 shrink-0" aria-hidden />
        {t(openFailedKey)}
        {retryButton}
      </span>
    );
  } else if (refresh.error) {
    content = (
      <span className="flex items-center gap-2 text-red-500">
        <CircleAlert className="w-4 h-4 shrink-0" aria-hidden />
        {t(loadFailedKey)}
        {retryButton}
      </span>
    );
  }
  if (content === null) return null;
  return (
    <div
      data-testid={testId}
      role="status"
      aria-live="polite"
      className="flex flex-wrap items-center gap-x-3 gap-y-1 pb-3 text-sm text-gray-500 dark:text-gray-400 animate-in fade-in duration-200"
    >
      {content}
    </div>
  );
}
