import "fake-indexeddb/auto";
import { expect } from "vitest";
import { act, renderHook, waitFor } from "@testing-library/react";
import { db, type DriveFile } from "../db/db";
import { useDriveExplorer } from "./useDriveExplorer";

// Windows File Explorer selection semantics on the My Drive listing:
// plain click outside selection mode plays/opens (unchanged), Ctrl/Shift click
// enters selection mode, Shift ranges follow the DISPLAYED order (filteredItems,
// never the 50-row page slice), and the anchor survives until a reset.
//
// These tests drive the ONE hook entry point (`handleSelectionClick`) so the
// range math comes from src/utils/selectionRange.ts and nowhere else.
export 
const ROOT_ID = "root";

export function makeFile(id: string, name: string, parentId = ROOT_ID): DriveFile {
  return {
    id,
    name,
    mimeType: "audio/mpeg",
    parentId,
    trashed: false,
    isFolder: false,
    modifiedTime: "2024-01-01T00:00:00.000Z",
    size: 1000,
    userEmail: "default",
  };
}

export async function seed(count: number): Promise<void> {
  const rows = Array.from({ length: count }, (_, i) =>
    makeFile(`f${String(i)}`, `track-${String(i)}.mp3`),
  );
  await db.files.bulkPut(rows);
}

// Names sort in a DIFFERENT order than the ids, so any test that passes while
// iterating ids instead of the displayed order would fail.
export async function seedOutOfIdOrder(): Promise<void> {
  await db.files.bulkPut([
    makeFile("id-c", "A-track.mp3"),
    makeFile("id-a", "B-track.mp3"),
    makeFile("id-b", "C-track.mp3"),
  ]);
}

export type Explorer = ReturnType<typeof useDriveExplorer>;

export function mount(folderId = ROOT_ID, token: string | null = null) {
  return renderHook(
    ({ sortOption }: { sortOption: string }) =>
      useDriveExplorer(
        folderId,
        "My Drive",
        token,
        () => {},
        undefined,
        sortOption,
      ),
    { initialProps: { sortOption: "name_natural" } },
  );
}

export async function mountWith(
  view: ReturnType<typeof mount>,
  expected: number,
): Promise<void> {
  await waitFor(() => {
    expect(view.result.current.filteredItems.length).toBe(expected);
  });
}

export const displayedIds = (explorer: Explorer): string[] =>
  explorer.filteredItems.map((item) => item.id);

export const selectedArray = (explorer: Explorer): string[] =>
  [...explorer.selectedIds].sort((a, b) => a.localeCompare(b));

export function click(
  explorer: Explorer,
  clickedId: string,
  modifiers: { ctrlKey?: boolean; metaKey?: boolean; shiftKey?: boolean },
): boolean {
  let consumed = false;
  act(() => {
    consumed = explorer.handleSelectionClick(clickedId, modifiers);
  });
  return consumed;
}
