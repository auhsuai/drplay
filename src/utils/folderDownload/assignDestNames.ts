import { sanitizeFilename } from "../sanitizeFilename";
import type { FolderDownloadFile, FolderDownloadFileInput } from "./types";

/**
 * Decide final on-disk names: sanitize every path segment (Windows rules)
 * and de-duplicate within each directory with a ` (1)`, ` (2)` suffix
 * before the extension. `folderNamesByDir` holds RAW folder names per
 * directory (keyed by JSON of the raw relative dir); a file colliding with
 * a sibling folder name is suffixed the same way.
 */
export function assignDestNames(
  inputs: FolderDownloadFileInput[],
  folderNamesByDir: Map<string, Set<string>> = new Map(),
): FolderDownloadFile[] {
  const usedByDir = new Map<string, Set<string>>();
  // Seed each directory's used set with its sanitized subfolder names so
  // no file can take a folder's name.
  for (const [key, names] of folderNamesByDir) {
    usedByDir.set(key, new Set([...names].map((n) => sanitizeFilename(n))));
  }

  return inputs.map((input) => {
    const sanitizedDir = input.relativeDir.map((segment) =>
      sanitizeFilename(segment),
    );
    const dirKey = JSON.stringify(input.relativeDir);
    let used = usedByDir.get(dirKey);
    if (!used) {
      used = new Set<string>();
      usedByDir.set(dirKey, used);
    }
    const base = sanitizeFilename(input.name);
    let destName = base;
    if (used.has(destName)) {
      const dot = base.lastIndexOf(".");
      const stem = dot > 0 ? base.slice(0, dot) : base;
      const ext = dot > 0 ? base.slice(dot) : "";
      let n = 1;
      do {
        destName = `${stem} (${String(n)})${ext}`;
        n++;
      } while (used.has(destName));
    }
    used.add(destName);
    return {
      ...input,
      destName,
      destRelativePath: [...sanitizedDir, destName],
    };
  });
}
