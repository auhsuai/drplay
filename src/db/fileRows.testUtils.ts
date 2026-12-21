import type { UpsertableFileRow } from "./fileRows";

export function makeRow(
  overrides: Partial<UpsertableFileRow> & Pick<UpsertableFileRow, "id">,
): UpsertableFileRow {
  return {
    name: "song.mp3",
    mimeType: "audio/mpeg",
    trashed: false,
    isFolder: false,
    userEmail: "user@example.com",
    ...overrides,
  };
}
