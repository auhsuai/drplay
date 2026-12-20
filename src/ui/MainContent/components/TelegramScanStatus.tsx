import { useEffect, useState } from "react";
import { CircleAlert, LoaderCircle } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { TelegramRootScanState } from "../../../hooks/useTelegramRootScan";

// Material Design 3 short plain message duration for the "up to date" state.
export const TELEGRAM_UP_TO_DATE_HIDE_MS = 4000;

/**
 * Compact one-line scan status for a Telegram root/topic, reusing the existing
 * muted/error/retry styling of the listing error state. The "up to date"
 * message auto-hides after 4s; in-progress and error states stay visible.
 */
export function TelegramScanStatus({ scan }: { scan: TelegramRootScanState }) {
  const { t } = useTranslation();
  const phase = scan.phase;
  const doneSignature =
    scan.isTelegramRoot && scan.peerId !== null && phase === "done"
      ? `${scan.peerId}:${String(scan.topicId ?? "")}:${String(scan.indexedCount)}:${scan.mode ?? ""}`
      : null;
  const [trackedDoneSignature, setTrackedDoneSignature] = useState<
    string | null
  >(doneSignature);
  const [hiddenDoneSignature, setHiddenDoneSignature] = useState<string | null>(
    null,
  );

  if (trackedDoneSignature !== doneSignature) {
    setTrackedDoneSignature(doneSignature);
    if (doneSignature === null) setHiddenDoneSignature(null);
  }

  useEffect(() => {
    if (doneSignature === null) return;
    const timer = setTimeout(() => {
      setHiddenDoneSignature(doneSignature);
    }, TELEGRAM_UP_TO_DATE_HIDE_MS);
    return () => {
      clearTimeout(timer);
    };
  }, [doneSignature]);

  if (!scan.isTelegramRoot || scan.peerId === null || phase === null) {
    return null;
  }
  if (doneSignature !== null && hiddenDoneSignature === doneSignature) {
    return null;
  }
  return (
    <div
      data-testid="telegram-scan-status"
      role="status"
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
      {phase === "done" && <span>{t("telegram_root.up_to_date")}</span>}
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
