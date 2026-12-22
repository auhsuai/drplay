import type { KeyboardEvent, MouseEvent } from "react";
import type { DriveItem, Track } from "../../../../types";
import type { SelectionClickModifiers } from "../../../../utils/selectionRange";
import { canActOnSharedItem } from "../../../../utils/rootPermissions";

interface SongCardActivationParams {
  item: DriveItem;
  needsLogin: boolean;
  isSelectionMode: boolean | undefined;
  sharedContext: boolean;
  metaArtist: string | null;
  onPlay: (track: Track) => void;
  onOpenFolder: (id: string, name: string, parentId?: string) => void;
  onToggleSelection: ((id: string) => void) | undefined;
  onSelectionClick:
    ((id: string, modifiers: SelectionClickModifiers) => boolean) | undefined;
}

export function createSongCardActivation({
  item,
  needsLogin,
  isSelectionMode,
  sharedContext,
  metaArtist,
  onPlay,
  onOpenFolder,
  onToggleSelection,
  onSelectionClick,
}: SongCardActivationParams) {
  const handleCardActivate = () => {
    if (needsLogin) return;
    if (isSelectionMode) {
      onToggleSelection?.(item.id);
      return;
    }
    if (item.isFolder) {
      // Folders keep the breadcrumb name from the listing; only the
      // parentId plumbing is special here. Two-arg call when the parent is
      // unknown preserves the drill-down path exactly.
      if (item.parentId !== undefined) {
        onOpenFolder(item.id, item.title, item.parentId);
      } else {
        onOpenFolder(item.id, item.title);
      }
      return;
    }
    const track = item.trackInfo;
    if (!track) return;
    // Shared context: play/download requires an explicit canDownload grant.
    if (!canActOnSharedItem(item, "canDownload", sharedContext)) return;
    // The queue entry keeps the full filename as its display title so the
    // player bar reads like the Drive row it was started from; ID3 only
    // fills the artist.
    onPlay({
      ...track,
      title: track.originalName || track.title,
      artist: metaArtist || track.artist,
    });
  };

  const handleCardKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (needsLogin) return;
    if (e.target !== e.currentTarget) return;
    if (e.key !== "Enter" && e.key !== " ") return;
    e.preventDefault();
    handleCardActivate();
  };

  // Mouse path: Ctrl/Shift are a multi-select gesture resolved by the listing
  // (the ONE entry point is useDriveExplorer.handleSelectionClick, which owns
  // the anchor and the range math). A consumed click must never play/open.
  const handleCardClick = (e: MouseEvent<HTMLDivElement>) => {
    if (needsLogin) return;
    const consumed = onSelectionClick?.(item.id, {
      ctrlKey: e.ctrlKey,
      metaKey: e.metaKey,
      shiftKey: e.shiftKey,
    });
    if (consumed === true) return;
    handleCardActivate();
  };

  // Shift+click would otherwise paint a text selection across the row (the
  // filename is real text). preventDefault on mousedown cancels ONLY that
  // default: the click event still fires, and the list's focus tracking uses
  // pointerdown/capture, which mousedown never touches.
  const handleCardMouseDown = (e: MouseEvent<HTMLDivElement>) => {
    if (e.shiftKey) e.preventDefault();
  };

  return { handleCardKeyDown, handleCardClick, handleCardMouseDown };
}
