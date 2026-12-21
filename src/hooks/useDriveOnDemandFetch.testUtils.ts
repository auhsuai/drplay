import { vi } from "vitest";
import { fetchWithAuth } from "../utils/apiClient";
import { captureError } from "../utils/errorLog";
import { ROOT_FOLDER_ID } from "../utils/driveConstants";
import { FOLDER_MIME } from "../utils/driveApi";
import { DEFAULT_USER_EMAIL } from "../utils/storageKeys";

export const mockedFetch = vi.mocked(fetchWithAuth);
export const mockedCaptureError = vi.mocked(captureError);

export function emptyPage(): Response {
  return {
    ok: true,
    json: () => ({ files: [] }),
  } as unknown as Response;
}

export function cachedRow(id: string, isFolder: boolean) {
  return {
    id,
    name: id,
    mimeType: isFolder ? FOLDER_MIME : "audio/mpeg",
    parentId: ROOT_FOLDER_ID,
    trashed: false,
    isFolder,
    userEmail: DEFAULT_USER_EMAIL,
  };
}
