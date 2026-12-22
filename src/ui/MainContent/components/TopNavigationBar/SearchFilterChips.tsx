import type { CSSProperties } from "react";
import { X } from "lucide-react";
import type { FilterSearchInputController } from "../useFilterSearchInput";

const CHIP_STAGGER_MS = 20;
const CHIP_MAX_STAGGER_STEPS = 5;

type ChipDelayStyle = CSSProperties & {
  readonly "--search-chip-delay": string;
};

interface SearchFilterChipsProps {
  filterInput: FilterSearchInputController;
  chipCount: number;
  showChipsUi: boolean;
  chipCountLabel: string;
}

export function SearchFilterChips({
  filterInput,
  chipCount,
  showChipsUi,
  chipCountLabel,
}: SearchFilterChipsProps) {
  return (
    <>
      {showChipsUi && (
        <button
          type="button"
          data-testid="search-filter-chip-badge"
          aria-expanded={!filterInput.chipPanelCollapsed}
          aria-label={chipCountLabel}
          title={chipCountLabel}
          onClick={filterInput.toggleChips}
          className="relative z-[2] inline-flex shrink-0 items-center justify-center rounded-[0.5em] bg-brand-primary/10 px-[0.5em] py-[0.166667em] text-[0.857143em] leading-[1.333333em] font-medium text-brand-text transition-colors hover:bg-brand-primary/20 dark:bg-brand-primary/20"
        >
          {String(chipCount)}
        </button>
      )}
      {showChipsUi && (
        <div
          data-testid="search-filter-chips"
          data-state={filterInput.chipPanelCollapsed ? "collapsed" : "expanded"}
          data-animation={filterInput.chipPanelAnimation}
          aria-hidden={filterInput.chipPanelCollapsed || undefined}
          inert={filterInput.chipPanelCollapsed || undefined}
          className="search-filter-chips min-w-0 shrink"
        >
          <div className="search-filter-chips-track flex items-center gap-[0.285714em]">
            {filterInput.chips.map((chip, index) => {
              const collapsed = filterInput.chipPanelCollapsed;
              const animationClass = collapsed
                ? filterInput.chipPanelReducedMotion
                  ? ""
                  : "search-filter-chip-exit"
                : filterInput.chipPanelAnimation === "enter"
                  ? filterInput.chipPanelReducedMotion
                    ? "search-filter-chip-enter-reduced"
                    : "search-filter-chip-enter"
                  : "";
              const staggerIndex = collapsed ? chipCount - 1 - index : index;
              const delayMs =
                Math.min(Math.max(staggerIndex, 0), CHIP_MAX_STAGGER_STEPS) *
                CHIP_STAGGER_MS;
              const chipStyle: ChipDelayStyle = {
                "--search-chip-delay": `${String(delayMs)}ms`,
              };
              return (
                <span
                  key={chip.id}
                  data-testid="search-filter-chip"
                  style={chipStyle}
                  className={`search-filter-chip relative z-[2] inline-flex min-w-0 shrink items-center gap-[0.166667em] rounded-[0.5em] bg-brand-primary/10 py-[0.166667em] pr-[0.166667em] pl-[0.666667em] text-[0.857143em] leading-[1.333333em] font-medium text-brand-text dark:bg-brand-primary/20 ${animationClass}`.trim()}
                >
                  <button
                    type="button"
                    title={chip.text}
                    onMouseDown={(event) => {
                      event.preventDefault();
                    }}
                    onClick={() => {
                      filterInput.editChipById(chip.id);
                    }}
                    className="max-w-[16em] min-w-0 cursor-text truncate rounded-sm hover:underline focus:outline-none focus-visible:ring-1 focus-visible:ring-brand-primary/50"
                  >
                    {chip.text}
                  </button>
                  <button
                    type="button"
                    aria-label={filterInput.formatRemoveLabel(chip.text)}
                    onMouseDown={(event) => {
                      event.preventDefault();
                    }}
                    onClick={() => {
                      filterInput.removeChipById(chip.id);
                    }}
                    className="rounded-full p-[0.166667em] text-brand-text/80 transition-colors hover:bg-brand-primary/20 hover:text-brand-text"
                  >
                    <X className="h-[1em] w-[1em]" aria-hidden="true" />
                  </button>
                </span>
              );
            })}
          </div>
        </div>
      )}
    </>
  );
}
