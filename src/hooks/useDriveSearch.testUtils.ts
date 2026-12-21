import { act } from "@testing-library/react";
import type { DriveFile } from "../db/db";

export const ROOT_ID = "root";

export const FOLDER_A = "folder-A";

export function makeFile(
  id: string,
  name: string,
  opts: {
    isFolder?: boolean;
    mimeType?: string;
    parentId?: string;
    size?: number;
    modifiedTime?: string;
  } = {},
): DriveFile {
  return {
    id,
    name,
    mimeType: opts.mimeType ?? "audio/mpeg",
    parentId: opts.parentId ?? ROOT_ID,
    trashed: false,
    isFolder: opts.isFolder ?? false,
    size: opts.size,
    modifiedTime: opts.modifiedTime ?? "2024-01-01T00:00:00.000Z",
    userEmail: "default",
  };
}

export async function settle(
  view: {
    result: {
      current: {
        searchQuery: string;
        setSearchQuery: (v: string) => void;
      };
    };
  },
  query: string,
) {
  act(() => {
    view.result.current.setSearchQuery(query);
  });
  await act(async () => {
    await new Promise((r) => setTimeout(r, 350));
  });
}
