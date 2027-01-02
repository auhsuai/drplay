import type { TFunction } from "i18next";
import type { DriveItem } from "../../../types";
import {
  LOSSLESS_CODECS,
  LOSSLESS_EXTENSIONS,
} from "../../../search/filters/fields";
import { sourceLabelKey } from "../../../utils/sourceLabels";
import { formatDuration } from "../utils/formatDuration";
import {
  formatModifiedDateValue,
  formatSizeValue,
} from "./SongCard/songCardModel";
import {
  LIST_DATE_WIDTH,
  LIST_DATE_WIDTH_PX,
  LIST_NUMBER_WIDTH,
  LIST_NUMBER_WIDTH_PX,
  LIST_OPTIONAL_RESPONSIVE,
  LIST_SHORT_TEXT_WIDTH,
  LIST_SHORT_TEXT_WIDTH_PX,
  LIST_SIZE_WIDTH,
  LIST_SIZE_WIDTH_PX,
  LIST_TEXT_WIDTH,
  LIST_TEXT_WIDTH_PX,
} from "./listColumnLayout";

/**
 * Single source of truth for the column/metadata field list: one definition
 * per field (label key, kind, width, alignment, value accessor). The header
 * chooser, the metadata-line toggles and the row cells all read this list, so
 * a field can never appear only on one side (search/display parity).
 */
export const LIST_FIELD_IDS = [
  "artist",
  "album",
  "year",
  "genre",
  "duration",
  "quality",
  "bitrate",
  "samplerate",
  "bitdepth",
  "codec",
  "resolution",
  "subtitle",
  "type",
  "source",
  "modified",
  "size",
  "plays",
  "watched",
] as const;

export type ListFieldId = (typeof LIST_FIELD_IDS)[number];
export type OptionalListFieldId = Exclude<ListFieldId, "modified" | "size">;

export type ListFieldKind = "text" | "number" | "size" | "date" | "duration";

export type ListFieldLabelKey =
  | "drive.col_date_modified"
  | "drive.col_size"
  | "filters.fields.artist.label"
  | "filters.fields.album.label"
  | "filters.fields.year.label"
  | "filters.fields.genre.label"
  | "filters.fields.duration.label"
  | "filters.fields.bitrate.label"
  | "filters.fields.samplerate.label"
  | "filters.fields.bitdepth.label"
  | "filters.fields.codec.label"
  | "filters.fields.resolution.label"
  | "filters.fields.subtitle.label"
  | "filters.fields.quality.label"
  | "filters.fields.type.label"
  | "filters.fields.source.label"
  | "filters.fields.plays.label"
  | "filters.fields.watched.label";

export interface ListFieldValueMeta {
  artist: string | null;
  duration: number;
  durationEstimated: boolean;
  loaded: boolean;
  album?: string | undefined;
  genre?: string | undefined;
  year?: number | undefined;
  bitrate?: number | undefined;
  sampleRate?: number | undefined;
  bitDepth?: number | undefined;
  codec?: string | undefined;
  videoWidth?: number | undefined;
  videoHeight?: number | undefined;
  hasSubtitle?: boolean | undefined;
}

export interface ListFieldHistory {
  playCount?: number | undefined;
  watched?: boolean | undefined;
}

export interface ListFieldValueContext {
  item: DriveItem;
  meta: ListFieldValueMeta;
  t: TFunction;
  /** Phase 8 enrichment hook: absent history stays an honest unknown dash. */
  history?: ListFieldHistory | undefined;
}

export interface ListFieldDef {
  readonly id: ListFieldId;
  readonly kind: ListFieldKind;
  readonly labelKey: ListFieldLabelKey;
  readonly widthPx: number;
  readonly widthClass: string;
  readonly align: "left" | "right";
  readonly getValue: (ctx: ListFieldValueContext) => string | undefined;
}

function nonEmpty(value: string | null | undefined): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed === "" ? undefined : trimmed;
}

function positiveFinite(value: number | undefined): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? value
    : undefined;
}

function trimmedFixed(value: number, digits: number): string {
  return value.toFixed(digits).replace(/\.0+$/, "");
}

function extensionOf(item: DriveItem): string | undefined {
  const name = item.isFolder
    ? ""
    : (item.trackInfo?.originalName ?? item.title);
  const idx = name.lastIndexOf(".");
  if (idx <= 0 || idx === name.length - 1) return undefined;
  return name.slice(idx + 1).toLowerCase();
}

function formatBitrate(bps: number): string {
  if (bps >= 1_000_000) return `${trimmedFixed(bps / 1_000_000, 1)} Mbps`;
  if (bps >= 1_000) return `${String(Math.round(bps / 1_000))} kbps`;
  return `${String(Math.round(bps))} bps`;
}

function formatSampleRate(hz: number): string {
  if (hz >= 1_000) return `${trimmedFixed(hz / 1_000, 1)} kHz`;
  return `${String(Math.round(hz))} Hz`;
}

function artistValue({
  item,
  meta,
}: ListFieldValueContext): string | undefined {
  const metaArtist = meta.loaded ? nonEmpty(meta.artist) : undefined;
  return metaArtist ?? nonEmpty(item.trackInfo?.artist);
}

function durationValue({
  item,
  meta,
}: ListFieldValueContext): string | undefined {
  const metaSeconds =
    meta.loaded && !meta.durationEstimated
      ? positiveFinite(meta.duration)
      : undefined;
  const seconds = metaSeconds ?? positiveFinite(item.trackInfo?.durationSecs);
  return seconds === undefined ? undefined : formatDuration(seconds);
}

function qualityValue({
  item,
  meta,
}: ListFieldValueContext): string | undefined {
  const ext = extensionOf(item);
  const codec = meta.loaded ? nonEmpty(meta.codec)?.toLowerCase() : undefined;
  const label =
    ext !== undefined
      ? ext.toUpperCase()
      : codec !== undefined
        ? codec.toUpperCase()
        : undefined;
  if (label === undefined) return undefined;
  const lossless =
    (ext !== undefined && LOSSLESS_EXTENSIONS.includes(ext)) ||
    (codec !== undefined && LOSSLESS_CODECS.includes(codec));
  const hires =
    lossless &&
    meta.loaded &&
    ((positiveFinite(meta.bitDepth) ?? 0) > 16 ||
      (positiveFinite(meta.sampleRate) ?? 0) > 48000);
  return hires ? `${label} Hi-Res` : label;
}

function sourceValue({ item, t }: ListFieldValueContext): string | undefined {
  return t(sourceLabelKey(item.sourceKind ?? item.trackInfo?.source));
}

function typeValue({ item }: ListFieldValueContext): string | undefined {
  if (item.isFolder) return "folder";
  return extensionOf(item);
}

function textField(
  id: OptionalListFieldId,
  labelKey: ListFieldLabelKey,
  getValue: (ctx: ListFieldValueContext) => string | undefined,
  short = false,
): ListFieldDef {
  return {
    id,
    kind: "text",
    labelKey,
    widthPx: short ? LIST_SHORT_TEXT_WIDTH_PX : LIST_TEXT_WIDTH_PX,
    widthClass: `${short ? LIST_SHORT_TEXT_WIDTH : LIST_TEXT_WIDTH} shrink-0`,
    align: "left",
    getValue,
  };
}

function numberField(
  id: "year" | "duration" | "bitrate" | "samplerate" | "bitdepth" | "plays",
  kind: "number" | "duration",
  labelKey: ListFieldLabelKey,
  getValue: (ctx: ListFieldValueContext) => string | undefined,
): ListFieldDef {
  return {
    id,
    kind,
    labelKey,
    widthPx: LIST_NUMBER_WIDTH_PX,
    widthClass: `${LIST_NUMBER_WIDTH} shrink-0 text-right whitespace-nowrap tabular-nums`,
    align: "right",
    getValue,
  };
}

export const LIST_FIELD_DEFS: readonly ListFieldDef[] = [
  textField("artist", "filters.fields.artist.label", artistValue),
  textField("album", "filters.fields.album.label", ({ meta }) =>
    meta.loaded ? nonEmpty(meta.album) : undefined,
  ),
  numberField("year", "number", "filters.fields.year.label", ({ meta }) => {
    const year = meta.loaded ? positiveFinite(meta.year) : undefined;
    return year === undefined ? undefined : String(Math.trunc(year));
  }),
  textField("genre", "filters.fields.genre.label", ({ meta }) =>
    meta.loaded ? nonEmpty(meta.genre) : undefined,
  ),
  numberField(
    "duration",
    "duration",
    "filters.fields.duration.label",
    durationValue,
  ),
  textField("quality", "filters.fields.quality.label", qualityValue, true),
  numberField(
    "bitrate",
    "number",
    "filters.fields.bitrate.label",
    ({ meta }) => {
      const bitrate = meta.loaded ? positiveFinite(meta.bitrate) : undefined;
      return bitrate === undefined ? undefined : formatBitrate(bitrate);
    },
  ),
  numberField(
    "samplerate",
    "number",
    "filters.fields.samplerate.label",
    ({ meta }) => {
      const rate = meta.loaded ? positiveFinite(meta.sampleRate) : undefined;
      return rate === undefined ? undefined : formatSampleRate(rate);
    },
  ),
  numberField(
    "bitdepth",
    "number",
    "filters.fields.bitdepth.label",
    ({ meta }) => {
      const depth = meta.loaded ? positiveFinite(meta.bitDepth) : undefined;
      return depth === undefined ? undefined : `${String(depth)}-bit`;
    },
  ),
  textField(
    "codec",
    "filters.fields.codec.label",
    ({ meta }) => (meta.loaded ? nonEmpty(meta.codec) : undefined),
    true,
  ),
  textField(
    "resolution",
    "filters.fields.resolution.label",
    ({ meta }) => {
      if (!meta.loaded) return undefined;
      const width = positiveFinite(meta.videoWidth);
      const height = positiveFinite(meta.videoHeight);
      return width === undefined || height === undefined
        ? undefined
        : `${String(width)}×${String(height)}`;
    },
    true,
  ),
  textField(
    "subtitle",
    "filters.fields.subtitle.label",
    ({ meta, t }) => {
      if (!meta.loaded || typeof meta.hasSubtitle !== "boolean") {
        return undefined;
      }
      return t(meta.hasSubtitle ? "drive.meta_yes" : "drive.meta_no");
    },
    true,
  ),
  textField("type", "filters.fields.type.label", typeValue, true),
  textField("source", "filters.fields.source.label", sourceValue, true),
  {
    id: "modified",
    kind: "date",
    labelKey: "drive.col_date_modified",
    widthPx: LIST_DATE_WIDTH_PX,
    widthClass: `${LIST_DATE_WIDTH} shrink-0`,
    align: "left",
    getValue: ({ item }) => formatModifiedDateValue(item.modifiedTime),
  },
  {
    id: "size",
    kind: "size",
    labelKey: "drive.col_size",
    widthPx: LIST_SIZE_WIDTH_PX,
    widthClass: `${LIST_SIZE_WIDTH} shrink-0 text-right whitespace-nowrap`,
    align: "right",
    getValue: ({ item }) => formatSizeValue(item.size),
  },
  numberField(
    "plays",
    "number",
    "filters.fields.plays.label",
    ({ history }) => {
      const plays = history?.playCount;
      return typeof plays === "number" && Number.isFinite(plays) && plays >= 0
        ? String(plays)
        : undefined;
    },
  ),
  textField(
    "watched",
    "filters.fields.watched.label",
    ({ history, t }) => {
      if (history?.watched === undefined) return undefined;
      return t(history.watched ? "drive.meta_yes" : "drive.meta_no");
    },
    true,
  ),
];

const FIELD_DEF_BY_ID: Readonly<Record<ListFieldId, ListFieldDef>> =
  Object.fromEntries(LIST_FIELD_DEFS.map((def) => [def.id, def])) as Record<
    ListFieldId,
    ListFieldDef
  >;

export const OPTIONAL_LIST_FIELD_IDS: readonly OptionalListFieldId[] =
  LIST_FIELD_DEFS.filter(
    (def): def is ListFieldDef & { id: OptionalListFieldId } =>
      def.id !== "modified" && def.id !== "size",
  ).map((def) => def.id);

export function getListFieldDef(id: ListFieldId): ListFieldDef {
  return FIELD_DEF_BY_ID[id];
}

export function getListFieldValue(
  id: ListFieldId,
  ctx: ListFieldValueContext,
): string | undefined {
  return FIELD_DEF_BY_ID[id].getValue(ctx);
}

export type ListFieldSlot = "fixed" | 0 | 1;

/**
 * Width classes for one column slot, shared by the header and rows. Every
 * visible configured column stays visible at all widths (no responsive
 * hiding); hidden columns are not rendered at all, so Name expands into the
 * freed space while Date/Size stay right-anchored.
 */
export function listFieldTrackClass(
  def: ListFieldDef,
  slot: ListFieldSlot,
): string {
  if (slot === 0 || slot === 1) {
    return `${LIST_OPTIONAL_RESPONSIVE[slot]} ${def.widthClass}`.trim();
  }
  return def.widthClass;
}

export function listFieldHeaderAlignClass(def: ListFieldDef): string {
  return def.align === "right"
    ? "flex w-full items-center justify-end gap-1 text-right"
    : "flex w-full min-w-0 items-center gap-1 text-left";
}
