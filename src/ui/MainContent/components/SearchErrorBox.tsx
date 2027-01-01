import { CircleAlert } from "lucide-react";
import { useTranslation } from "react-i18next";

export function SearchErrorBox({
  testId,
  message,
  onRetry,
}: {
  testId: string;
  message: string;
  onRetry?: (() => void) | undefined;
}) {
  const { t } = useTranslation();
  return (
    <div
      data-testid={testId}
      role="status"
      className="flex items-center gap-2 rounded-xl bg-red-50 px-3 py-2.5 text-sm font-medium text-red-600 dark:bg-red-900/20 dark:text-red-400"
    >
      <CircleAlert className="w-4 h-4 shrink-0" aria-hidden />
      <span className="min-w-0 flex-1 text-left">{message}</span>
      <button
        type="button"
        onClick={onRetry}
        className="shrink-0 rounded-lg bg-brand-primary px-3 py-1 text-xs font-medium text-white transition-colors hover:bg-brand-hover"
      >
        {t("common.retry")}
      </button>
    </div>
  );
}
