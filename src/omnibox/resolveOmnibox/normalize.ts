import {
  parseRootCapabilities,
  type RootCapabilities,
  type RootFolder,
} from "../../utils/rootFolders";
import type { DriveItemLookup } from "./types";

export function nonEmpty(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  return trimmed === "" ? undefined : trimmed;
}

function parseSize(raw: unknown): number | undefined {
  if (typeof raw !== "number" && typeof raw !== "string") return undefined;
  const value = typeof raw === "number" ? raw : Number(raw);
  return Number.isFinite(value) && value >= 0 ? value : undefined;
}

export function normalizeDriveLookup(
  item: DriveItemLookup,
): DriveItemLookup | null {
  if (
    typeof item.id !== "string" ||
    item.id.trim() === "" ||
    typeof item.name !== "string" ||
    item.name.trim() === "" ||
    typeof item.mimeType !== "string" ||
    item.mimeType.trim() === ""
  ) {
    return null;
  }
  const parents = Array.isArray(item.parents)
    ? item.parents.filter(
        (parent): parent is string =>
          typeof parent === "string" && parent.trim() !== "",
      )
    : [];
  const resourceKey = nonEmpty(item.resourceKey);
  const size = parseSize(item.size);
  const capabilities = parseRootCapabilities(item.capabilities);
  const modifiedTime = nonEmpty(item.modifiedTime);
  return {
    id: item.id,
    name: item.name,
    mimeType: item.mimeType,
    parents,
    trashed: item.trashed,
    ...(size !== undefined ? { size } : {}),
    ...(modifiedTime !== undefined ? { modifiedTime } : {}),
    ...(resourceKey !== undefined ? { resourceKey } : {}),
    ...(capabilities !== undefined ? { capabilities } : {}),
  };
}

export function rootFolderFor(
  id: string,
  name: string,
  resourceKey: string | undefined,
  capabilities: RootCapabilities | undefined,
): RootFolder {
  return {
    id,
    name,
    source: "shared",
    ...(resourceKey !== undefined ? { resourceKey } : {}),
    ...(capabilities !== undefined ? { capabilities } : {}),
  };
}
