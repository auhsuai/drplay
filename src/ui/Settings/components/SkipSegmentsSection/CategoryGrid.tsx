import { Tags } from "lucide-react";
import type { TFunction } from "i18next";
import { OptionDropdown } from "../../../components/OptionDropdown";
import type {
  SkipAction,
  SkipCategory,
  SkipCategoryActions,
} from "../../../../utils/skipSegments/types";
import {
  SKIP_CATEGORY_ORDER,
  SKIP_CATEGORY_STYLE,
} from "../../../../utils/skipSegments/types";
import {
  CATEGORY_CELL_CLASS,
  CATEGORY_DIVIDER_CLASS,
  CATEGORY_DROPDOWN_MENU_CLASS,
  CATEGORY_DROPDOWN_TRIGGER_CLASS,
  CATEGORY_GUIDE_CLASS,
  CATEGORY_GUIDE_TESTID,
  CATEGORY_GRID_CLASS,
  CATEGORY_GRID_TESTID,
  CHILD_ICON_CLASS,
  CHILD_ROW_CLASS,
  CHILD_TILE_CLASS,
  DOT_CLASS,
  SECTION_CHILD_LABEL_CLASS,
  SKIP_GRID_COLUMNS,
} from "./constants";
import {
  actionLabel,
  categoryActionAriaLabel,
  categoryActionTestId,
  categoryLabel,
  categoryNameTestId,
  categoryTestId,
  isSkipAction,
} from "./model";

interface CategoryGridProps {
  t: TFunction;
  categoryActions: SkipCategoryActions;
  actionOptions: { value: SkipAction; label: string }[];
  setCategoryAction: (category: SkipCategory, action: SkipAction) => void;
}

export function CategoryGrid({
  t,
  categoryActions,
  actionOptions,
  setCategoryAction,
}: CategoryGridProps): React.JSX.Element {
  return (
    <>
      <div className={CHILD_ROW_CLASS}>
        <span className={CHILD_TILE_CLASS}>
          <Tags aria-hidden="true" className={CHILD_ICON_CLASS} />
        </span>
        <p className={SECTION_CHILD_LABEL_CLASS}>
          {t("skip_segments.settings.categories")}
        </p>
      </div>

      <div className="relative">
        <div
          aria-hidden="true"
          data-testid={CATEGORY_GUIDE_TESTID}
          className={CATEGORY_GUIDE_CLASS}
        />
        <div data-testid={CATEGORY_GRID_TESTID} className={CATEGORY_GRID_CLASS}>
          {SKIP_CATEGORY_ORDER.map((category, index) => {
            const label = categoryLabel(category);
            const action = categoryActions[category];
            const isLastColumn =
              index % SKIP_GRID_COLUMNS === SKIP_GRID_COLUMNS - 1;
            return (
              <div
                key={category}
                data-testid={categoryTestId(category)}
                className={`${CATEGORY_CELL_CLASS} ${
                  isLastColumn ? "" : CATEGORY_DIVIDER_CLASS
                }`}
              >
                {/* The dot stays whatever the action: the setting decides
                    what the player DOES, not whether the category exists. */}
                <span
                  aria-hidden="true"
                  className={`${SKIP_CATEGORY_STYLE[category].dot} ${DOT_CLASS}`}
                />
                <span
                  data-testid={categoryNameTestId(category)}
                  className={`${SECTION_CHILD_LABEL_CLASS} flex-1 min-w-0 truncate`}
                >
                  {label}
                </span>
                <div
                  data-testid={categoryActionTestId(category)}
                  className="shrink-0"
                >
                  <OptionDropdown
                    ariaLabel={categoryActionAriaLabel(
                      label,
                      actionLabel(action),
                    )}
                    value={action}
                    options={actionOptions}
                    triggerClassName={CATEGORY_DROPDOWN_TRIGGER_CLASS}
                    menuClassName={CATEGORY_DROPDOWN_MENU_CLASS}
                    onChange={(value) => {
                      if (isSkipAction(value)) {
                        setCategoryAction(category, value);
                      }
                    }}
                  />
                </div>
              </div>
            );
          })}
        </div>
      </div>
    </>
  );
}
