import type { TFunction } from "i18next";
import { FIELD_DEFS, preferredAlias } from "../../../search/filters";
import { acceptedAliases } from "../../../search/filters/fields";
import type { FilterFieldId, FilterLanguage } from "../../../search/filters";

/** A few concise, valid extra conditions per field; prefixes come from the
 * current language's preferred alias so vi gets its own aliases. */
const EXTRA_FILTER_VALUES: Record<FilterFieldId, readonly string[]> = {
  type: ["video", "image", "folder"],
  source: ["telegram", "shared"],
  root: ['"Music"', '"Archive"'],
  scope: ["folder"],
  added: [">=2026-01-01", "<2026-12-31"],
  modified: ["<=2026-12-31", ">=2026-01-01"],
  size: ["<50mb", ">1gb"],
  duration: ["<10:00", ">=1:00"],
  bitrate: ["<128", "320"],
  bitdepth: ["16"],
  samplerate: ["<48khz", ">=96khz"],
  quality: ["hires", "mp3"],
  resolution: ["720p", "1920x1080"],
  codec: ["aac", "flac"],
  watched: ["false"],
  plays: ["0", ">=10"],
  recent: ["30"],
  cover: ["false"],
  lyrics: ["false"],
  subtitle: ["false"],
  duplicate: ["false"],
  artist: ['"Artist"', '"Son Tung MTP"'],
  album: ['"Album Name"'],
  year: ["2024", ">=2020"],
  genre: ["rock", '"hip hop"'],
  path: ['"Music/Album"', '"Album/Track"'],
};

export interface FilterLookupEntry {
  readonly id: FilterFieldId;
  readonly label: string;
  readonly aliases: readonly string[];
  readonly examples: readonly string[];
}

const MAX_EXAMPLES = 3;

export function buildFilterLookup(
  language: FilterLanguage,
  t: TFunction,
): FilterLookupEntry[] {
  return FIELD_DEFS.map((def) => {
    const label = t(`filters.fields.${def.id}.label`);
    const baseExamples = t(`filters.fields.${def.id}.example`)
      .split(",")
      .map((part) => part.trim())
      .filter((part) => part !== "");
    const alias = preferredAlias(def.aliases, language);
    const generated = EXTRA_FILTER_VALUES[def.id].map(
      (value) => `${alias}:${value}`,
    );
    const examples: string[] = [];
    for (const example of [...baseExamples, ...generated]) {
      if (!examples.includes(example)) examples.push(example);
      if (examples.length >= MAX_EXAMPLES) break;
    }
    return {
      id: def.id,
      label,
      aliases: acceptedAliases(def.aliases, language),
      examples,
    };
  });
}
