import { describe, expect, it } from "vitest";
import {
  canActOnSharedItem,
  canApplySelectionAction,
  findSharedRoot,
  resolveFolderPermissions,
  resolveSharedCapabilities,
} from "./rootPermissions";
import type { RootFolder } from "./rootFolders";
import type { DriveItem } from "../types";
import { VIRTUAL_ROOT_ID } from "./driveConstants";

const sharedRoot: RootFolder = {
  id: "shared-root",
  name: "Shared",
  source: "shared",
  capabilities: {
    canDownload: true,
    canEdit: false,
    canAddChildren: false,
    canDelete: false,
  },
};

const googleRoot: RootFolder = {
  id: "google-root",
  name: "Drive",
  capabilities: {
    canDownload: true,
    canEdit: false,
    canAddChildren: false,
    canDelete: false,
  },
};

describe("resolveSharedCapabilities", () => {
  it("treats missing/undefined/false flags as denied (read-only)", () => {
    expect(resolveSharedCapabilities(undefined)).toEqual({
      canDownload: false,
      canEdit: false,
      canAddChildren: false,
      canDelete: false,
    });
    expect(resolveSharedCapabilities({ canEdit: false })).toEqual({
      canDownload: false,
      canEdit: false,
      canAddChildren: false,
      canDelete: false,
    });
  });

  it("allows only flags explicitly true", () => {
    expect(
      resolveSharedCapabilities({
        canDownload: true,
        canEdit: false,
        canAddChildren: true,
        canDelete: false,
      }),
    ).toEqual({
      canDownload: true,
      canEdit: false,
      canAddChildren: true,
      canDelete: false,
    });
  });
});

describe("findSharedRoot", () => {
  it("returns null for the virtual root", () => {
    expect(findSharedRoot(VIRTUAL_ROOT_ID, [], [sharedRoot])).toBeNull();
  });

  it("returns null for a google root (and for legacy root with no source)", () => {
    expect(findSharedRoot("google-root", [], [googleRoot])).toBeNull();
    expect(
      findSharedRoot("legacy", [], [{ id: "legacy", name: "Legacy" }]),
    ).toBeNull();
  });

  it("returns the shared root when the current folder is the root", () => {
    expect(findSharedRoot("shared-root", [], [googleRoot, sharedRoot])).toBe(
      sharedRoot,
    );
  });

  it("finds the shared root ancestor through folderHistory for nested folders", () => {
    expect(
      findSharedRoot(
        "nested-folder",
        [
          { id: VIRTUAL_ROOT_ID, name: "Root Folders" },
          { id: "shared-root", name: "Shared" },
        ],
        [googleRoot, sharedRoot],
      ),
    ).toBe(sharedRoot);
  });

  it("returns null for a nested folder under a google root", () => {
    expect(
      findSharedRoot(
        "nested-folder",
        [
          { id: VIRTUAL_ROOT_ID, name: "Root Folders" },
          { id: "google-root", name: "Drive" },
        ],
        [googleRoot, sharedRoot],
      ),
    ).toBeNull();
  });
});

describe("resolveFolderPermissions", () => {
  it("non-shared roots stay unrestricted even when capability fields are false/missing", () => {
    expect(
      resolveFolderPermissions({
        currentFolderId: "google-root",
        folderHistory: [],
        rootFolders: [googleRoot],
      }),
    ).toEqual({
      isSharedContext: false,
      canDownload: true,
      canEdit: true,
      canAddChildren: true,
      canDelete: true,
    });
  });

  it("shared root uses its RootFolder capabilities, explicit true only", () => {
    expect(
      resolveFolderPermissions({
        currentFolderId: "shared-root",
        folderHistory: [],
        rootFolders: [sharedRoot],
      }),
    ).toEqual({
      isSharedContext: true,
      canDownload: true,
      canEdit: false,
      canAddChildren: false,
      canDelete: false,
    });
  });

  it("shared root with missing capabilities defaults read-only", () => {
    expect(
      resolveFolderPermissions({
        currentFolderId: "shared-root",
        folderHistory: [],
        rootFolders: [{ id: "shared-root", name: "Shared", source: "shared" }],
      }),
    ).toEqual({
      isSharedContext: true,
      canDownload: false,
      canEdit: false,
      canAddChildren: false,
      canDelete: false,
    });
  });

  it("nested folder inside a shared root uses the nested folder capabilities when available", () => {
    expect(
      resolveFolderPermissions({
        currentFolderId: "nested",
        folderHistory: [{ id: "shared-root", name: "Shared" }],
        rootFolders: [sharedRoot],
        currentFolderCapabilities: {
          canDownload: true,
          canEdit: true,
          canAddChildren: false,
          canDelete: true,
        },
      }),
    ).toEqual({
      isSharedContext: true,
      canDownload: true,
      canEdit: true,
      canAddChildren: false,
      canDelete: true,
    });
  });

  it("nested folder inside a shared root without capabilities defaults read-only", () => {
    expect(
      resolveFolderPermissions({
        currentFolderId: "nested",
        folderHistory: [{ id: "shared-root", name: "Shared" }],
        rootFolders: [sharedRoot],
      }),
    ).toEqual({
      isSharedContext: true,
      canDownload: false,
      canEdit: false,
      canAddChildren: false,
      canDelete: false,
    });
  });
});

function makeItem(
  id: string,
  capabilities?: DriveItem["capabilities"],
): DriveItem {
  return {
    id,
    title: id,
    isFolder: false,
    ...(capabilities !== undefined ? { capabilities } : {}),
  };
}

describe("canApplySelectionAction", () => {
  const permissions = resolveFolderPermissions({
    currentFolderId: "shared-root",
    folderHistory: [],
    rootFolders: [sharedRoot],
  });

  it("is always allowed in non-shared context", () => {
    expect(
      canApplySelectionAction(
        resolveFolderPermissions({
          currentFolderId: "google-root",
          folderHistory: [],
          rootFolders: [googleRoot],
        }),
        "canDelete",
        new Set(["a"]),
        [makeItem("a", { canDelete: false })],
      ),
    ).toBe(true);
  });

  it("is denied when the folder capability is not explicitly true", () => {
    expect(
      canApplySelectionAction(permissions, "canEdit", new Set(["a"]), []),
    ).toBe(false);
  });

  it("folder capability true + item capabilities undefined falls back to folder", () => {
    const sharedAllTrue = resolveFolderPermissions({
      currentFolderId: "shared-root",
      folderHistory: [],
      rootFolders: [
        {
          ...sharedRoot,
          capabilities: {
            canDownload: true,
            canEdit: true,
            canAddChildren: true,
            canDelete: true,
          },
        },
      ],
    });
    expect(
      canApplySelectionAction(sharedAllTrue, "canEdit", new Set(["a"]), [
        makeItem("a"),
      ]),
    ).toBe(true);
  });

  it("folder capability true + item capabilities deny hides the action", () => {
    const sharedAllTrue = resolveFolderPermissions({
      currentFolderId: "shared-root",
      folderHistory: [],
      rootFolders: [
        {
          ...sharedRoot,
          capabilities: {
            canDownload: true,
            canEdit: true,
            canAddChildren: true,
            canDelete: true,
          },
        },
      ],
    });
    expect(
      canApplySelectionAction(sharedAllTrue, "canEdit", new Set(["a", "b"]), [
        makeItem("a", { canEdit: true }),
        makeItem("b", { canEdit: false }),
      ]),
    ).toBe(false);
  });
});

describe("canActOnSharedItem", () => {
  it("always allows outside shared context, even without capabilities", () => {
    expect(canActOnSharedItem(makeItem("a"), "canEdit", false)).toBe(true);
    expect(canActOnSharedItem(undefined, "canDownload", false)).toBe(true);
  });

  it("requires explicit true in shared context", () => {
    expect(
      canActOnSharedItem(makeItem("a", { canEdit: true }), "canEdit", true),
    ).toBe(true);
    expect(
      canActOnSharedItem(makeItem("a", { canEdit: false }), "canEdit", true),
    ).toBe(false);
    expect(canActOnSharedItem(makeItem("a"), "canEdit", true)).toBe(false);
    expect(canActOnSharedItem(undefined, "canEdit", true)).toBe(false);
  });
});
