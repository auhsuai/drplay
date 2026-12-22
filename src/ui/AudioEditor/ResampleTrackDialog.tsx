import { useEffect, useRef, useState } from "react";
import { X } from "lucide-react";
import { AUDIO_EDITOR_COLORS } from "../../audioEditor/theme";
import { SAMPLE_RATES } from "../../audioEditor/settings";
import { ModalPortal } from "../components/ModalPortal";

interface ResampleTrackDialogProps {
  trackName: string;
  currentRate: number;
  onResample: (sampleRate: number) => void;
  onClose: () => void;
}

export function ResampleTrackDialog({
  trackName,
  currentRate,
  onResample,
  onClose,
}: ResampleTrackDialogProps) {
  const colors = AUDIO_EDITOR_COLORS;
  const rates = SAMPLE_RATES.includes(currentRate)
    ? SAMPLE_RATES
    : [...SAMPLE_RATES, currentRate].sort((a, b) => a - b);
  const [rate, setRate] = useState(currentRate);
  const selectRef = useRef<HTMLSelectElement | null>(null);

  useEffect(() => {
    selectRef.current?.focus();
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

  return (
    <ModalPortal>
      <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-sm">
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Resample track"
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
                Resample track
              </h2>
              <p
                className="text-xs truncate mt-0.5"
                style={{ color: colors.textSecondary }}
              >
                {trackName}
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

          <label
            htmlFor="resample-track-rate"
            className="block text-xs mb-1"
            style={{ color: colors.textSecondary }}
          >
            Sample rate
          </label>
          <select
            id="resample-track-rate"
            ref={selectRef}
            value={String(rate)}
            onChange={(event) => {
              setRate(Number(event.target.value));
            }}
            className="w-full rounded-lg px-3 py-2 text-sm outline-none"
            style={{
              background: colors.appBackground,
              color: colors.textPrimary,
              border: `1px solid ${colors.border}`,
            }}
          >
            {rates.map((value) => (
              <option key={value} value={String(value)}>
                {`${String(value)} Hz`}
              </option>
            ))}
          </select>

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
              onClick={() => {
                onResample(rate);
              }}
              className="px-3 py-1.5 rounded-lg text-sm font-medium bg-brand-primary hover:bg-brand-hover text-white transition-colors"
            >
              Resample
            </button>
          </div>
        </div>
      </div>
    </ModalPortal>
  );
}
