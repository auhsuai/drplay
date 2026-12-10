import { Upload } from "lucide-react";

/**
 * Floating upload bubble (P7): the upload counterpart of `DownloadFab`.
 *
 * Deliberately NOT a second instance of `DownloadFab`. That component owns a
 * draggable bubble whose position is persisted under ONE storage key, so two
 * instances would restore the same coordinates and paint exactly on top of each
 * other. The upload bubble is therefore a fixed, non-draggable pill on the
 * LEFT edge of the content area: the download bubble owns the right column (and
 * its panel too), so the two can never overlap whatever the user dragged the
 * download bubble to.
 *
 * Visible only while a transfer is in flight (and while its panel is closed),
 * matching the download bubble's rule: no job, no button.
 */
interface UploadFabProps {
  visible: boolean;
  onClick: () => void;
  /** e.g. "3" — how many files are still in flight. */
  badge?: string | undefined;
  /** Accessible label for the button. */
  label: string;
}

export function UploadFab({ visible, onClick, badge, label }: UploadFabProps) {
  if (!visible) return null;

  return (
    <button
      type="button"
      data-testid="upload-fab"
      aria-label={label}
      onClick={onClick}
      className="absolute left-4 bottom-4 z-40 w-12 h-12 rounded-full border border-gray-300 dark:border-white/25 bg-white dark:bg-[#2a2b2f] text-gray-900 dark:text-white shadow-xl flex items-center justify-center hover:shadow-2xl transition-shadow"
    >
      <Upload className="w-5 h-5 pointer-events-none" strokeWidth={2} />
      {badge !== undefined && (
        <span
          aria-hidden="true"
          className="absolute -top-1.5 -right-1.5 rounded-full bg-brand-primary text-white text-[10px] leading-none font-semibold px-1.5 py-1 pointer-events-none"
        >
          {badge}
        </span>
      )}
    </button>
  );
}
