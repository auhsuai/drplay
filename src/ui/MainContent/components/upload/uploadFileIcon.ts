// Which icon an upload row shows (P8).
//
// One hardcoded <File /> for every row made a music queue and a video queue look
// identical. The choice is by MIME type (the queue already knows it from the
// picker) rather than by extension, so it also covers files the OS typed for us
// without a suffix.
//
// It returns a KIND, not a component: mapping to `<Music />` / `<Film />` /
// `<File />` is static JSX in the row. Handing a component reference back from a
// function called during render is what `react-hooks/static-components` forbids
// (it cannot tell a lookup from a component created inline).

export type FileIcon = "music" | "film" | "file";

export function iconForMime(mimeType: string): FileIcon {
  // MIME types are case-insensitive and may carry parameters
  // (`audio/mpeg; charset=binary`); compare on the bare type.
  const bare = mimeType.split(";")[0]?.trim().toLowerCase() ?? "";
  if (bare.startsWith("audio/")) return "music";
  if (bare.startsWith("video/")) return "film";
  return "file";
}
