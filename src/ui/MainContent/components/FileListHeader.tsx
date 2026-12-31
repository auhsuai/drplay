import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Logs } from "lucide-react";
import { useTranslation } from "react-i18next";
import { useClickOutside } from "../../../hooks/useClickOutside";
import { useListColumnsConfig } from "../../../hooks/useListColumnsConfig";
import { ListColumnsSettingsPanel } from "./ListColumnsSettingsPanel";
import { HhpandaHeaderRefresh } from "./HhpandaListingStatus";
import { SieutamphimHeaderRefresh } from "./SieutamphimListingStatus";
import { Source3HeaderRefresh } from "./Source3ListingStatus";
import type { Source3ListingRefreshState } from "../../../hooks/useSource3ListingRefresh";
import type { HhpandaListingRefreshState } from "../../../hooks/useHhpandaListingRefresh";
import type { StpListingRefreshState } from "../../../hooks/useSieutamphimListingRefresh";
import {
  getListFieldDef,
  listFieldHeaderAlignClass,
  listFieldTrackClass,
} from "./listFieldRegistry";
import {
  LIST_ACTIONS_TRACK,
  LIST_GAP,
  LIST_HEADER_PADDING,
  LIST_ICON_TRACK,
  LIST_NAME_TRACK,
} from "./listColumnLayout";

export interface FileListHeaderProps {
  /** Full sort string from driveStore ("name", "modifiedTime desc", …). */
  sortOption: string;
  /** Same chain TabContentRouter persists (store + drplay_sort_option LS). */
  onSortChange?: (option: string) => void;
  /**
   * Optional override for the Date column label. My Drive omits it (keeps
   * t("drive.col_date_modified")); the Recent full view passes its own label
   * ("Last played") because that column shows play recency, not file mtime.
   */
  dateLabel?: string | undefined;
  /**
   * Shared HHPanda refresh state; when active, renders the refresh button in
   * the leading icon track (before the Name column). Omit to keep it a spacer.
   */
  hhpandaRefresh?: HhpandaListingRefreshState | undefined;
  /** Shared SieuTamPhim refresh state; same leading-slot placement as HHPanda. */
  stpRefresh?: StpListingRefreshState | undefined;
  /** Shared Video source 3 refresh state; same leading-slot placement. */
  source3Refresh?: Source3ListingRefreshState | undefined;
}

const SETTINGS_PANEL_WIDTH_PX = 288;
const SETTINGS_PANEL_MAX_HEIGHT_PX = 420;
const SETTINGS_PANEL_GAP_PX = 8;
const VIEWPORT_MARGIN_PX = 8;

function settingsPanelPosition(button: HTMLElement): {
  top: number;
  left: number;
} {
  const rect = button.getBoundingClientRect();
  const viewportWidth = window.innerWidth;
  const viewportHeight = window.innerHeight;
  const left = Math.max(
    VIEWPORT_MARGIN_PX,
    Math.min(
      rect.right - SETTINGS_PANEL_WIDTH_PX,
      viewportWidth - SETTINGS_PANEL_WIDTH_PX - VIEWPORT_MARGIN_PX,
    ),
  );
  const top = Math.max(
    VIEWPORT_MARGIN_PX,
    Math.min(
      rect.bottom + SETTINGS_PANEL_GAP_PX,
      viewportHeight - SETTINGS_PANEL_MAX_HEIGHT_PX - VIEWPORT_MARGIN_PX,
    ),
  );
  return { top, left };
}

// aria-sort value for one column header given the full sort string. Columns
// that are not the active base report "none" (ARIA: a sortable column header
// declares a direction only while it owns the sort). An unknown base (garbage
// LS value like "name_natural") leaves every column at "none" — honest and
// safe (the same tolerance the removed dropdown label had).
function ariaSortFor(
  base: string,
  sortOption: string,
): "ascending" | "descending" | "none" {
  const activeBase = sortOption.replace(" desc", "");
  if (base !== activeBase) return "none";
  return sortOption.endsWith(" desc") ? "descending" : "ascending";
}

// Blue circular directional indicator shown on the active sort column
// (Google Drive pattern: small brand-blue disc, contrasting arrow). Artwork
// mirrors TrashItemsContent's SortIndicator verbatim — the two headers are
// one visual language (arrow-up is lucide's, ISC; disc reuses the row's
// brand-primary token).
function SortIndicator({ desc }: { desc: boolean }) {
  return (
    <span
      aria-hidden="true"
      className="flex w-[22px] h-[22px] shrink-0 items-center justify-center rounded-full bg-brand-primary text-white"
    >
      <svg
        xmlns="http://www.w3.org/2000/svg"
        width="16"
        height="16"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="3"
        strokeLinecap="round"
        strokeLinejoin="round"
        className={desc ? "rotate-180" : ""}
      >
        <path d="m5 12 7-7 7 7" />
        <path d="M12 19V5" />
      </svg>
    </span>
  );
}

// Sortable column header for the My Drive list, mirroring the Trash screen's
// sticky header (TrashItemsContent.tsx): same column classes, same
// aria-sort-on-wrapper semantics, same blue-disc indicator. Presentational
// only — sort state stays in driveStore; clicks flow through the existing
// onSortChange chain.
//
// NOTE: changing the sort clears selection and resets the page (the existing
// useDriveExplorer contract) — an accepted inheritance, documented here so it
// is not mistaken for a header-specific regression.
export function FileListHeader({
  sortOption,
  onSortChange,
  dateLabel,
  hhpandaRefresh,
  stpRefresh,
  source3Refresh,
}: FileListHeaderProps) {
  const { t } = useTranslation();
  const [config, setConfig] = useListColumnsConfig();
  const [isSettingsOpen, setIsSettingsOpen] = useState(false);
  const [panelPosition, setPanelPosition] = useState<{
    top: number;
    left: number;
  } | null>(null);
  const settingsButtonRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);

  const closeSettings = useCallback(() => {
    setIsSettingsOpen(false);
  }, []);

  useClickOutside([panelRef, settingsButtonRef], closeSettings, isSettingsOpen);

  useEffect(() => {
    if (!isSettingsOpen) return;
    panelRef.current?.focus();
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.stopPropagation();
      closeSettings();
      settingsButtonRef.current?.focus();
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => {
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [isSettingsOpen, closeSettings]);

  const toggle = (base: string): void => {
    if (!onSortChange) return;
    if (sortOption.replace(" desc", "") === base) {
      // Active column: toggle direction (strip/append the " desc" suffix).
      onSortChange(
        sortOption.endsWith(" desc")
          ? sortOption.replace(" desc", "")
          : `${sortOption} desc`,
      );
      return;
    }
    // Inactive column: apply that column's default direction. Size defaults
    // to desc (largest first) like Trash and Google Drive. This header is now
    // the single sorting entry point for My Drive (the toolbar dropdown was
    // removed), so "size desc" is the one and only first-click behavior.
    onSortChange(base === "name" ? "name" : `${base} desc`);
  };

  const modifiedDef = getListFieldDef("modified");
  const sizeDef = getListFieldDef("size");
  const showHhpandaRefresh = hhpandaRefresh?.active === true;
  const showStpRefresh = !showHhpandaRefresh && stpRefresh?.active === true;
  const showSource3Refresh =
    !showHhpandaRefresh &&
    !showStpRefresh &&
    source3Refresh?.active === true;
  const showRefresh =
    showHhpandaRefresh || showStpRefresh || showSource3Refresh;
  const modifiedTrack = listFieldTrackClass(modifiedDef, "fixed");
  const sizeTrack = listFieldTrackClass(sizeDef, "fixed");

  return (
    <div
      role="presentation"
      className={`mt-2.5 flex items-center ${LIST_GAP} ${LIST_HEADER_PADDING}`}
    >
      {/* One shared column grid (listColumnLayout.ts) drives this header and
          the SongCard rows, so every label sits pixel-exactly above its
          values — change a track there and both sides move together. */}
      <span
        className={`${LIST_ICON_TRACK} shrink-0 flex items-center justify-center`}
        aria-hidden={showRefresh ? undefined : true}
      >
        {showHhpandaRefresh ? (
          <HhpandaHeaderRefresh refresh={hhpandaRefresh} />
        ) : showStpRefresh ? (
          <SieutamphimHeaderRefresh refresh={stpRefresh} />
        ) : showSource3Refresh ? (
          <Source3HeaderRefresh refresh={source3Refresh} />
        ) : null}
      </span>
      <span
        role="columnheader"
        aria-sort={ariaSortFor("name", sortOption)}
        className={`${LIST_NAME_TRACK} flex`}
      >
        <button
          type="button"
          onClick={() => {
            toggle("name");
          }}
          className="flex-1 min-w-0 flex items-center gap-1 truncate text-left text-[15px] font-semibold text-gray-500 dark:text-gray-400 hover:text-gray-900 dark:hover:text-white transition-colors cursor-pointer"
        >
          <span className="truncate">{t("drive.col_name")}</span>
          {sortOption.replace(" desc", "") === "name" && (
            <SortIndicator desc={sortOption.endsWith(" desc")} />
          )}
        </button>
      </span>

      {config.optionalColumns.map((slot, slotIndex) => {
        if (slot.field === null) return null;
        const def = getListFieldDef(slot.field);
        const slotKind = slotIndex === 0 ? 0 : 1;
        const trackClass = listFieldTrackClass(def, slotKind);
        if (!slot.visible) {
          return (
            <span
              key={`optional-${String(slotIndex)}`}
              aria-hidden="true"
              data-column-placeholder={slot.field}
              className={trackClass}
            />
          );
        }
        return (
          <span
            key={`optional-${String(slotIndex)}`}
            role="columnheader"
            aria-sort="none"
            data-column={slot.field}
            className={`${trackClass} text-[15px] font-semibold text-gray-500 dark:text-gray-400`}
          >
            <span
              className={`${listFieldHeaderAlignClass(def)} min-w-0 truncate`}
            >
              <span className="truncate">{t(def.labelKey)}</span>
            </span>
          </span>
        );
      })}

      {config.modifiedVisible ? (
        <span
          role="columnheader"
          aria-sort={ariaSortFor("modifiedTime", sortOption)}
          data-column="modified"
          className={modifiedTrack}
        >
          <button
            type="button"
            onClick={() => {
              toggle("modifiedTime");
            }}
            className="flex w-full items-center gap-1 text-left text-[15px] font-semibold text-gray-500 dark:text-gray-400 hover:text-gray-900 dark:hover:text-white transition-colors cursor-pointer"
          >
            <span className="truncate">
              {dateLabel ?? t(modifiedDef.labelKey)}
            </span>
            {sortOption.replace(" desc", "") === "modifiedTime" && (
              <SortIndicator desc={sortOption.endsWith(" desc")} />
            )}
          </button>
        </span>
      ) : (
        <span
          aria-hidden="true"
          data-column-placeholder="modified"
          className={modifiedTrack}
        />
      )}

      {config.sizeVisible ? (
        <span
          role="columnheader"
          aria-sort={ariaSortFor("size", sortOption)}
          data-column="size"
          className={sizeTrack}
        >
          <button
            type="button"
            onClick={() => {
              toggle("size");
            }}
            className="flex w-full items-center justify-end gap-1 text-right text-[15px] font-semibold text-gray-500 dark:text-gray-400 hover:text-gray-900 dark:hover:text-white transition-colors cursor-pointer"
          >
            <span className="truncate">{t(sizeDef.labelKey)}</span>
            {sortOption.replace(" desc", "") === "size" && (
              <SortIndicator desc={sortOption.endsWith(" desc")} />
            )}
          </button>
        </span>
      ) : (
        <span
          aria-hidden="true"
          data-column-placeholder="size"
          className={sizeTrack}
        />
      )}

      {/* Same fixed actions track as the row's MoreMenu box, so Size's right
          edge lines up on both sides. The settings button sits at the right
          end of the header row and opens the Columns + Metadata panel. */}
      <span
        className={`${LIST_ACTIONS_TRACK} shrink-0 flex items-center justify-end`}
      >
        <button
          ref={settingsButtonRef}
          type="button"
          aria-label={t("drive.columns_settings")}
          title={t("drive.columns_settings")}
          aria-haspopup="dialog"
          aria-expanded={isSettingsOpen}
          onClick={(event) => {
            event.stopPropagation();
            if (isSettingsOpen) {
              closeSettings();
              return;
            }
            setPanelPosition(settingsPanelPosition(event.currentTarget));
            setIsSettingsOpen(true);
          }}
          className="relative p-2 rounded-full transition-all focus:outline-none focus:ring-2 focus:ring-brand-primary/40 text-gray-400 hover:text-gray-900 dark:hover:text-white hover:bg-gray-100 dark:hover:bg-[#33343a]"
        >
          <Logs className="w-5 h-5" aria-hidden="true" />
        </button>
      </span>

      {isSettingsOpen &&
        panelPosition !== null &&
        createPortal(
          <ListColumnsSettingsPanel
            config={config}
            onChange={setConfig}
            panelRef={panelRef}
            style={{ top: panelPosition.top, left: panelPosition.left }}
          />,
          document.body,
        )}
    </div>
  );
}
