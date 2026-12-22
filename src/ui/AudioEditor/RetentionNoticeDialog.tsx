import { useEffect, useState } from "react";
import { AUDIO_EDITOR_COLORS } from "../../audioEditor/theme";
import { ModalPortal } from "../components/ModalPortal";

interface RetentionNoticeDialogProps {
  onClose: (dontShowAgain: boolean) => void;
}

export function RetentionNoticeDialog({ onClose }: RetentionNoticeDialogProps) {
  const colors = AUDIO_EDITOR_COLORS;
  const [dontShowAgain, setDontShowAgain] = useState(false);

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose(dontShowAgain);
    };
    window.addEventListener("keydown", handleKeyDown, true);
    return () => {
      window.removeEventListener("keydown", handleKeyDown, true);
    };
  }, [dontShowAgain, onClose]);

  return (
    <ModalPortal>
      <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-sm">
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Workspace cleanup notice"
          className="w-[26rem] rounded-xl border p-5 shadow-2xl"
          style={{
            background: colors.panelBackground,
            borderColor: colors.border,
          }}
        >
          <h2
            className="text-base font-semibold"
            style={{ color: colors.textPrimary }}
          >
            Workspace files cleaned up
          </h2>
          <p className="mt-2 text-sm" style={{ color: colors.textSecondary }}>
            DrPlay automatically removes temporary workspace files after the
            retention time you set once you leave the editor, to save storage
            and resources. You can change this anytime in Editor settings.
          </p>
          <div className="mt-4 flex items-center gap-2">
            <label
              className="flex items-center gap-2 text-xs cursor-pointer mr-auto"
              style={{ color: colors.textSecondary }}
            >
              <input
                type="checkbox"
                checked={dontShowAgain}
                onChange={(event) => {
                  setDontShowAgain(event.target.checked);
                }}
                className="h-3.5 w-3.5 accent-[#4285f4]"
              />
              Don't show again
            </label>
            <button
              type="button"
              onClick={() => {
                onClose(dontShowAgain);
              }}
              className="px-3 py-1.5 rounded-lg text-sm font-medium transition-colors"
              style={{
                color: colors.textPrimary,
                border: `1px solid ${colors.border}`,
              }}
            >
              Cancel
            </button>
            <button
              type="button"
              onClick={() => {
                onClose(dontShowAgain);
              }}
              className="px-3 py-1.5 rounded-lg text-sm font-medium text-white transition-colors bg-brand-primary hover:bg-brand-hover"
            >
              OK
            </button>
          </div>
        </div>
      </div>
    </ModalPortal>
  );
}
