import type { RefObject } from "react";
import { Search, Settings } from "lucide-react";
import type { SearchMode } from "../../../../hooks/useDriveSearch";
import type { AvailableValuesMap } from "../../../../search/filters";
import { SearchModeIcon } from "../../../components/SearchModeDropdown";
import { SearchSettingsPanel } from "../SearchSettingsPanel";
import type { TempSearchMode } from "./useTempSearchMode";

interface SearchSettingsTriggerProps {
  searchMode: SearchMode | undefined;
  onSelectSearchMode: ((mode: SearchMode) => void) | undefined;
  isSettingsOpen: boolean;
  onToggleSettings: () => void;
  settingsTriggerRef: RefObject<HTMLButtonElement | null>;
  tempMode: TempSearchMode | null;
  settingsLabel: string;
  availableValues: AvailableValuesMap | undefined;
  closeSettings: () => void;
}

export function SearchSettingsTrigger({
  searchMode,
  onSelectSearchMode,
  isSettingsOpen,
  onToggleSettings,
  settingsTriggerRef,
  tempMode,
  settingsLabel,
  availableValues,
  closeSettings,
}: SearchSettingsTriggerProps) {
  // Search settings gear (P4): replacing the old mode dropdown, the left
  // gutter now shows a gear that opens the search settings panel (mode,
  // advanced filters, display slot, filter reference). The trigger keeps the
  // old ~28px footprint and z-10 gutter stacking (the "icon vanishes when the
  // input gets focus/Ctrl+F" regression), and its accessible name/title always
  // carries the CURRENT mode. A mode change (Ctrl+D or panel selection) briefly
  // swaps the gear for that mode's icon before fading back. The decorative
  // magnifier survives only for callers that do not wire the mode props.
  return (
    <>
      {searchMode !== undefined && onSelectSearchMode !== undefined ? (
        <>
          <button
            ref={settingsTriggerRef}
            type="button"
            aria-label={settingsLabel}
            title={settingsLabel}
            aria-haspopup="dialog"
            aria-expanded={isSettingsOpen}
            data-testid="search-settings-trigger"
            onClick={onToggleSettings}
            className="z-10 absolute left-[0.285714em] top-1/2 -translate-y-1/2 flex items-center justify-center w-[2em] h-[2em] rounded-full hover:bg-gray-100 dark:hover:bg-gray-800 transition-colors focus:outline-none focus:ring-2 focus:ring-brand-primary/40"
          >
            {tempMode === null ? (
              <Settings
                className="w-[1.142857em] h-[1.142857em] text-gray-400"
                aria-hidden="true"
              />
            ) : (
              <>
                {tempMode.phase === "fading" ? (
                  <Settings
                    className="w-[1.142857em] h-[1.142857em] text-gray-400"
                    aria-hidden="true"
                  />
                ) : null}
                <span
                  key={`${tempMode.mode}:${String(tempMode.tick)}`}
                  data-testid="search-settings-temp-mode"
                  data-mode={tempMode.mode}
                  data-phase={tempMode.phase}
                  className={`absolute inset-0 flex items-center justify-center ${
                    tempMode.phase === "fading"
                      ? "search-mode-icon-fading"
                      : tempMode.reducedMotion
                        ? "search-mode-icon-enter-reduced"
                        : "search-mode-icon-enter"
                  }`}
                >
                  <SearchModeIcon
                    mode={tempMode.mode}
                    className="w-[1.142857em] h-[1.142857em] text-gray-400"
                  />
                </span>
              </>
            )}
          </button>
          {isSettingsOpen ? (
            <SearchSettingsPanel
              searchMode={searchMode}
              onSelectSearchMode={onSelectSearchMode}
              availableValues={availableValues}
              triggerRef={settingsTriggerRef}
              onClose={closeSettings}
            />
          ) : null}
        </>
      ) : (
        // z-10 pins the icon above the input's own paint. Without it the
        // focused input (focus ring box-shadow render on WebView2 154)
        // could repaint over the positioned-but-unstacked icon — the
        // "magnifier vanishes on click/Ctrl+F" regression. z-auto loses
        // that race; an explicit stacking wins it unconditionally.
        <Search className="z-10 w-[1.142857em] h-[1.142857em] text-gray-400 absolute left-[0.857143em] top-1/2 -translate-y-1/2" />
      )}
    </>
  );
}
