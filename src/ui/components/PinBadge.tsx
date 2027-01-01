import { Pin } from "lucide-react";
import { useTranslation } from "react-i18next";

const PIN_BADGE_SIZES = {
  xs: { box: "top-0.5 right-0.5", icon: "h-2.5 w-2.5" },
  sm: { box: "top-1 right-1", icon: "h-3 w-3" },
  md: { box: "top-2 right-2", icon: "h-4 w-4" },
} as const;

export type PinBadgeSize = keyof typeof PIN_BADGE_SIZES;

/**
 * Non-interactive pinned-state overlay for thumbnail/icon tiles.
 *
 * Renders a white Pin icon inside a dark pill matching the pause badge
 * (`bg-black/60 rounded-full p-0.5 text-white`), anchored to the tile's
 * top-right corner; callers must keep the tile `relative overflow-hidden`.
 * `pointer-events-none` guarantees it never blocks card clicks or the
 * bottom-right retry/pause badges.
 */
export function PinBadge({ size = "sm" }: { size?: PinBadgeSize | undefined }) {
  const { t } = useTranslation();
  const { box, icon } = PIN_BADGE_SIZES[size];
  return (
    <span
      data-testid="pin-badge"
      role="img"
      aria-label={t("pin_to_top")}
      className={`pointer-events-none absolute z-10 rounded-full bg-black/60 p-0.5 text-white ${box}`}
    >
      <Pin className={icon} fill="currentColor" aria-hidden="true" />
    </span>
  );
}
