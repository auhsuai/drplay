import { CheckCircle2, LoaderCircle } from "lucide-react";
import type { TFunction } from "i18next";
import { STAGE_LABEL_KEYS, UNAVAILABLE_REASON_KEYS } from "./constants";
import type {
  FallbackProgress,
  FallbackStatus,
  FallbackUnavailableReason,
  WireError,
} from "./types";

interface FallbackEngineStatusProps {
  t: TFunction;
  status: FallbackStatus | null;
  progress: FallbackProgress | null;
  error: WireError | null;
  percent: number | null;
  determinate: boolean;
  unavailableReason: FallbackUnavailableReason | undefined;
}

export function FallbackEngineStatus({
  t,
  status,
  progress,
  error,
  percent,
  determinate,
  unavailableReason,
}: FallbackEngineStatusProps): React.JSX.Element {
  return (
    <>
            <div
              data-testid="fallback-engine-status"
              role="status"
              aria-live="polite"
              className="flex flex-col gap-1"
            >
              {progress !== null ? (
                <p className="text-sm text-gray-500 dark:text-gray-400">
                  {t(STAGE_LABEL_KEYS[progress.stage])}
                </p>
              ) : null}

              {progress === null && status === null && error === null ? (
                <p
                  data-testid="fallback-engine-checking"
                  className="text-sm text-gray-500 dark:text-gray-400 flex items-center gap-2"
                >
                  <LoaderCircle className="w-4 h-4 animate-spin" />
                  {t("settings.playback_components.stage_checking")}
                </p>
              ) : null}

              {/* While an install is in flight the progress line + bar below
                  are the only status: showing the resting "Not installed ·
                  optional · …" line underneath it reads as two contradictory
                  states at once. */}
              {progress === null && status !== null ? (
                <>
                  {status.stage === "installed" ? (
                    <>
                      <p
                        data-testid="fallback-engine-installed"
                        className="text-sm text-gray-500 dark:text-gray-400 flex items-center gap-1.5"
                      >
                        <CheckCircle2 className="w-4 h-4 text-brand-primary shrink-0" />
                        {t("settings.playback_components.status_installed")}
                      </p>
                    </>
                  ) : null}

                  {status.stage === "notInstalled" ? (
                    <p className="text-sm text-gray-500 dark:text-gray-400">
                      {t("settings.playback_components.status_not_installed")}
                    </p>
                  ) : null}

                  {status.stage === "invalid" ? (
                    <p className="text-sm text-gray-500 dark:text-gray-400 break-words">
                      {t("settings.playback_components.state_invalid", {
                        reason: status.reason ?? "",
                      })}
                    </p>
                  ) : null}

                  {status.engine === "unavailable" ? (
                    <p className="text-sm text-gray-500 dark:text-gray-400">
                      {unavailableReason !== undefined
                        ? t(UNAVAILABLE_REASON_KEYS[unavailableReason])
                        : t("settings.playback_components.status_unavailable")}
                    </p>
                  ) : null}
                </>
              ) : null}
            </div>

            {progress !== null ? (
              <div className="flex flex-col gap-1 mt-2">
                <div
                  data-testid="fallback-engine-progressbar"
                  role="progressbar"
                  aria-label={t("settings.playback_components.progress_label")}
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={percent ?? undefined}
                  className="h-2 w-full max-w-[280px] sm:max-w-[400px] rounded-full bg-gray-200 dark:bg-[#2A2A2A] overflow-hidden"
                >
                  {determinate ? (
                    <div
                      className="h-full rounded-full bg-brand-primary transition-all"
                      style={{ width: `${String(percent)}%` }}
                    />
                  ) : (
                    <div className="h-full w-1/3 rounded-full bg-brand-primary fallback-progress-indeterminate" />
                  )}
                </div>
              </div>
            ) : null}
    </>
  );
}
