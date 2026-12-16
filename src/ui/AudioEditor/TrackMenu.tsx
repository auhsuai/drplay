import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  Check,
  ChevronRight,
  Copy,
  FileMusic,
  Gauge,
  MoreHorizontal,
  Pencil,
  RefreshCw,
  SlidersHorizontal,
  Trash2,
} from "lucide-react";
import type { Track } from "../../audioEditor/edl";
import { AUDIO_EDITOR_COLORS } from "../../audioEditor/theme";
import { SAMPLE_RATES } from "../../audioEditor/settings";
import { MoreMenuItem } from "../components/MoreMenu/MoreMenuItem";
import {
  MENU_ITEM_BASE_CLASS,
  MENU_ITEM_DELETE_CLASS,
} from "../components/MoreMenu/constants";
import {
  PANEL_BASE_CLASS,
  SEPARATOR_CLASS,
} from "../components/MoreMenu/menuStyles";
import {
  getContextMenuStyle,
  shouldOpenUpwards,
} from "../components/MoreMenu/menuPositioning";
import { useClickOutside } from "../../hooks/useClickOutside";

export type TrackFormatBitDepth = 16 | 24 | 32;

export interface TrackMenuProps {
  track: Track;
  fallbackSampleRate: number;
  onRename: (trackId: string) => void;
  onDuplicate: (trackId: string) => void;
  onDelete: (trackId: string) => void;
  onFormat: (trackId: string, bitDepth: TrackFormatBitDepth) => void;
  onRate: (trackId: string, sampleRate: number) => void;
  onResample: (trackId: string) => void;
  onApplySetup: (trackId: string) => void;
}

const FORMAT_OPTIONS: {
  bitDepth: TrackFormatBitDepth;
  label: string;
}[] = [
  { bitDepth: 16, label: "16-bit PCM" },
  { bitDepth: 24, label: "24-bit PCM" },
  { bitDepth: 32, label: "32-bit Float" },
];

export function TrackMenu({
  track,
  fallbackSampleRate,
  onRename,
  onDuplicate,
  onDelete,
  onFormat,
  onRate,
  onResample,
  onApplySetup,
}: TrackMenuProps) {
  const colors = AUDIO_EDITOR_COLORS;
  const [isOpen, setIsOpen] = useState(false);
  const [buttonRect, setButtonRect] = useState<DOMRect | null>(null);
  const [openUpwards, setOpenUpwards] = useState(false);
  const [submenu, setSubmenu] = useState<"format" | "rate" | null>(null);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const dropdownRef = useRef<HTMLDivElement | null>(null);

  const closeMenu = () => {
    setIsOpen(false);
    setSubmenu(null);
  };

  useClickOutside([rootRef, dropdownRef], closeMenu, isOpen);

  useEffect(() => {
    if (!isOpen) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.stopPropagation();
      closeMenu();
    };
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [isOpen]);

  const runAndClose = (action: () => void) => {
    action();
    closeMenu();
  };

  const handleMenuKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      closeMenu();
      return;
    }
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    const items = [
      ...event.currentTarget.querySelectorAll<HTMLButtonElement>(
        '[role^="menuitem"]',
      ),
    ];
    if (items.length === 0) return;
    event.preventDefault();
    const index = items.indexOf(document.activeElement as HTMLButtonElement);
    const step = event.key === "ArrowDown" ? 1 : -1;
    const next = (index + step + items.length) % items.length;
    items[next]?.focus();
  };

  const currentBitDepth = track.format?.bitDepth ?? null;
  const currentRate = track.format?.sampleRate ?? fallbackSampleRate;
  const rates = SAMPLE_RATES.includes(currentRate)
    ? SAMPLE_RATES
    : [...SAMPLE_RATES, currentRate].sort((a, b) => a - b);

  return (
    <div ref={rootRef} className="shrink-0">
      <button
        type="button"
        aria-label={`More actions ${track.name}`}
        aria-haspopup="menu"
        aria-expanded={isOpen}
        className="w-6 h-6 rounded-md flex items-center justify-center transition-colors hover:bg-white/10"
        style={{ color: colors.textSecondary }}
        onClick={(event) => {
          event.stopPropagation();
          const rect = event.currentTarget.getBoundingClientRect();
          if (!isOpen) {
            setButtonRect(rect);
            setOpenUpwards(shouldOpenUpwards(rect));
            setSubmenu(null);
          }
          setIsOpen((open) => !open);
        }}
        onKeyDown={(event) => {
          if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
          if (isOpen) return;
          event.preventDefault();
          const rect = event.currentTarget.getBoundingClientRect();
          setButtonRect(rect);
          setOpenUpwards(shouldOpenUpwards(rect));
          setSubmenu(null);
          setIsOpen(true);
        }}
      >
        <MoreHorizontal className="w-4 h-4" aria-hidden="true" />
      </button>

      {isOpen
        ? createPortal(
            <div
              ref={dropdownRef}
              role="menu"
              aria-label={`Track actions ${track.name}`}
              tabIndex={-1}
              className={`${PANEL_BASE_CLASS} fixed`}
              style={getContextMenuStyle({ buttonRect, openUpwards })}
              onClick={(event) => {
                event.stopPropagation();
              }}
              onKeyDown={handleMenuKeyDown}
            >
              <MoreMenuItem
                icon={Pencil}
                label="Rename"
                className={MENU_ITEM_BASE_CLASS}
                onClick={() => {
                  runAndClose(() => {
                    onRename(track.id);
                  });
                }}
              />
              <MoreMenuItem
                icon={Copy}
                label="Duplicate"
                className={MENU_ITEM_BASE_CLASS}
                onClick={() => {
                  runAndClose(() => {
                    onDuplicate(track.id);
                  });
                }}
              />
              <MoreMenuItem
                icon={Trash2}
                label="Delete"
                className={MENU_ITEM_DELETE_CLASS}
                onClick={() => {
                  runAndClose(() => {
                    onDelete(track.id);
                  });
                }}
              />
              <div className={SEPARATOR_CLASS} role="separator" />
              <div className="relative">
                <MoreMenuItem
                  icon={FileMusic}
                  label="Format"
                  className={MENU_ITEM_BASE_CLASS}
                  expanded={submenu === "format"}
                  trailing={
                    <ChevronRight
                      className="w-3.5 h-3.5 ml-auto"
                      aria-hidden="true"
                    />
                  }
                  onClick={() => {
                    setSubmenu((current) =>
                      current === "format" ? null : "format",
                    );
                  }}
                />
                {submenu === "format" ? (
                  <div
                    role="menu"
                    aria-label="Format"
                    className={`${PANEL_BASE_CLASS} absolute left-full top-0 ml-1`}
                  >
                    {FORMAT_OPTIONS.map((option) => {
                      const checked = option.bitDepth === currentBitDepth;
                      return (
                        <MoreMenuItem
                          key={option.bitDepth}
                          icon={Check}
                          iconClassName={
                            checked ? "w-4 h-4" : "w-4 h-4 opacity-0"
                          }
                          label={option.label}
                          checked={checked}
                          className={MENU_ITEM_BASE_CLASS}
                          onClick={() => {
                            runAndClose(() => {
                              onFormat(track.id, option.bitDepth);
                            });
                          }}
                        />
                      );
                    })}
                  </div>
                ) : null}
              </div>
              <div className="relative">
                <MoreMenuItem
                  icon={Gauge}
                  label="Rate"
                  className={MENU_ITEM_BASE_CLASS}
                  expanded={submenu === "rate"}
                  trailing={
                    <ChevronRight
                      className="w-3.5 h-3.5 ml-auto"
                      aria-hidden="true"
                    />
                  }
                  onClick={() => {
                    setSubmenu((current) =>
                      current === "rate" ? null : "rate",
                    );
                  }}
                />
                {submenu === "rate" ? (
                  <div
                    role="menu"
                    aria-label="Rate"
                    className={`${PANEL_BASE_CLASS} absolute left-full top-0 ml-1 max-h-64 overflow-y-auto`}
                  >
                    {rates.map((rate) => {
                      const checked = rate === currentRate;
                      return (
                        <MoreMenuItem
                          key={rate}
                          icon={Check}
                          iconClassName={
                            checked ? "w-4 h-4" : "w-4 h-4 opacity-0"
                          }
                          label={`${String(rate)} Hz`}
                          checked={checked}
                          className={MENU_ITEM_BASE_CLASS}
                          onClick={() => {
                            runAndClose(() => {
                              onRate(track.id, rate);
                            });
                          }}
                        />
                      );
                    })}
                  </div>
                ) : null}
              </div>
              <MoreMenuItem
                icon={RefreshCw}
                label="Resample track..."
                className={MENU_ITEM_BASE_CLASS}
                onClick={() => {
                  runAndClose(() => {
                    onResample(track.id);
                  });
                }}
              />
              <MoreMenuItem
                icon={SlidersHorizontal}
                label="Apply setup"
                className={MENU_ITEM_BASE_CLASS}
                onClick={() => {
                  runAndClose(() => {
                    onApplySetup(track.id);
                  });
                }}
              />
            </div>,
            document.body,
          )
        : null}
    </div>
  );
}
