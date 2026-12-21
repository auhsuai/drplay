import { vi } from "vitest";
import { screen } from "@testing-library/react";
import { invoke } from "@tauri-apps/api/core";
import type { InvokeArgs } from "@tauri-apps/api/core";
import { open } from "@tauri-apps/plugin-dialog";
import { enqueueUploads } from "../../utils/uploadQueue";
import { requestUploadPanel } from "../../utils/uploadPanelRequest";
import { showErrorToast, showInfoToast } from "../../utils/simpleToast";
import { startFolderUpload } from "../../utils/uploadFolderBatch";
import en from "../../locales/en/translation.json";

/** Reads `a.b.c` out of the English catalog and fills `{{placeholders}}`.
 *
 *  Plural-aware on purpose: a key that only exists as `_one`/`_other` (every
 *  `{{count}}` sentence) would otherwise read back as the raw key, and the test
 *  would pin the key instead of the sentence the user sees. */
export function translate(
  key: string,
  options?: Record<string, unknown>,
): string {
  const lookup = (path: string): unknown => {
    let acc: unknown = en;
    for (const part of path.split(".")) {
      if (typeof acc !== "object" || acc === null) return undefined;
      acc = (acc as Record<string, unknown>)[part];
    }
    return acc;
  };
  const count = options?.count;
  let value = lookup(key);
  if (typeof value !== "string" && typeof count === "number") {
    value = lookup(`${key}${count === 1 ? "_one" : "_other"}`);
  }
  if (typeof value !== "string") return key;
  return value.replace(/\{\{(\w+)\}\}/g, (_m, name: string) => {
    const option = options?.[name];
    return typeof option === "string" || typeof option === "number"
      ? String(option)
      : "";
  });
}

export const PATH_A = "C:\\music\\a.mp3";
export const PATH_B = "C:\\music\\sub\\b.flac";
export const FOLDER_PATH = "C:\\music\\Live 2024";

/** Sizes the fs plugin reports per path; a path absent from this map has no
 *  stat answer (missing file). A `null` size means the call rejects. */
export let statSizes: Map<string, number | null>;

export function pickerButton(): HTMLButtonElement {
  return screen.getByTestId<HTMLButtonElement>("upload-button");
}

export function menuTrigger(): HTMLButtonElement {
  return screen.getByTestId<HTMLButtonElement>("upload-menu-trigger");
}

export function setupUploadButtonMocks(): void {
  statSizes = new Map([
    [PATH_A, 1024],
    [PATH_B, 2048],
  ]);
  vi.mocked(open).mockReset();
  vi.mocked(enqueueUploads).mockClear();
  vi.mocked(requestUploadPanel).mockClear();
  vi.mocked(showErrorToast).mockClear();
  vi.mocked(showInfoToast).mockClear();
  vi.mocked(startFolderUpload).mockReset();
  vi.mocked(invoke).mockReset();
  vi.mocked(invoke).mockImplementation((command: string, args?: InvokeArgs) => {
    if (command === "register_upload_path") return Promise.resolve(true);
    if (command === "plugin:fs|stat") {
      const requested = (args as { path?: unknown } | undefined)?.path;
      const path = typeof requested === "string" ? requested : "";
      const size = statSizes.get(path);
      if (size === null || size === undefined) {
        return Promise.reject(new Error("stat failed"));
      }
      return Promise.resolve({ isFile: true, size });
    }
    return Promise.resolve(null);
  });
}

export function cleanupUploadButtonMocks(): void {
  vi.mocked(open).mockReset();
}
