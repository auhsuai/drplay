import { useTranslation } from "react-i18next";
import type { DriveItem } from "../../../../types";
import type { ListColumnsConfig } from "../../../../utils/listColumnsConfig";
import type { SongCardMeta } from "../../hooks/useSongCardMetadata";
import { UnknownValue } from "../../../components/UnknownValue";
import {
  getListFieldDef,
  getListFieldValue,
  listFieldTrackClass,
} from "../listFieldRegistry";

interface SongCardColumnsProps {
  item: DriveItem;
  meta: SongCardMeta;
  columnsConfig: ListColumnsConfig;
}

export function SongCardColumns({
  item,
  meta,
  columnsConfig,
}: SongCardColumnsProps) {
  const { t } = useTranslation();
  const modifiedTrack = listFieldTrackClass(
    getListFieldDef("modified"),
    "fixed",
  );
  const sizeTrack = listFieldTrackClass(getListFieldDef("size"), "fixed");
  // Configured info columns. Typography matches the filename
  // (text-sm font-medium) with its exact color tokens
  // (text-gray-800 dark:text-gray-200 via titleClass) — one tone
  // dimmer, not a separate secondary style. Tracks come from the
  // shared column grid (listColumnLayout.ts) so this row and the
  // FileListHeader stay pixel-aligned. Hidden columns keep their
  // exact width as an empty placeholder so other columns never
  // shift; virtual-root rows hide all columns (hideColumns).
  return (
    <>
      {columnsConfig.optionalColumns.map((slot, slotIndex) => {
        if (slot.field === null) return null;
        const def = getListFieldDef(slot.field);
        const trackClass = listFieldTrackClass(def, slotIndex === 0 ? 0 : 1);
        const cellClass = `${trackClass} text-sm font-medium${
          def.align === "right" ? " tabular-nums" : " truncate"
        }`;
        if (!slot.visible) {
          return (
            <span
              key={`optional-${String(slotIndex)}`}
              aria-hidden="true"
              data-column-placeholder={slot.field}
              className={cellClass}
            />
          );
        }
        const value = getListFieldValue(slot.field, {
          item,
          meta,
          t,
        });
        return (
          <UnknownValue
            key={`optional-${String(slotIndex)}`}
            dataColumn={slot.field}
            value={value}
            title={value}
            className={cellClass}
            knownClassName="text-gray-700 dark:text-gray-300"
          />
        );
      })}
      {columnsConfig.modifiedVisible ? (
        <UnknownValue
          dataColumn="modified"
          value={getListFieldValue("modified", { item, meta, t })}
          className={`${modifiedTrack} text-sm font-medium tabular-nums`}
          knownClassName="text-gray-700 dark:text-gray-300"
        />
      ) : (
        <span
          aria-hidden="true"
          data-column-placeholder="modified"
          className={`${modifiedTrack} text-sm font-medium tabular-nums`}
        />
      )}
      {columnsConfig.sizeVisible ? (
        <UnknownValue
          dataColumn="size"
          value={getListFieldValue("size", { item, meta, t })}
          className={`${sizeTrack} text-sm font-medium tabular-nums`}
          knownClassName="text-gray-700 dark:text-gray-300"
        />
      ) : (
        <span
          aria-hidden="true"
          data-column-placeholder="size"
          className={`${sizeTrack} text-sm font-medium tabular-nums`}
        />
      )}
    </>
  );
}
