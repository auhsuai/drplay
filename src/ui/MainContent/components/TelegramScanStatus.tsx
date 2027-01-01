import { CircleAlert, LoaderCircle } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { TelegramRootScanState } from "../../../hooks/useTelegramRootScan";

/**
 * Compact one-line scan status for a Telegram root/topic, reusing the existing
 * muted/error/retry styling of the listing error state. In-progress phases are
 * shown only while the list is still empty; errors stay visible with retry and
 * the "up to date" state is never shown.
 */
export function TelegramScanStatus({
  scan,
  hasRows,
}: {
  scan: TelegramRootScanState;
  hasRows: boolean;
}) {
  const { t } = useTranslation();
  const phase = scan.phase;

  if (!scan.isTelegramRoot || scan.peerId === null || phase === null) {
    return null;
  }
  if (phase === "done") {
    return null;
  }
  if (phase !== "error" && hasRows) {
    return null;
  }
  return (
    <div
      data-testid="telegram-scan-status"
      role={phase === "error" ? undefined : "status"}
      className="flex flex-wrap items-center gap-x-3 gap-y-1 pb-3 text-sm text-gray-500 dark:text-gray-400 animate-in fade-in duration-200"
    >
      {phase === "scanning" && (
        <span className="flex items-center gap-2">
          <LoaderCircle className="w-4 h-4 animate-spin" aria-hidden />
          {t("telegram_root.scanning", { indexed: scan.indexedCount })}
        </span>
      )}
      {phase === "waiting" && (
        <span>
          {t("telegram_root.waiting", { seconds: scan.waitSeconds ?? 0 })}
        </span>
      )}
      {phase === "paused" && <span>{t("telegram_root.paused")}</span>}
      {phase === "error" && (
        <span className="flex items-center gap-2 text-red-500">
          <CircleAlert className="w-4 h-4 shrink-0" aria-hidden />
          {t("telegram_root.error")}
          <button
            type="button"
            onClick={scan.retry}
            className="px-3 py-1 bg-brand-primary hover:bg-brand-hover text-white rounded-lg text-xs font-medium transition-colors"
          >
            {t("common.retry")}
          </button>
        </span>
      )}
    </div>
  );
}
