import { FileWarning, TriangleAlert, WifiOff } from "lucide-react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import type { PlayerErrorInfo } from "../../store/playerStore";

export interface ErrorToastProps {
  errorInfo: PlayerErrorInfo | null;
  /**
   * Render inline inside the local (relative) parent instead of the app-wide
   * `#content-area` portal. The full-screen NowPlaying surface sits above the
   * portal target (z-[9999] overlay vs z-50 toast), so it renders this same
   * banner inline from the shared store errorInfo (P2-12-6).
   */
  inline?: boolean;
  /** Sports error action: jump back to the match's source list. */
  onChangeSource?: (() => void) | undefined;
}

export type PlayerErrorTextKey =
  | "player.network_interrupted"
  | "player.engine_closed"
  | "player.format_error"
  | "player.advance_stopped";

export function playerErrorText(
  errorInfo: PlayerErrorInfo,
  t: (key: PlayerErrorTextKey) => string,
): string {
  return errorInfo.code === "network_interrupted"
    ? t("player.network_interrupted")
    : errorInfo.code === "engine_closed"
      ? t("player.engine_closed")
      : errorInfo.code === "format_error"
        ? t("player.format_error")
        : errorInfo.code === "advance_stopped"
          ? t("player.advance_stopped")
          : errorInfo.message;
}

function ErrorIcon({
  type,
  className = "w-5 h-5 shrink-0",
}: {
  type: string;
  className?: string;
}) {
  // Why: the engine reported the player/engine dying (engine_closed), not a
  // network loss — WifiOff would contradict the copy the same way the old
  // mislabelled code did.
  const Icon =
    type === "format_error"
      ? FileWarning
      : type === "engine_closed" || type === "sports_stream_error"
        ? TriangleAlert
        : WifiOff;
  return <Icon className={`${className} text-red-500`} />;
}

export function ErrorToast({
  errorInfo,
  inline = false,
  onChangeSource,
}: ErrorToastProps) {
  const { t } = useTranslation();

  if (!errorInfo) return null;

  // Why: AudioController keeps its VI-language strings as-is (not translated);
  // the toast maps the error codes to translated text so it matches the
  // active locale, and falls back to the raw message for unmapped codes.
  const errorText = playerErrorText(errorInfo, t);

  const toast = (
    <div className="absolute top-[76px] left-4 right-4 h-11 bg-[#2a2b2f] text-white text-sm flex items-center z-50 select-none">
      <div className="flex items-center gap-3 px-4 flex-1 min-w-0">
        <ErrorIcon type={errorInfo.code} />
        <span className="font-medium truncate">{errorText}</span>
      </div>
      {onChangeSource !== undefined ? (
        <button
          type="button"
          data-testid="error-change-source"
          onClick={onChangeSource}
          className="shrink-0 px-3 py-1 mr-2 bg-brand-primary hover:bg-brand-hover text-white rounded-lg text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/40"
        >
          {t("sports.playback.change_source")}
        </button>
      ) : null}
      <div className="w-1.5 self-stretch bg-red-500" />
    </div>
  );

  if (inline) return toast;

  return createPortal(
    toast,
    document.getElementById("content-area") || document.body,
  );
}
