import { useEffect, useRef, useState } from "react";
import { X } from "lucide-react";
import { AUDIO_EDITOR_COLORS } from "../../audioEditor/theme";
import {
  MAX_CLIP_SPEED_PERCENT,
  MIN_CLIP_SPEED_PERCENT,
  formatSpeedPercentValue,
  type ClipPitchSpeedSettings,
} from "../../audioEditor/editing";
import { SWITCH_TRACK_CLASS } from "../Settings/components/SettingsGroupHeader";
import { ModalPortal } from "../components/ModalPortal";

interface PitchSpeedDialogProps {
  clipLabel: string;
  initial: ClipPitchSpeedSettings;
  onApply: (values: ClipPitchSpeedSettings) => void;
  onClose: () => void;
}

const INPUT_CLASS =
  "w-full rounded-lg px-3 py-2 text-sm outline-none tabular-nums";
const FIELD_LABEL_CLASS = "block text-xs mb-1";

export function PitchSpeedDialog({
  clipLabel,
  initial,
  onApply,
  onClose,
}: PitchSpeedDialogProps) {
  const colors = AUDIO_EDITOR_COLORS;
  const [semitones, setSemitones] = useState(() =>
    formatSpeedPercentValue(initial.semitones),
  );
  const [cents, setCents] = useState(() =>
    formatSpeedPercentValue(initial.cents),
  );
  const [speedPercent, setSpeedPercent] = useState(() =>
    formatSpeedPercentValue(initial.speedPercent),
  );
  const [formantCompensation, setFormantCompensation] = useState(
    initial.formantCompensation,
  );
  const [error, setError] = useState<string | null>(null);
  const firstInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    firstInputRef.current?.focus();
    firstInputRef.current?.select();
  }, []);

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", handleKeyDown, true);
    return () => {
      window.removeEventListener("keydown", handleKeyDown, true);
    };
  }, [onClose]);

  const submit = () => {
    const semi = Number(semitones.trim());
    const cent = Number(cents.trim());
    const speed = Number(speedPercent.trim());
    if (!Number.isFinite(semi) || !Number.isFinite(cent)) {
      setError("Enter a valid pitch");
      return;
    }
    if (
      !Number.isFinite(speed) ||
      speed < MIN_CLIP_SPEED_PERCENT ||
      speed > MAX_CLIP_SPEED_PERCENT
    ) {
      setError(
        `Speed must be ${String(MIN_CLIP_SPEED_PERCENT)}–${String(MAX_CLIP_SPEED_PERCENT)}%`,
      );
      return;
    }
    if (!Number.isFinite(semi + cent / 100)) {
      setError("Enter a valid pitch");
      return;
    }
    onApply({
      semitones: semi,
      cents: cent,
      speedPercent: speed,
      formantCompensation,
    });
  };

  const inputStyle = {
    background: colors.appBackground,
    color: colors.textPrimary,
    border: `1px solid ${colors.border}`,
  };

  return (
    <ModalPortal>
      <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-sm">
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Pitch and speed"
          className="w-80 rounded-xl border p-5 shadow-2xl"
          style={{
            background: colors.panelBackground,
            borderColor: colors.border,
          }}
        >
          <div className="flex items-start justify-between gap-2 mb-4">
            <div className="min-w-0">
              <h2
                className="text-base font-semibold"
                style={{ color: colors.textPrimary }}
              >
                Pitch and speed
              </h2>
              <p
                className="text-xs truncate mt-0.5"
                style={{ color: colors.textSecondary }}
              >
                {clipLabel}
              </p>
            </div>
            <button
              type="button"
              aria-label="Close"
              onClick={onClose}
              className="p-1.5 rounded-lg transition-colors hover:bg-white/10 shrink-0"
              style={{ color: colors.textSecondary }}
            >
              <X className="w-4 h-4" aria-hidden="true" />
            </button>
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div>
              <label
                htmlFor="pitch-speed-semitones"
                className={FIELD_LABEL_CLASS}
                style={{ color: colors.textSecondary }}
              >
                Semitones
              </label>
              <input
                id="pitch-speed-semitones"
                ref={firstInputRef}
                type="number"
                step={1}
                value={semitones}
                onChange={(event) => {
                  setSemitones(event.target.value);
                  setError(null);
                }}
                onKeyDown={(event) => {
                  if (event.key === "Enter") {
                    event.preventDefault();
                    submit();
                  }
                }}
                className={INPUT_CLASS}
                style={inputStyle}
              />
            </div>
            <div>
              <label
                htmlFor="pitch-speed-cents"
                className={FIELD_LABEL_CLASS}
                style={{ color: colors.textSecondary }}
              >
                Cents
              </label>
              <input
                id="pitch-speed-cents"
                type="number"
                step={1}
                value={cents}
                onChange={(event) => {
                  setCents(event.target.value);
                  setError(null);
                }}
                onKeyDown={(event) => {
                  if (event.key === "Enter") {
                    event.preventDefault();
                    submit();
                  }
                }}
                className={INPUT_CLASS}
                style={inputStyle}
              />
            </div>
            <div className="col-span-2">
              <label
                htmlFor="pitch-speed-percent"
                className={FIELD_LABEL_CLASS}
                style={{ color: colors.textSecondary }}
              >
                Speed %
              </label>
              <input
                id="pitch-speed-percent"
                type="number"
                min={MIN_CLIP_SPEED_PERCENT}
                max={MAX_CLIP_SPEED_PERCENT}
                step={0.001}
                value={speedPercent}
                onChange={(event) => {
                  setSpeedPercent(event.target.value);
                  setError(null);
                }}
                onKeyDown={(event) => {
                  if (event.key === "Enter") {
                    event.preventDefault();
                    submit();
                  }
                }}
                className={INPUT_CLASS}
                style={inputStyle}
              />
            </div>
          </div>

          <label className="mt-4 flex items-center justify-between gap-4 cursor-pointer">
            <span className="text-sm" style={{ color: colors.textPrimary }}>
              Optimize for voice
            </span>
            <span className="relative inline-flex items-center">
              <input
                type="checkbox"
                className="sr-only peer"
                checked={formantCompensation}
                onChange={(event) => {
                  setFormantCompensation(event.target.checked);
                }}
              />
              <span className={SWITCH_TRACK_CLASS} />
            </span>
          </label>

          {error ? (
            <p
              role="alert"
              className="mt-3 text-xs"
              style={{ color: colors.snapGuide }}
            >
              {error}
            </p>
          ) : null}

          <div className="mt-5 flex justify-end gap-2">
            <button
              type="button"
              onClick={onClose}
              className="px-3 py-1.5 rounded-lg text-sm font-medium border"
              style={{
                color: colors.textPrimary,
                borderColor: colors.border,
              }}
            >
              Cancel
            </button>
            <button
              type="button"
              onClick={submit}
              className="px-3 py-1.5 rounded-lg text-sm font-medium bg-brand-primary hover:bg-brand-hover text-white transition-colors"
            >
              Done
            </button>
          </div>
        </div>
      </div>
    </ModalPortal>
  );
}
