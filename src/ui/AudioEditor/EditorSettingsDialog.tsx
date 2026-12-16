import { useEffect } from "react";
import { X } from "lucide-react";
import { AUDIO_EDITOR_COLORS } from "../../audioEditor/theme";
import type { EditorSettings } from "../../audioEditor/settings";
import { SWITCH_TRACK_CLASS } from "../Settings/components/SettingsGroupHeader";

interface EditorSettingsDialogProps {
  settings: EditorSettings;
  onChange: (settings: EditorSettings) => void;
  onClose: () => void;
}

export function EditorSettingsDialog({
  settings,
  onChange,
  onClose,
}: EditorSettingsDialogProps) {
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", handleKeyDown, true);
    return () => {
      window.removeEventListener("keydown", handleKeyDown, true);
    };
  }, [onClose]);

  const colors = AUDIO_EDITOR_COLORS;
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-sm">
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Editor settings"
        className="w-80 rounded-xl border p-5 shadow-2xl"
        style={{
          background: colors.panelBackground,
          borderColor: colors.border,
        }}
      >
        <div className="flex items-center justify-between mb-4">
          <h2
            className="text-base font-semibold"
            style={{ color: colors.textPrimary }}
          >
            Editor settings
          </h2>
          <button
            type="button"
            aria-label="Close"
            onClick={onClose}
            className="p-1.5 rounded-lg transition-colors hover:bg-white/10"
            style={{ color: colors.textSecondary }}
          >
            <X className="w-4 h-4" aria-hidden="true" />
          </button>
        </div>
        <div className="flex flex-col gap-4">
          <label className="flex items-center justify-between gap-4 cursor-pointer">
            <span className="text-sm" style={{ color: colors.textPrimary }}>
              Fit track height
            </span>
            <span className="relative inline-flex items-center">
              <input
                type="checkbox"
                className="sr-only peer"
                checked={settings.fitTrackHeight}
                onChange={(event) => {
                  onChange({
                    ...settings,
                    fitTrackHeight: event.target.checked,
                  });
                }}
              />
              <span className={SWITCH_TRACK_CLASS} />
            </span>
          </label>
          <label className="flex items-center justify-between gap-4 cursor-pointer">
            <span className="text-sm" style={{ color: colors.textPrimary }}>
              Nhớ chiều cao track
            </span>
            <span className="relative inline-flex items-center">
              <input
                type="checkbox"
                className="sr-only peer"
                checked={settings.rememberTrackHeight}
                onChange={(event) => {
                  onChange({
                    ...settings,
                    rememberTrackHeight: event.target.checked,
                  });
                }}
              />
              <span className={SWITCH_TRACK_CLASS} />
            </span>
          </label>
        </div>
      </div>
    </div>
  );
}
