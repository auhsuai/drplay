import { render, screen } from "@testing-library/react";
import { vi } from "vitest";
import { FolderSelectionScreen } from "./FolderSelectionScreen";

export type DeferredCall = {
  resolve: (
    value: Array<{ id: string; name: string; parents?: string[] }>,
  ) => void;
  reject: (err: unknown) => void;
  signal: AbortSignal | undefined;
};

export const fixtureState: {
  deferredCalls: DeferredCall[];
  searchDeferredCalls: DeferredCall[];
} = {
  deferredCalls: [],
  searchDeferredCalls: [],
};

export interface FolderScreenMocks {
  driveApi: {
    listFolderChildren: {
      mockImplementation: (
        fn: (token: string, id: string, signal?: AbortSignal) => unknown,
      ) => unknown;
    };
    searchFolders: {
      mockImplementation: (
        fn: (token: string, query: string, signal?: AbortSignal) => unknown,
      ) => unknown;
    };
  };
}

export function installListFolderChildrenMock(
  mocks: FolderScreenMocks,
): void {
  mocks.driveApi.listFolderChildren.mockImplementation(
    (_token: string, _folderId: string, signal?: AbortSignal) =>
      new Promise<Array<{ id: string; name: string }>>((resolve, reject) => {
        fixtureState.deferredCalls.push({ resolve, reject, signal });
        signal?.addEventListener("abort", () => {
          reject(new DOMException("The operation was aborted", "AbortError"));
        });
      }),
  );
}

export function installSearchFoldersMock(mocks: FolderScreenMocks): void {
  mocks.driveApi.searchFolders.mockImplementation(
    (_token: string, _query: string, signal?: AbortSignal) =>
      new Promise<Array<{ id: string; name: string; parents?: string[] }>>(
        (resolve, reject) => {
          fixtureState.searchDeferredCalls.push({ resolve, reject, signal });
        },
      ),
  );
}

export const BACK_BUTTON_INDEX = 0;

export function backButton(): HTMLElement {
  const btn = screen.getAllByRole("button")[BACK_BUTTON_INDEX];
  if (btn === undefined) throw new Error("expected back button");
  return btn;
}

export function deferredCallAt(index: number): DeferredCall {
  const call = fixtureState.deferredCalls[index];
  if (call === undefined)
    throw new Error(`expected deferred folder call ${String(index)}`);
  return call;
}

export function renderScreen() {
  return render(
    <FolderSelectionScreen
      token="test-token"
      onSelectFolder={vi.fn()}
      initialFolderId="folderB"
      initialFolderHistory={[{ id: "root", name: "My Drive" }]}
    />,
  );
}

export const DIALOG_FOCUSABLE_SELECTOR =
  'button:not([disabled]), input:not([disabled]), [tabindex]:not([tabindex="-1"])';

export type NavFrame = { skeleton: boolean; staleFolderCard: boolean };
