// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import {
  createFolderPathResolver,
  resolveFolderAncestry,
} from "./folderAncestry";
import { VIRTUAL_ROOT_ID, VIRTUAL_ROOT_NAME } from "./driveConstants";
import { hhpandaShowFolderId } from "./hhpandaRoot";
import type { RootFolder } from "./rootFolders";

const ROOTS: RootFolder[] = [
  { id: "root-A", name: "Root A" },
  { id: "hhpanda", name: "HHPanda", source: "hhpanda" },
];

describe("folderAncestry hhpanda synthetic guards", () => {
  it("resolves a show folder breadcrumb without any Drive lookup", async () => {
    const fetchParentId = vi.fn();
    const fetchFolderName = vi.fn();
    const result = await resolveFolderAncestry({
      folderId: hhpandaShowFolderId("tien-nghich"),
      parentId: "hhpanda",
      rootFolders: ROOTS,
      lookups: { fetchParentId, fetchFolderName },
    });
    expect(result.complete).toBe(true);
    expect(result.history).toEqual([
      { id: VIRTUAL_ROOT_ID, name: VIRTUAL_ROOT_NAME },
      { id: "hhpanda", name: "HHPanda" },
    ]);
    expect(fetchParentId).not.toHaveBeenCalled();
    expect(fetchFolderName).not.toHaveBeenCalled();
  });

  it("resolves a show folder path without any Drive lookup", async () => {
    const fetchParentId = vi.fn();
    const fetchFolderName = vi.fn();
    const resolver = createFolderPathResolver({
      rootFolders: ROOTS,
      lookups: { fetchParentId, fetchFolderName },
    });
    const path = await resolver.resolveFolderPath(
      hhpandaShowFolderId("tien-nghich"),
    );
    expect(path).toContain("HHPanda");
    expect(path).toContain("tien-nghich");
    expect(fetchParentId).not.toHaveBeenCalled();
    expect(fetchFolderName).not.toHaveBeenCalled();
  });
});
