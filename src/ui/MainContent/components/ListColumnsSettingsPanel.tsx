import type { CSSProperties, Ref } from "react";
import { Check, Lock } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { ListColumnsConfig } from "../../../utils/listColumnsConfig";
import {
  assignOptionalColumn,
  isFieldInMetadata,
  isFieldShownInColumn,
  setMetadataField,
  toggleFixedColumn,
} from "../../../utils/listColumnsConfig";
import { OptionDropdown } from "../../components/OptionDropdown";
import type { OptionDropdownOption } from "../../components/OptionDropdown";
import { MENU_ITEM_BASE_CLASS } from "../../components/MoreMenu/constants";
import { SEPARATOR_CLASS } from "../../components/MoreMenu/menuStyles";
import {
  LIST_FIELD_IDS,
  OPTIONAL_LIST_FIELD_IDS,
  getListFieldDef,
  type OptionalListFieldId,
} from "./listFieldRegistry";

const PANEL_CLASS =
  "fixed z-[10000] w-72 bg-white dark:bg-[#2a2b2f] rounded-xl shadow-lg p-1.5 flex flex-col gap-0.5 transition-all animate-in fade-in zoom-in-95 duration-200 border border-transparent ring-0 outline-none";
const SECTION_HEADING_CLASS =
  "px-3 pt-2 pb-1 text-xs font-semibold uppercase tracking-wide text-gray-500 dark:text-gray-400";
const SLOT_LABEL_CLASS =
  "block px-3 pt-1 pb-0.5 text-xs font-medium text-gray-500 dark:text-gray-400";
const SLOT_TRIGGER_CLASS =
  "flex w-full items-center justify-between gap-2 rounded-md px-3 py-2 text-sm text-gray-700 dark:text-gray-200 hover:bg-gray-50 dark:hover:bg-[#33343a] transition-colors focus:outline-none focus-visible:bg-gray-50 dark:focus-visible:bg-[#33343a] group";
const SLOT_MENU_CLASS =
  "absolute left-0 top-full z-50 mt-1 flex max-h-56 w-full flex-col overflow-y-auto rounded-xl bg-white p-1 shadow-xl dark:bg-[#2a2b2f] animate-in fade-in zoom-in-95 duration-200";

interface ListColumnsSettingsPanelProps {
  readonly config: ListColumnsConfig;
  readonly onChange: (config: ListColumnsConfig) => void;
  readonly panelRef?: Ref<HTMLDivElement> | undefined;
  readonly style?: CSSProperties | undefined;
}

function CheckRow({
  label,
  checked,
  title,
  disabled = false,
  dataField,
  dataScope,
  onActivate,
}: {
  label: string;
  checked: boolean;
  title: string;
  disabled?: boolean;
  dataField?: string | undefined;
  dataScope?: "column" | "metadata" | undefined;
  onActivate: () => void;
}) {
  return (
    <button
      type="button"
      role="menuitemcheckbox"
      aria-checked={checked}
      disabled={disabled}
      aria-disabled={disabled ? "true" : undefined}
      title={title}
      data-field={dataField}
      data-scope={dataScope}
      onClick={() => {
        if (disabled) return;
        onActivate();
      }}
      className={`${MENU_ITEM_BASE_CLASS} ${disabled ? "opacity-50 cursor-not-allowed" : ""}`}
    >
      <Check
        aria-hidden="true"
        className={`w-4 h-4 shrink-0 ${checked ? "text-brand-text" : "opacity-0"}`}
      />
      <span className="truncate">{label}</span>
    </button>
  );
}

export function ListColumnsSettingsPanel({
  config,
  onChange,
  panelRef,
  style,
}: ListColumnsSettingsPanelProps) {
  const { t } = useTranslation();
  const fieldLabel = (id: (typeof LIST_FIELD_IDS)[number]): string =>
    t(getListFieldDef(id).labelKey);

  const slotOptions = (slotIndex: 0 | 1): readonly OptionDropdownOption[] => {
    const otherSlot = config.optionalColumns[slotIndex === 0 ? 1 : 0];
    const otherField =
      otherSlot.visible && otherSlot.field !== null ? otherSlot.field : null;
    return [
      { value: "", label: t("drive.col_none") },
      ...OPTIONAL_LIST_FIELD_IDS.map((id) => {
        const inMetadata = isFieldInMetadata(config, id);
        const usedElsewhere = otherField === id;
        const disabled = inMetadata || usedElsewhere;
        return {
          value: id,
          label: fieldLabel(id),
          disabled,
          disabledTitle: inMetadata
            ? t("drive.col_in_metadata")
            : t("drive.col_already_used"),
        };
      }),
    ];
  };

  return (
    <div
      ref={panelRef}
      role="dialog"
      aria-label={t("drive.columns_settings")}
      tabIndex={-1}
      className={PANEL_CLASS}
      style={style}
    >
      <div className={SECTION_HEADING_CLASS}>{t("drive.columns_title")}</div>
      <div
        className="flex items-center gap-2 px-3 py-2 text-sm text-gray-400 dark:text-gray-500"
        aria-disabled="true"
        data-locked="name"
        title={t("drive.col_name_locked")}
      >
        <Lock className="w-4 h-4 shrink-0" aria-hidden="true" />
        <span className="truncate">{t("drive.col_name")}</span>
      </div>

      {([0, 1] as const).map((slotIndex) => {
        const slot = config.optionalColumns[slotIndex];
        const value = slot.visible && slot.field !== null ? slot.field : "";
        return (
          <div key={slotIndex}>
            <span className={SLOT_LABEL_CLASS}>
              {t(slotIndex === 0 ? "drive.col_slot_1" : "drive.col_slot_2")}
            </span>
            <OptionDropdown
              ariaLabel={t(
                slotIndex === 0 ? "drive.col_slot_1" : "drive.col_slot_2",
              )}
              value={value}
              options={slotOptions(slotIndex)}
              onChange={(next) => {
                onChange(
                  assignOptionalColumn(
                    config,
                    slotIndex,
                    next === "" ? null : (next as OptionalListFieldId),
                  ),
                );
              }}
              rootClassName="relative w-full"
              triggerClassName={SLOT_TRIGGER_CLASS}
              menuClassName={SLOT_MENU_CLASS}
            />
          </div>
        );
      })}

      <CheckRow
        label={t("drive.col_date_modified")}
        checked={config.modifiedVisible}
        title={t("drive.col_date_modified")}
        dataField="modified"
        dataScope="column"
        onActivate={() => {
          onChange(
            toggleFixedColumn(config, "modified", !config.modifiedVisible),
          );
        }}
      />
      <CheckRow
        label={t("drive.col_size")}
        checked={config.sizeVisible}
        title={t("drive.col_size")}
        dataField="size"
        dataScope="column"
        onActivate={() => {
          onChange(toggleFixedColumn(config, "size", !config.sizeVisible));
        }}
      />

      <div className={SEPARATOR_CLASS} aria-hidden="true" />
      <div className={SECTION_HEADING_CLASS}>{t("drive.metadata_title")}</div>
      <div className="flex flex-col">
        {LIST_FIELD_IDS.map((id) => {
          const inColumn = isFieldShownInColumn(config, id);
          const inMetadata = isFieldInMetadata(config, id);
          return (
            <CheckRow
              key={id}
              label={fieldLabel(id)}
              checked={inMetadata}
              title={inColumn ? t("drive.col_in_column") : fieldLabel(id)}
              disabled={inColumn}
              dataField={id}
              dataScope="metadata"
              onActivate={() => {
                onChange(setMetadataField(config, id, !inMetadata));
              }}
            />
          );
        })}
      </div>
    </div>
  );
}
