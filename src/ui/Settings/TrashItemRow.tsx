import {
  RefreshCw,
  LoaderCircle,
  Music,
  Folder,
  Trash2,
  Check,
} from "lucide-react";
import { useRef } from "react";
import { useTranslation } from "react-i18next";
import { FOLDER_MIME } from "../../utils/driveApi";
import { formatBytes } from "../../utils/formatBytes";
import { isVideoFile } from "../../utils/audioQuery";
import { UnknownValue } from "../components/UnknownValue";
import type { SelectionClickModifiers } from "../../utils/selectionRange";

// getTrashedFiles requests size/modifiedTime/trashedTime/appProperties and
// passes them through, so rows show them when present. The deleted date
// follows a fallback chain (see formatDeletedDate): deletedAt is the exact
// timestamp DrPlay writes on soft delete; trashedTime is only populated for
// shared drives; modifiedTime is a documented APPROXIMATION (no official
// Drive doc states trashing bumps it) and "—" beats a fabricated date.
export interface TrashItemData {
  id: string;
  name: string;
  mimeType: string;
  size?: string;
  modifiedTime?: string;
  trashedTime?: string;
  deletedAt?: string;
}

interface TrashItemRowProps {
  item: TrashItemData;
  isSelected: boolean;
  isRestoring: boolean;
  isDeleting: boolean;
  /** modifiers default to a plain click (keyboard activation included). */
  onToggle: (id: string, modifiers?: SelectionClickModifiers) => void;
  onRestore: (id: string) => Promise<void>;
  onDelete: (id: string) => void;
}

// Drive returns sizes as strings (int64); folders have none. Malformed values
// fall back to unknown instead of formatBytes' "0 B".
function formatSizeValue(size?: string): string | undefined {
  if (size === undefined || size === "") return undefined;
  const bytes = Number(size);
  if (!Number.isFinite(bytes)) return undefined;
  return formatBytes(bytes);
}

// Exact-when-available deleted date: deletedAt (appProperties timestamp) →
// trashedTime (shared drives only) → modifiedTime (approximation, NOT the
// trashed time) → undefined when nothing is available. Never fabricate a
// date. Zero-padded day/month for app-wide consistency with the My Drive Date
// column (01/01/2025, not 1/1/2025); the locale still owns the field order.
function formatDeletedDateValue(item: TrashItemData): string | undefined {
  const raw = item.deletedAt ?? item.trashedTime ?? item.modifiedTime;
  if (raw === undefined || raw === "") return undefined;
  const date = new Date(raw);
  if (Number.isNaN(date.getTime())) return undefined;
  return date.toLocaleDateString(undefined, {
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
  });
}

// Inline film icon for files the shared isVideoFile allowlist classifies as
// video. Exact lucide `film` artwork (lucide.dev/icons/film, ISC license) —
// rendered inline so the classification and artwork live next to the row's
// other icons without a second lucide import.
function FilmIcon(): React.JSX.Element {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      width="24"
      height="24"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      className="lucide lucide-film preview-icon w-4 h-4"
    >
      <rect width="18" height="18" x="3" y="3" rx="2" />
      <path d="M7 3v18" />
      <path d="M3 7.5h4" />
      <path d="M3 12h18" />
      <path d="M3 16.5h4" />
      <path d="M17 3v18" />
      <path d="M17 7.5h4" />
      <path d="M17 16.5h4" />
    </svg>
  );
}

export function TrashItemRow({
  item,
  isSelected,
  isRestoring,
  isDeleting,
  onToggle,
  onRestore,
  onDelete,
}: TrashItemRowProps) {
  const { t } = useTranslation();
  const isFolder = item.mimeType === FOLDER_MIME;
  const isBusy = isRestoring || isDeleting;
  // React's change event carries no modifier flags (its synthetic interface has
  // no ctrlKey/shiftKey), so the checkbox records them on mousedown — the one
  // event that has them. Keyboard activation has no mousedown → plain click.
  const pendingModifiersRef = useRef<SelectionClickModifiers>({});
  return (
    <div
      data-testid="trash-row"
      className={`group flex h-12 items-center gap-3 border-b border-gray-200 px-3 transition-colors last:border-b-0 dark:border-[#2A2A2A] ${
        isSelected
          ? "bg-brand-primary/10"
          : "hover:bg-gray-50 dark:hover:bg-white/5"
      }`}
    >
      <span className="relative inline-flex shrink-0">
        <input
          type="checkbox"
          checked={isSelected}
          onMouseDown={(e) => {
            pendingModifiersRef.current = {
              ctrlKey: e.ctrlKey,
              metaKey: e.metaKey,
              shiftKey: e.shiftKey,
            };
          }}
          onChange={() => {
            const modifiers = pendingModifiersRef.current;
            pendingModifiersRef.current = {};
            onToggle(item.id, modifiers);
          }}
          aria-label={item.name}
          className="peer appearance-none w-4 h-4 rounded border-2 border-gray-400 dark:border-gray-500 bg-white dark:bg-[#2a2b2f] checked:bg-brand-primary checked:border-brand-primary cursor-pointer transition-colors"
        />
        <Check
          className="absolute inset-0 m-auto w-3 h-3 text-white opacity-0 peer-checked:opacity-100 pointer-events-none"
          strokeWidth={3}
        />
      </span>
      <div
        className={`w-8 h-8 rounded-lg flex items-center justify-center shrink-0 ${isFolder ? "bg-amber-100 dark:bg-amber-900/30 text-amber-500" : "bg-brand-primary/10 text-brand-text"}`}
      >
        {isFolder ? (
          <Folder className="w-4 h-4" fill="currentColor" />
        ) : isVideoFile(item.mimeType, item.name) ? (
          <FilmIcon />
        ) : (
          <Music className="w-4 h-4" />
        )}
      </div>
      <p
        className="flex-1 min-w-0 truncate text-sm font-medium text-gray-900 dark:text-gray-100"
        title={item.name}
      >
        {item.name}
      </p>
      <UnknownValue
        value={formatDeletedDateValue(item)}
        className="hidden sm:block w-24 shrink-0 text-xs tabular-nums"
        knownClassName="text-gray-500 dark:text-gray-400"
      />
      <UnknownValue
        value={formatSizeValue(item.size)}
        className="w-16 shrink-0 text-right text-xs tabular-nums"
        knownClassName="text-gray-500 dark:text-gray-400"
      />
      {/* Revealed on hover or keyboard focus; touch devices use the checkbox
          + bulk toolbar instead (no hover available). */}
      <div className="flex shrink-0 items-center gap-1 opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100">
        <button
          onClick={() => {
            void onRestore(item.id);
          }}
          disabled={isBusy}
          title={t("settings.restore")}
          aria-label={t("settings.restore")}
          className="p-2 rounded-full text-gray-500 hover:text-gray-900 dark:text-gray-400 dark:hover:text-white hover:bg-gray-100 dark:hover:bg-[#33343a] disabled:opacity-50 transition-colors"
        >
          {isRestoring ? (
            <LoaderCircle className="w-4 h-4 animate-spin" />
          ) : (
            <RefreshCw className="w-4 h-4" />
          )}
        </button>
        <button
          onClick={() => {
            onDelete(item.id);
          }}
          disabled={isBusy}
          title={t("settings.trash_delete_item")}
          aria-label={t("settings.trash_delete_item")}
          className="p-2 rounded-full text-gray-500 hover:text-red-600 dark:text-gray-400 dark:hover:text-red-400 hover:bg-red-50 dark:hover:bg-red-900/20 disabled:opacity-50 transition-colors"
        >
          {isDeleting ? (
            <LoaderCircle className="w-4 h-4 animate-spin" />
          ) : (
            <Trash2 className="w-4 h-4" />
          )}
        </button>
      </div>
    </div>
  );
}
