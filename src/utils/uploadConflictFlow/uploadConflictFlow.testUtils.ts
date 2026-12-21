import type { DriveLookupEntry } from "../uploadDriveLookup";
import { type UploadFileInput } from "../uploadQueue";

export const SIZE = 2048;

export function file(
  name: string,
  overrides: Partial<UploadFileInput> = {},
): UploadFileInput {
  return {
    filePath: `C:\\music\\${name}`,
    fileName: name,
    mimeType: "audio/mpeg",
    totalSize: SIZE,
    ...overrides,
  };
}

export function entry(
  name: string,
  overrides: Partial<DriveLookupEntry> = {},
): DriveLookupEntry {
  return {
    id: `drive-${name}`,
    name,
    mimeType: "audio/mpeg",
    size: SIZE,
    modifiedTime: "2025-01-01T00:00:00Z",
    ...overrides,
  };
}

export async function flush(rounds = 8): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}
