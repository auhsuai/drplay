// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import {
  createFolderPathResolver,
  resolveFolderAncestry,
} from "./folderAncestry";
import { VIRTUAL_ROOT_ID, VIRTUAL_ROOT_NAME } from "./driveConstants";
import { sportsMatchFolderId, SPORTS_ROOT_ID } from "./sportsRoot";
import type { RootFolder } from "./rootFolders";

const ROOTS: RootFolder[] = [
  { id: "root-A", name: "Root A" },
  { id: SPORTS_ROOT_ID, name: "Thể thao", source: "sports" },
];

describe("folderAncestry sports synthetic guards", () => {
  it("resolves a sports match folder breadcrumb without any Drive lookup", async () => {
    const fetchParentId = vi.fn();
    const fetchFolderName = vi.fn();
    const result = await resolveFolderAncestry({
      folderId: sportsMatchFolderId("abc123"),
      parentId: SPORTS_ROOT_ID,
      rootFolders: ROOTS,
      lookups: { fetchParentId, fetchFolderName },
    });
    expect(result.complete).toBe(true);
    expect(result.history).toEqual([
      { id: VIRTUAL_ROOT_ID, name: VIRTUAL_ROOT_NAME },
      { id: SPORTS_ROOT_ID, name: "Thể thao" },
    ]);
    expect(fetchParentId).not.toHaveBeenCalled();
    expect(fetchFolderName).not.toHaveBeenCalled();
  });

  it("falls back to the boundary when the sports root is not configured", async () => {
    const fetchParentId = vi.fn();
    const result = await resolveFolderAncestry({
      folderId: sportsMatchFolderId("abc123"),
      rootFolders: [{ id: "root-A", name: "Root A" }],
      lookups: { fetchParentId, fetchFolderName: vi.fn() },
    });
    expect(result.complete).toBe(false);
    expect(result.history).toEqual([{ id: "root-A", name: "My Drive" }]);
    expect(fetchParentId).not.toHaveBeenCalled();
  });

  it("resolves a sports match folder path without any Drive lookup", async () => {
    const fetchParentId = vi.fn();
    const fetchFolderName = vi.fn();
    const resolver = createFolderPathResolver({
      rootFolders: ROOTS,
      lookups: { fetchParentId, fetchFolderName },
    });
    const path = await resolver.resolveFolderPath(
      sportsMatchFolderId("abc123"),
    );
    expect(path).toContain("Thể thao");
    expect(fetchParentId).not.toHaveBeenCalled();
    expect(fetchFolderName).not.toHaveBeenCalled();
  });
});
