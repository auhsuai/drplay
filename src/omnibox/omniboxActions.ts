import type { Track } from "../types";
import { stripAudioExtension } from "../utils/pathUtils";
import type { OmniboxDriveFileTarget, OmniboxTarget } from "./resolveOmnibox";

export function canPlayOmniboxTarget(target: OmniboxTarget): boolean {
  if (target.kind !== "drive-file") return false;
  if (target.inRoot && target.rootSource !== "shared") return true;
  return target.capabilities?.canDownload === true;
}

/** Build the Track the player/queue consumes from a resolved Drive file row. */
export function buildTrackFromOmniboxTarget(
  target: OmniboxDriveFileTarget,
): Track {
  const source = target.inRoot ? (target.rootSource ?? "google") : "shared";
  return {
    id: target.id,
    title: stripAudioExtension(target.name),
    artist: "",
    streamUrl: "",
    source,
    originalName: target.name,
    ...(target.size !== undefined ? { size: target.size } : {}),
    ...(target.modifiedTime !== undefined
      ? { modifiedTime: target.modifiedTime }
      : {}),
    ...(target.resourceKey !== undefined
      ? { resourceKey: target.resourceKey }
      : {}),
    ...(target.parentId !== undefined ? { parentId: target.parentId } : {}),
    ...(target.parentName !== undefined
      ? { parentName: target.parentName }
      : {}),
  };
}
