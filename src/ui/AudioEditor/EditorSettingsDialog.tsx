import { useEffect } from "react";
import { X } from "lucide-react";
import { AUDIO_EDITOR_COLORS } from "../../audioEditor/theme";
import {
  customRetentionFromHoursMinutes,
  splitRetentionHoursMinutes,
  type EditorSettings,
  type WorkspaceRetentionMode,
} from "../../audioEditor/settings";
import { SWITCH_TRACK_CLASS } from "../Settings/components/SettingsGroupHeader";
import { ModalPortal } from "../components/ModalPortal";

interface EditorSettingsDialogProps {
  settings: EditorSettings;
  onChange: (settings: EditorSettings) => void;
  onClose: () => void;
}

const RETENTION_OPTIONS: readonly {
  value: WorkspaceRetentionMode;
  label: string;
}[] = [
  { value: "never", label: "Never" },
  { value: "5m", label: "5 minutes" },
  { value: "10m", label: "10 minutes" },
  { value: "30m", label: "30 minutes" },
  { value: "1h", label: "1 hour" },
  { value: "2h", label: "2 hours" },
  { value: "custom", label: "Custom" },
];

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
  const customTime = splitRetentionHoursMinutes(
    settings.workspaceRetentionCustomSeconds,
  );
  const updateRetention = (
    patch: Partial<
      Pick<
        EditorSettings,
        "workspaceRetention" | "workspaceRetentionCustomSeconds"
      >
    >,
  ) => {
    const nextRetention =
      patch.workspaceRetention ?? settings.workspaceRetention;
    const nextCustom =
      patch.workspaceRetentionCustomSeconds ??
      settings.workspaceRetentionCustomSeconds;
    if (
      nextRetention === settings.workspaceRetention &&
      nextCustom === settings.workspaceRetentionCustomSeconds
    ) {
      return;
    }
    onChange({
      ...settings,
      workspaceRetention: nextRetention,
      workspaceRetentionCustomSeconds: nextCustom,
      workspaceRetentionTouched: true,
    });
  };
  const updateCustomTime = (hours: number, minutes: number) => {
    updateRetention({
      workspaceRetentionCustomSeconds: customRetentionFromHoursMinutes(
        hours,
        minutes,
      ),
    });
  };
  const inputStyle = {
    background: colors.waveformBackground,
    borderColor: colors.border,
    color: colors.textPrimary,
    colorScheme: "dark" as const,
  };

  return (
    <ModalPortal>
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
            <div
              className="border-t pt-4 flex flex-col gap-2"
              style={{ borderColor: colors.border }}
            >
              <div className="flex items-center justify-between gap-3">
                <label
                  htmlFor="workspace-retention-select"
                  className="text-sm"
                  style={{ color: colors.textPrimary }}
                >
                  Keep workspace files
                </label>
                <select
                  id="workspace-retention-select"
                  aria-label="Keep workspace files"
                  value={settings.workspaceRetention}
                  onChange={(event) => {
                    updateRetention({
                      workspaceRetention: event.target
                        .value as WorkspaceRetentionMode,
                    });
                  }}
                  className="rounded-lg border px-2 py-1 text-sm focus:outline-none focus:ring-1"
                  style={inputStyle}
                >
                  {RETENTION_OPTIONS.map((option) => (
                    <option key={option.value} value={option.value}>
                      {option.label}
                    </option>
                  ))}
                </select>
              </div>
              {settings.workspaceRetention === "custom" ? (
                <div
                  className="flex items-center justify-between gap-3"
                  role="group"
                  aria-label="Custom retention time"
                >
                  <div className="flex items-center gap-1.5">
                    <input
                      type="number"
                      min={0}
                      max={24}
                      aria-label="Custom retention hours"
                      value={customTime.hours}
                      onChange={(event) => {
                        const value =
                          event.target.value.trim() === ""
                            ? 0
                            : Number(event.target.value);
                        updateCustomTime(value, customTime.minutes);
                      }}
                      className="w-14 rounded-lg border px-2 py-1 text-center text-sm focus:outline-none focus:ring-1"
                      style={inputStyle}
                    />
                    <span
                      className="text-sm font-medium"
                      style={{ color: colors.textSecondary }}
                    >
                      :
                    </span>
                    <input
                      type="number"
                      min={0}
                      max={59}
                      aria-label="Custom retention minutes"
                      value={customTime.minutes}
                      onChange={(event) => {
                        const value =
                          event.target.value.trim() === ""
                            ? 0
                            : Number(event.target.value);
                        updateCustomTime(customTime.hours, value);
                      }}
                      className="w-14 rounded-lg border px-2 py-1 text-center text-sm focus:outline-none focus:ring-1"
                      style={inputStyle}
                    />
                    <span
                      className="text-xs"
                      style={{ color: colors.textSecondary }}
                    >
                      hh:mm
                    </span>
                  </div>
                  <span
                    className="text-xs"
                    style={{ color: colors.textSecondary }}
                  >
                    max 24:00
                  </span>
                </div>
              ) : null}
            </div>
          </div>
        </div>
      </div>
    </ModalPortal>
  );
}
