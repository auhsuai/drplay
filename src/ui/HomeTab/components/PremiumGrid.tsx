import type { Track } from "../../../types";
import { usePinnedIds } from "../../../hooks/usePinnedIds";
import { PremiumCard } from "./PremiumCard";

const PREMIUM_GRID_CLASS =
  "grid grid-cols-2 md:grid-cols-4 lg:grid-cols-5 gap-6 editor-stagger-rows";

export function PremiumGrid({
  items,
  onPlay,
  token,
  isOverlay,
  onOverlayClick,
  className = PREMIUM_GRID_CLASS,
}: {
  items: Track[];
  onPlay: (track: Track, contextQueue?: Track[]) => void;
  token: string | null;
  isOverlay?: (track: Track, index: number) => boolean;
  onOverlayClick?: () => void;
  className?: string;
}) {
  // One live pins read per grid/section, threaded down as a boolean so the
  // cards never open a liveQuery each.
  const pinnedIds = usePinnedIds();
  return (
    <div className={className}>
      {items.map((track, index) => {
        const isOverlayCard = isOverlay ? isOverlay(track, index) : false;
        return (
          <PremiumCard
            key={track.id}
            track={track}
            onPlay={() => {
              if (isOverlayCard && onOverlayClick) {
                onOverlayClick();
              } else {
                onPlay(track, items);
              }
            }}
            token={token}
            isOverlayBtn={isOverlayCard}
            isPinned={pinnedIds.has(track.id)}
          />
        );
      })}
    </div>
  );
}
