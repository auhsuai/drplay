import { useEffect } from "react";
import { AUDIO_EDITOR_COLORS } from "../../audioEditor/theme";
import { ModalPortal } from "../components/ModalPortal";

interface WorkspaceReimportDialogProps {
  status: "loading" | "error";
  percent: number;
  error: string | null;
  onRetry: () => void;
}

export function WorkspaceReimportDialog({
  status,
  percent,
  error,
  onRetry,
}: WorkspaceReimportDialogProps) {
  const colors = AUDIO_EDITOR_COLORS;
  const clampedPercent = Math.min(100, Math.max(0, percent));
  const roundedPercent = Math.round(clampedPercent);

  useEffect(() => {
    const blockEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
      }
    };
    window.addEventListener("keydown", blockEscape, true);
    return () => {
      window.removeEventListener("keydown", blockEscape, true);
    };
  }, []);

  return (
    <ModalPortal>
      <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/60 backdrop-blur-sm">
        <div
          role="dialog"
          aria-modal="true"
          aria-label={
            status === "loading"
              ? "Reimporting workspace files"
              : "Reimport failed"
          }
          className="w-96 rounded-xl border p-5 shadow-2xl"
          style={{
            background: colors.panelBackground,
            borderColor: colors.border,
          }}
        >
          {status === "loading" ? (
            <>
              <h2
                className="text-base font-semibold"
                style={{ color: colors.textPrimary }}
              >
                Reimporting...
              </h2>
              <p
                className="mt-1 text-sm"
                style={{ color: colors.textSecondary }}
              >
                Downloading workspace files from Drive
              </p>
              <div className="mt-4 flex flex-col gap-2">
                <div
                  role="progressbar"
                  aria-label="Reimport progress"
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={roundedPercent}
                  className="h-2 w-full overflow-hidden rounded-full"
                  style={{ background: colors.waveformBackground }}
                >
                  <div
                    className="h-full rounded-full transition-[width] duration-150"
                    style={{
                      width: `${String(clampedPercent)}%`,
                      background: colors.focusBorder,
                    }}
                  />
                </div>
                <span
                  className="self-end text-xs tabular-nums"
                  style={{ color: colors.textSecondary }}
                >
                  {roundedPercent}%
                </span>
              </div>
            </>
          ) : (
            <>
              <h2
                className="text-base font-semibold"
                style={{ color: colors.textPrimary }}
              >
                Reimport failed
              </h2>
              <p
                role="alert"
                className="mt-2 text-sm break-words"
                style={{ color: colors.textSecondary }}
              >
                {error ?? "Could not reimport workspace files"}
              </p>
              <div className="mt-4 flex justify-end">
                <button
                  type="button"
                  onClick={onRetry}
                  className="px-3 py-1.5 rounded-lg text-sm font-medium text-white transition-colors bg-brand-primary hover:bg-brand-hover"
                >
                  Retry
                </button>
              </div>
            </>
          )}
        </div>
      </div>
    </ModalPortal>
  );
}
