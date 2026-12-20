import { vi } from "vitest";
import type { TFunction } from "i18next";
import type { DriveItem } from "../../types";
import { invoke } from "@tauri-apps/api/core";
import { join } from "@tauri-apps/api/path";
import { getValidToken } from "../../utils/apiClient";
import { getEffectiveDownloadPath, getCustomDownloadPath } from "../../utils/downloadPath";
import type { FileDownloadProgressEvent } from "../../utils/fileDownload";
import en from "../../locales/en/translation.json";

const { MockChannel, startBehavior, listStub, metadataStub, metadataState } =
  vi.hoisted(() => {
    class MockChannel {
      static instances: MockChannel[] = [];
      onmessage: (event: FileDownloadProgressEvent) => void;
      constructor(onmessage: (event: FileDownloadProgressEvent) => void) {
        this.onmessage = onmessage;
        MockChannel.instances.push(this);
      }
    }
    return {
      MockChannel,
      // fileId -> "ok" | error code string thrown by start_file_download.
      startBehavior: new Map<string, string>(),
      // folderId -> Drive listing entries the real scanFolderTree walks.
      // Mocked at the listing layer (not scanFolderTree itself): the scan
      // calls its own module-internal scanFolderTree, so mocking the
      // export would not intercept it — the real scan would hit the
      // network and hang.
      listStub: {
        entries: new Map<string, Array<Record<string, unknown>>>(),
        // When true, listings wait for the abort signal instead of
        // resolving (lets the cancel test interrupt a scan in flight).
        abortable: false,
      },
      // fileId -> metadata returned by fetchMetadataBestEffort.
      metadataStub: new Map<
        string,
        { metadata: Record<string, unknown>; fileGone: boolean }
      >(),
      // When true, metadata reads wait for the abort signal instead of
      // resolving (lets the cancel test interrupt the prefetch phase).
      // The real best-effort read swallows its own abort error and
      // resolves with empty metadata, so this mirrors production.
      metadataState: { abortable: false },
    };
  });

export { MockChannel, startBehavior, listStub, metadataStub, metadataState };

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(),
  Channel: MockChannel,
}));

vi.mock("@tauri-apps/api/path", () => ({
  join: vi.fn(),
}));

vi.mock("../../utils/apiClient", () => ({
  getValidToken: vi.fn(),
  fetchWithAuth: vi.fn(),
}));

vi.mock("../../utils/downloadPath", () => ({
  getEffectiveDownloadPath: vi.fn(),
  getCustomDownloadPath: vi.fn(),
  setCustomDownloadPath: vi.fn(),
}));

vi.mock("../../utils/drivePagination", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../utils/drivePagination")>();
  return {
    ...actual,
    listFolderAllEntries: vi.fn(
      (
        _token: string,
        folderId: string,
        signal?: AbortSignal,
      ): Promise<Array<Record<string, unknown>>> => {
        if (listStub.abortable) {
          return new Promise((_resolve, reject) => {
            signal?.addEventListener("abort", () => {
              reject(new DOMException("aborted", "AbortError"));
            });
          });
        }
        return Promise.resolve(listStub.entries.get(folderId) ?? []);
      },
    ),
    fetchDriveFileById: vi.fn(() =>
      Promise.reject(new Error("no target stub")),
    ),
  };
});

vi.mock("../../utils/fileDownload", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../utils/fileDownload")>();
  return {
    ...actual,
    fetchMetadataBestEffort: vi.fn((fileId: string, signal?: AbortSignal) => {
      if (metadataState.abortable) {
        // Same shape as the real best-effort read: an aborted GET resolves
        // with empty metadata instead of rejecting.
        return new Promise<{
          metadata: import("../../utils/fileDownload").DriveFileMetadata;
          fileGone: boolean;
        }>((resolve) => {
          signal?.addEventListener(
            "abort",
            () => {
              resolve({ metadata: {}, fileGone: false });
            },
            { once: true },
          );
        });
      }
      const hit = metadataStub.get(fileId);
      if (hit) return Promise.resolve(hit);
      return Promise.resolve({
        metadata: { size: 50, mimeType: "audio/mpeg" },
        fileGone: false,
      });
    }),
  };
});

export const mockedInvoke = vi.mocked(invoke);

export const mockedGetValidToken = vi.mocked(getValidToken);

export const mockedGetEffectiveDownloadPath = vi.mocked(getEffectiveDownloadPath);

export const mockedGetCustomDownloadPath = vi.mocked(getCustomDownloadPath);

export const mockedJoin = vi.mocked(join);

export const t = ((key: string, options?: Record<string, unknown>) => {
  let acc: unknown = en;
  for (const part of key.split(".")) {
    if (typeof acc === "object" && acc !== null) {
      acc = (acc as Record<string, unknown>)[part];
    } else {
      return "";
    }
  }
  if (typeof acc !== "string") return "";
  return acc.replace(/\{\{(\w+)\}\}/g, (_m, name: string) => {
    const value = options?.[name];
    return typeof value === "string" || typeof value === "number"
      ? String(value)
      : "";
  });
}) as unknown as TFunction;

export const FOLDER_MIME = "application/vnd.google-apps.folder";

export function setupListings(): void {
  listStub.entries.set("root", [
    { id: "f1", name: "a.mp3", mimeType: "audio/mpeg", size: "100" },
    { id: "sub", name: "Sub", mimeType: FOLDER_MIME },
  ]);
  listStub.entries.set("sub", [
    { id: "f2", name: "b.mp3", mimeType: "audio/mpeg", size: "200" },
  ]);
}

export const folderItem: DriveItem = {
  id: "root",
  title: "My Folder",
  isFolder: true,
};

export const looseItem: DriveItem = {
  id: "loose",
  title: "single.mp3",
  isFolder: false,
};
