import { captureError } from "./errorLog";
import { safeLocalStorageGet, safeLocalStorageSet } from "./storageKeys";
import {
  LIST_FIELD_IDS,
  OPTIONAL_LIST_FIELD_IDS,
  type ListFieldId,
  type OptionalListFieldId,
} from "../ui/MainContent/components/listFieldRegistry";

/**
 * Persistent, app-wide list column/metadata configuration. One field list
 * (listFieldRegistry) feeds two places: columns and the metadata line under
 * the name; a field lives in at most one of them. Defaults reproduce the
 * current list exactly (Name + Date modified + Size, existing subtitle line).
 */
export const LIST_COLUMNS_CONFIG_KEY = "drplay_list_columns_config";
export const LIST_COLUMNS_CONFIG_CHANGED_EVENT = "list-columns-config-changed";
export const LIST_COLUMNS_CONFIG_VERSION = 1;

const LOG_SOURCE = "listColumnsConfig";

export interface ListColumnSlot {
  readonly field: OptionalListFieldId | null;
  readonly visible: boolean;
}

export interface ListColumnsConfig {
  readonly version: typeof LIST_COLUMNS_CONFIG_VERSION;
  readonly optionalColumns: readonly [ListColumnSlot, ListColumnSlot];
  readonly modifiedVisible: boolean;
  readonly sizeVisible: boolean;
  readonly metadataFields: readonly ListFieldId[];
}

const EMPTY_SLOT: ListColumnSlot = { field: null, visible: false };

export const DEFAULT_LIST_COLUMNS_CONFIG: ListColumnsConfig = {
  version: LIST_COLUMNS_CONFIG_VERSION,
  optionalColumns: [EMPTY_SLOT, EMPTY_SLOT],
  modifiedVisible: true,
  sizeVisible: true,
  metadataFields: [],
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isListFieldId(value: unknown): value is ListFieldId {
  return (
    typeof value === "string" &&
    (LIST_FIELD_IDS as readonly string[]).includes(value)
  );
}

function isOptionalFieldId(value: unknown): value is OptionalListFieldId {
  return (
    typeof value === "string" &&
    (OPTIONAL_LIST_FIELD_IDS as readonly string[]).includes(value)
  );
}

function isColumnSlot(value: unknown): value is ListColumnSlot {
  if (!isRecord(value)) return false;
  const field = value.field;
  return (
    (field === null || isOptionalFieldId(field)) &&
    typeof value.visible === "boolean"
  );
}

function orderMetadataFields(fields: readonly ListFieldId[]): ListFieldId[] {
  const present = new Set(fields);
  return LIST_FIELD_IDS.filter((id) => present.has(id));
}

function withExclusivity(
  config: Omit<ListColumnsConfig, "metadataFields"> & {
    readonly metadataFields: readonly ListFieldId[];
  },
): ListColumnsConfig {
  const metadataFields = orderMetadataFields(config.metadataFields).filter(
    (field) => !isFieldShownInColumn(config, field),
  );
  return { ...config, metadataFields };
}

function errorName(err: unknown): string {
  return err instanceof Error || err instanceof DOMException
    ? err.name
    : "unknown";
}

function logParseFailure(reason: string): void {
  void captureError({
    level: "warn",
    source: LOG_SOURCE,
    message: `list-columns-config-parse-failed:${reason}`,
  });
}

type ConfigDecode =
  | { config: ListColumnsConfig; reason: null }
  | { config: null; reason: string };

function decodeStoredConfig(raw: string): ConfigDecode {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err: unknown) {
    return { config: null, reason: errorName(err) };
  }
  if (!isRecord(parsed) || parsed.version !== LIST_COLUMNS_CONFIG_VERSION) {
    return { config: null, reason: "invalid-shape" };
  }
  const optional = parsed.optionalColumns;
  if (
    !Array.isArray(optional) ||
    optional.length !== 2 ||
    !isColumnSlot(optional[0]) ||
    !isColumnSlot(optional[1]) ||
    typeof parsed.modifiedVisible !== "boolean" ||
    typeof parsed.sizeVisible !== "boolean" ||
    !Array.isArray(parsed.metadataFields) ||
    !parsed.metadataFields.every(isListFieldId)
  ) {
    return { config: null, reason: "invalid-shape" };
  }
  const base: ListColumnsConfig = {
    version: LIST_COLUMNS_CONFIG_VERSION,
    optionalColumns: [optional[0], optional[1]],
    modifiedVisible: parsed.modifiedVisible,
    sizeVisible: parsed.sizeVisible,
    metadataFields: parsed.metadataFields,
  };
  return { config: withExclusivity(base), reason: null };
}

function parseStoredConfig(raw: string): ListColumnsConfig | null {
  const decoded = decodeStoredConfig(raw);
  if (decoded.config === null) {
    logParseFailure(decoded.reason);
    return null;
  }
  return decoded.config;
}

/** Pure validation for cloud sync: same shape rules, no error logging. */
export function parseListColumnsConfigForSync(
  raw: string,
): ListColumnsConfig | null {
  return decodeStoredConfig(raw).config;
}

export function readListColumnsConfig(): ListColumnsConfig {
  const raw = safeLocalStorageGet(
    LIST_COLUMNS_CONFIG_KEY,
    "list-columns-config-read",
    LOG_SOURCE,
  );
  if (raw === null) return DEFAULT_LIST_COLUMNS_CONFIG;
  return parseStoredConfig(raw) ?? DEFAULT_LIST_COLUMNS_CONFIG;
}

function dispatchListColumnsConfigChanged(): void {
  if (
    typeof window === "undefined" ||
    typeof window.dispatchEvent !== "function"
  ) {
    return;
  }
  window.dispatchEvent(new Event(LIST_COLUMNS_CONFIG_CHANGED_EVENT));
}

export function writeListColumnsConfig(config: ListColumnsConfig): void {
  const canonical = withExclusivity(config);
  safeLocalStorageSet(
    LIST_COLUMNS_CONFIG_KEY,
    JSON.stringify(canonical),
    "list-columns-config-write",
    LOG_SOURCE,
  );
  dispatchListColumnsConfigChanged();
}

export function subscribeListColumnsConfig(listener: () => void): () => void {
  if (
    typeof window === "undefined" ||
    typeof window.addEventListener !== "function"
  ) {
    return () => {
      // Window-less runtime: nothing was bound.
    };
  }
  const handleStorage = (event: StorageEvent): void => {
    if (event.key !== LIST_COLUMNS_CONFIG_KEY) return;
    listener();
  };
  window.addEventListener(LIST_COLUMNS_CONFIG_CHANGED_EVENT, listener);
  window.addEventListener("storage", handleStorage);
  return () => {
    window.removeEventListener(LIST_COLUMNS_CONFIG_CHANGED_EVENT, listener);
    window.removeEventListener("storage", handleStorage);
  };
}

export function isFieldShownInColumn(
  config: Pick<
    ListColumnsConfig,
    "optionalColumns" | "modifiedVisible" | "sizeVisible"
  >,
  field: ListFieldId,
): boolean {
  if (field === "modified") return config.modifiedVisible;
  if (field === "size") return config.sizeVisible;
  return config.optionalColumns.some(
    (slot) => slot.visible && slot.field === field,
  );
}

export function isFieldInMetadata(
  config: Pick<ListColumnsConfig, "metadataFields">,
  field: ListFieldId,
): boolean {
  return config.metadataFields.includes(field);
}

export function assignOptionalColumn(
  config: ListColumnsConfig,
  index: 0 | 1,
  field: OptionalListFieldId | null,
): ListColumnsConfig {
  if (field === null) {
    const next = config.optionalColumns.map((slot, slotIndex) =>
      slotIndex === index ? { field: slot.field, visible: false } : slot,
    ) as [ListColumnSlot, ListColumnSlot];
    return { ...config, optionalColumns: next };
  }
  const next = config.optionalColumns.map((slot, slotIndex) => {
    if (slotIndex === index) return { field, visible: true };
    // A visible duplicate in the other slot is hidden (its width placeholder
    // stays); no field ever shows in two columns at once.
    if (slot.visible && slot.field === field) {
      return { field: slot.field, visible: false };
    }
    return slot;
  }) as [ListColumnSlot, ListColumnSlot];
  return withExclusivity({
    ...config,
    optionalColumns: next,
    metadataFields: config.metadataFields.filter((f) => f !== field),
  });
}

export function toggleFixedColumn(
  config: ListColumnsConfig,
  field: "modified" | "size",
  visible: boolean,
): ListColumnsConfig {
  const next: ListColumnsConfig =
    field === "modified"
      ? { ...config, modifiedVisible: visible }
      : { ...config, sizeVisible: visible };
  return withExclusivity(
    visible
      ? {
          ...next,
          metadataFields: next.metadataFields.filter((f) => f !== field),
        }
      : next,
  );
}

export function setMetadataField(
  config: ListColumnsConfig,
  field: ListFieldId,
  enabled: boolean,
): ListColumnsConfig {
  if (enabled) {
    if (isFieldShownInColumn(config, field)) return config;
    if (isFieldInMetadata(config, field)) return config;
    return withExclusivity({
      ...config,
      metadataFields: orderMetadataFields([...config.metadataFields, field]),
    });
  }
  return {
    ...config,
    metadataFields: config.metadataFields.filter((f) => f !== field),
  };
}
