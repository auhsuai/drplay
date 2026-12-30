import { useState } from "react";
import type { JSX, RefObject } from "react";
import { Folder, Music, Pause, RefreshCw } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { DriveItem } from "../../../../types";
import { isVideoFile } from "../../../../utils/audioQuery";
import { coverRetrySrc, FOLDER_COVER_MAX_RETRIES } from "../../../../utils/coverRetry";
import { PinBadge } from "../../../components/PinBadge";
import { SourceIcon } from "../../../components/SourceIcon";
import { LIST_ICON_TRACK } from "../listColumnLayout";

// Inline film icon for files the shared isVideoFile allowlist classifies as
// video. Exact lucide `film` artwork (lucide.dev/icons/film, ISC license) —
// rendered inline so the classification and artwork live next to the card's
// other icons without a second lucide import. Same artwork TrashItemRow
// ships; w-6 h-6 because this card's tile is w-12 (Trash's tile is w-8 with
// w-4 icons — same proportion).
function FilmIcon(): JSX.Element {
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
      className="lucide lucide-film w-6 h-6"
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

interface SongCardMediaProps {
  item: DriveItem;
  coverUrl: string | null;
  displayName: string;
  imgRef: RefObject<HTMLImageElement | null>;
  needsLogin: boolean;
  isFlashOn: boolean;
  isCurrent: boolean | undefined;
  isPlaying: boolean | undefined;
  isPinned: boolean;
  isRetryablePlaceholder: boolean;
  onClearCover: () => void;
  onRetry: () => void;
}

export function SongCardMedia({
  item,
  coverUrl,
  displayName,
  imgRef,
  needsLogin,
  isFlashOn,
  isCurrent,
  isPlaying,
  isPinned,
  isRetryablePlaceholder,
  onClearCover,
  onRetry,
}: SongCardMediaProps) {
  const { t } = useTranslation();
  // Keyed by URL so a new coverUrl starts a fresh retry budget; a transient
  // error retries bounded times before the folder icon fallback latches.
  const [failedCover, setFailedCover] = useState<{
    url: string;
    attempts: number;
  }>({ url: "", attempts: 0 });
  const rawFolderCoverUrl =
    item.isFolder &&
    item.coverUrl !== undefined &&
    item.coverUrl.trim() !== ""
      ? item.coverUrl
      : null;
  const failedAttempts =
    rawFolderCoverUrl !== null && failedCover.url === rawFolderCoverUrl
      ? failedCover.attempts
      : 0;
  const folderCoverUrl =
    rawFolderCoverUrl !== null && failedAttempts <= FOLDER_COVER_MAX_RETRIES
      ? coverRetrySrc(rawFolderCoverUrl, failedAttempts)
      : null;
  return (
    <div
      className={`relative ${LIST_ICON_TRACK} h-12 rounded-lg flex items-center justify-center shrink-0 overflow-hidden transition-colors ${item.isFolder ? `bg-amber-100 dark:bg-amber-900/30 ${needsLogin ? "text-gray-400 dark:text-gray-500" : "text-amber-500"}` : `bg-gray-200 dark:bg-[#121212] group-hover:bg-brand-primary/10 group-hover:text-brand-text ${isFlashOn || isCurrent ? "bg-brand-primary/10! text-brand-text!" : "text-gray-400"}`}`}
    >
      {coverUrl && !item.isFolder ? (
        <img
          ref={imgRef}
          src={coverUrl}
          alt={displayName}
          loading="lazy"
          decoding="async"
          width={48}
          height={48}
          // The src is already a blob URL built from the picture
          // bytes — an error here means those bytes are corrupt, so
          // drop to the Music icon (no retry chain exists anymore).
          onError={onClearCover}
          className="w-full h-full object-cover"
        />
      ) : folderCoverUrl !== null ? (
        <img
          key={folderCoverUrl}
          src={folderCoverUrl}
          alt={displayName}
          loading="lazy"
          decoding="async"
          width={48}
          height={48}
          onError={() => {
            if (rawFolderCoverUrl !== null) {
              setFailedCover({
                url: rawFolderCoverUrl,
                attempts: failedAttempts + 1,
              });
            }
          }}
          className="w-full h-full object-cover"
        />
      ) : item.isFolder ? (
        item.sourceKind !== undefined ? (
          <SourceIcon source={item.sourceKind} className="w-6 h-6" />
        ) : (
          <Folder className="w-6 h-6" fill="currentColor" />
        )
      ) : isVideoFile(undefined, item.trackInfo?.originalName ?? "") ||
        item.trackInfo?.telegramManifest !== undefined ? (
        <FilmIcon />
      ) : (
        <Music className="w-6 h-6 opacity-80" />
      )}
      {isPinned && <PinBadge />}
      {isRetryablePlaceholder && (
        // S9 fix: a SMALL corner BADGE, not a full-cover overlay. The
        // first cut used `absolute inset-0 opacity-0 group-hover:*`,
        // which still received clicks while invisible — so tapping the
        // cover of a placeholder card retried instead of playing, and
        // touch (no hover) saw nothing yet got blocked. The badge is
        // ALWAYS visible (that is also what distinguishes this card
        // from a permanently-failed one), never covers the play area,
        // and borrows the pause badge's exact visual language below.
        <button
          type="button"
          aria-label={t("common.retry")}
          title={t("common.retry")}
          data-testid="song-card-metadata-retry"
          onClick={(e) => {
            e.stopPropagation();
            onRetry();
          }}
          className="absolute bottom-1 right-1 z-10 rounded-full bg-black/60 p-1 text-white transition-colors hover:bg-black/80 focus-visible:ring-2 focus-visible:ring-white/80"
        >
          <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
        </button>
      )}
      {isCurrent && !isPlaying && (
        <span
          aria-label={t("player.pause")}
          className="absolute bottom-1 right-1 rounded-full bg-black/60 p-1 text-white"
        >
          <Pause className="w-3 h-3" fill="currentColor" />
        </span>
      )}
    </div>
  );
}
