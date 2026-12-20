import { CircleAlert, Cpu, LoaderCircle } from "lucide-react";
import { useTranslation } from "react-i18next";
import {
  SETTINGS_GROUP_CLASS,
  SETTINGS_ROW_CLASS,
  SettingsGroupHeader,
} from "../SettingsGroupHeader";

export {
  MPV_FALLBACK_CHANGED_EVENT,
  MPV_FALLBACK_PROGRESS_EVENT,
} from "./constants";
export type {
  FallbackEngineKind,
  FallbackProgress,
  FallbackProgressStage,
  FallbackStage,
  FallbackStatus,
  FallbackUnavailableReason,
} from "./types";
import { errorMessageKey } from "./model";
import { FallbackEngineStatus } from "./FallbackEngineStatus";
import { useFallbackEngine } from "./useFallbackEngine";

export function FallbackEngineSection() {
  const { t } = useTranslation();
  const {
    status,
    statusError,
    setStatusError,
    installing,
    progress,
    loadStatus,
    runInstall,
    percent,
    determinate,
    error,
    unavailableReason,
    actionLabel,
  } = useFallbackEngine(t);

  return (
    <div data-testid="fallback-engine-section" className={SETTINGS_GROUP_CLASS}>
      <SettingsGroupHeader
        title={t("settings.playback_components.section_title")}
        description={t("settings.playback_engine_desc")}
      />

      <div className={SETTINGS_ROW_CLASS}>
        <div className="flex items-center gap-4 min-w-0">
          <div className="w-12 h-12 rounded-xl bg-brand-primary/10 flex items-center justify-center shrink-0">
            <Cpu className="w-6 h-6 text-brand-text" />
          </div>
          <div className="min-w-0">
            <p className="text-base font-semibold text-gray-900 dark:text-gray-100">
              {t("settings.playback_components.engine_name")}
            </p>

            <FallbackEngineStatus
              t={t}
              status={status}
              progress={progress}
              error={error}
              percent={percent}
              determinate={determinate}
              unavailableReason={unavailableReason}
            />
          </div>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          <button
            type="button"
            data-testid="fallback-engine-action"
            onClick={() => {
              // A failed status READ is not an install failure: the button
              // re-reads instead of blindly starting a download. Once a real
              // status is known it installs (or reinstalls).
              if (statusError !== null && status === null) {
                setStatusError(null);
                void loadStatus();
                return;
              }
              void runInstall();
            }}
            disabled={installing}
            className="px-5 py-2.5 bg-brand-primary hover:bg-brand-hover text-white rounded-xl text-sm font-medium transition-all transform active:scale-95 shadow-sm border border-transparent flex items-center gap-2 focus:outline-none focus:ring-2 focus:ring-brand-primary/40 disabled:opacity-50 disabled:cursor-not-allowed"
          >
            {installing ? (
              <LoaderCircle className="w-4 h-4 animate-spin" />
            ) : null}
            {actionLabel}
          </button>
        </div>
      </div>

      {/* Persistent error: never auto-dismissed, never replaces installed
          facts (they stay in the row above). The action button in the row is
          the retry affordance, so there is no second button here. */}
      {error !== null ? (
        <div data-testid="fallback-engine-error" role="alert" className="px-3">
          <p className="flex items-start gap-2 text-sm text-red-500">
            <CircleAlert className="w-4 h-4 shrink-0 mt-0.5" aria-hidden />
            {t(errorMessageKey(error.code))}
          </p>
        </div>
      ) : null}
    </div>
  );
}
