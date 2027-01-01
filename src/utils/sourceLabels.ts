import type { RootSource } from "./rootFolders";

export type SourceLabelKey =
  | "drive.source_google_drive"
  | "drive.source_telegram"
  | "drive.source_shared"
  | "drive.source_hhpanda"
  | "drive.source_sieutamphim"
  | "drive.source_source3"
  | "drive.source_sports";

// One label mapping for every source surface (history metadata, source
// column). Root filter/setup pickers keep the shorter drive.source_google /
// drive.source_shared labels.
const SOURCE_LABEL_KEYS: Readonly<Record<RootSource, SourceLabelKey>> = {
  google: "drive.source_google_drive",
  telegram: "drive.source_telegram",
  shared: "drive.source_shared",
  hhpanda: "drive.source_hhpanda",
  sieutamphim: "drive.source_sieutamphim",
  source3: "drive.source_source3",
  sports: "drive.source_sports",
};

export function sourceLabelKey(source: RootSource | undefined): SourceLabelKey {
  return SOURCE_LABEL_KEYS[source ?? "google"];
}
