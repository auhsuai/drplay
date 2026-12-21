// @vitest-environment jsdom
import { render, screen } from "@testing-library/react";
import { vi } from "vitest";
import { SharedFolderDialog } from "./SharedFolderDialog";
import { resolveFolderInput } from "../../audioEditor/folderResolver";
import { listSharedWithMeFolders } from "../../utils/sharedWithMe";
import type { ResolvedFolder } from "../../audioEditor/folderResolver";
import en from "../../locales/en/translation.json";

export const onConfirm = vi.fn();
export const onCancel = vi.fn();
export const fetchSpy = vi.fn();

export function resetSharedFolderDialogMocks() {
  vi.mocked(resolveFolderInput).mockReset();
  vi.mocked(listSharedWithMeFolders).mockReset();
  onConfirm.mockReset();
  onCancel.mockReset();
  fetchSpy.mockReset();
  vi.stubGlobal("fetch", fetchSpy);
}

export function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

export function renderDialog(token = "test-token") {
  return render(
    <SharedFolderDialog
      token={token}
      onConfirm={onConfirm}
      onCancel={onCancel}
    />,
  );
}

export function linkInput(): HTMLElement {
  return screen.getByRole("textbox", {
    name: en.shared_folder.link_placeholder,
  });
}

export const VALID_FOLDER: ResolvedFolder = {
  kind: "id",
  id: "folder-123",
  name: "Exact Shared Name",
  path: ["Exact Shared Name"],
  resourceKey: "rk-1",
  capabilities: { canDownload: true },
};
