import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { expect, vi } from "vitest";
import type { DriveFile } from "../../db/db";
import { FolderSelectionScreen } from "./FolderSelectionScreen";
import en from "../../locales/en/translation.json";
import type { DriveRemoteSearchState } from "../../hooks/useDriveRemoteSearch";

export const ACCOUNT = "move-ui@drplay.test";
export const ROOT_A = "root-a";
export const FOLDER_MIME = "application/vnd.google-apps.folder";

export const IDLE_REMOTE: DriveRemoteSearchState = {
  hits: [],
  status: "idle",
  hiddenCount: 0,
  incomplete: false,
};

export const MODE_LABELS = {
  global: en.search.mode_global,
  recursive: en.search.mode_recursive,
  folder: en.search.mode_folder,
} as const;

export function makeFile(
  id: string,
  name: string,
  opts: { isFolder?: boolean; parentId?: string } = {},
): DriveFile {
  const isFolder = opts.isFolder ?? false;
  return {
    id,
    name,
    mimeType: isFolder ? FOLDER_MIME : "audio/mpeg",
    parentId: opts.parentId ?? ROOT_A,
    trashed: false,
    isFolder,
    modifiedTime: "2024-01-01T00:00:00.000Z",
    userEmail: ACCOUNT,
  };
}

export function networkSearchResponse(
  mocks: { remote: { mockReturnValue: (value: unknown) => unknown } },
  files: unknown[],
): void {
  mocks.remote.mockReturnValue({
    hits: files.map((file) => {
      const row = file as {
        id: string;
        name: string;
        isFolder: boolean;
        parentId?: string;
      };
      return {
        id: row.id,
        score: 0,
        name: row.name,
        isFolder: row.isFolder,
        title: row.name,
        artist: null,
        parentId: row.parentId ?? ROOT_A,
        mimeType: row.isFolder ? FOLDER_MIME : "audio/mpeg",
      };
    }),
    status: "success",
    hiddenCount: 0,
    incomplete: false,
  });
}

export async function waitMs(ms: number): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });
}

export function renderMove(over: Record<string, unknown> = {}) {
  return render(
    <FolderSelectionScreen
      token="test-token"
      onSelectFolder={vi.fn()}
      initialFolderId={ROOT_A}
      initialFolderName="Root A"
      initialFolderHistory={[{ id: "root", name: "My Drive" }]}
      searchModesEnabled
      {...over}
    />,
  );
}

export function searchInput(): HTMLInputElement {
  return screen.getByPlaceholderText<HTMLInputElement>(en.search_placeholder);
}

export function modeTrigger(label: string): HTMLElement {
  return screen.getByRole("button", { name: label });
}

export function getOpenMenu(): HTMLElement {
  const trigger = document.querySelector('[aria-expanded="true"]');
  expect(trigger).not.toBeNull();
  const menu = trigger?.nextElementSibling;
  expect(menu).toBeTruthy();
  return menu as HTMLElement;
}

export function chooseMode(
  current: keyof typeof MODE_LABELS,
  next: keyof typeof MODE_LABELS,
): void {
  fireEvent.click(modeTrigger(MODE_LABELS[current]));
  fireEvent.click(
    within(getOpenMenu()).getByRole("button", { name: MODE_LABELS[next] }),
  );
}

export function internalMenuOpen(): boolean {
  const trigger = document.querySelector('[aria-expanded="true"]');
  return trigger !== null;
}
