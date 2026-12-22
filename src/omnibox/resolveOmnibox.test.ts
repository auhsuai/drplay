import { describe, expect, it, vi } from "vitest";
import type { TelegramTrackRow } from "../db/types";
import type { RootFolder } from "../utils/rootFolders";
import type { DriveItemLookup, OmniboxResolverDeps } from "./resolveOmnibox";
import { resolveOmnibox } from "./resolveOmnibox";

const VALID_ID = "1AbCdEfGhIjKlMnOpQrStUvWxYz012345";
const ROOT_ID = "root-folder-id";

function resolving<T>(value: T) {
  return vi.fn(() => Promise.resolve(value));
}

function rejecting(message: string) {
  return vi.fn(() => Promise.reject(new Error(message)));
}

function makeDriveItem(
  overrides: Partial<DriveItemLookup> = {},
): DriveItemLookup {
  return {
    id: VALID_ID,
    name: "Track Folder",
    mimeType: "application/vnd.google-apps.folder",
    parents: [ROOT_ID],
    trashed: false,
    ...overrides,
  };
}

function makeDeps(
  overrides: Partial<OmniboxResolverDeps> = {},
): OmniboxResolverDeps {
  const rootFolders: RootFolder[] = [
    { id: ROOT_ID, name: "Music", source: "google" },
  ];
  return {
    token: "token-1",
    rootFolders,
    accountId: "me@example.com",
    googleConnected: true,
    telegramConnected: true,
    fetchDriveItem: resolving(
      makeDriveItem({
        id: VALID_ID,
        name: "Song.mp3",
        mimeType: "audio/mpeg",
        parents: [ROOT_ID],
        size: 1234,
        modifiedTime: "2026-01-01T00:00:00.000Z",
        capabilities: { canDownload: true, canEdit: false },
      }),
    ),
    readDriveParentId: resolving(ROOT_ID),
    getTelegramTrack: resolving(undefined),
    getTelegramTopic: resolving(undefined),
    ...overrides,
  };
}

function makeTelegramRow(
  overrides: Partial<TelegramTrackRow> = {},
): TelegramTrackRow {
  return {
    accountId: "telegram:42",
    peerId: "-1001234",
    messageId: 42,
    title: "TG Song",
    performer: "TG Artist",
    durationSecs: 180,
    fileName: "tg-song.mp3",
    fileSize: 2048,
    indexedAt: 1,
    ...overrides,
  };
}

describe("resolveOmnibox", () => {
  it("returns none for normal search text without touching deps", async () => {
    const deps = makeDeps();
    await expect(resolveOmnibox("hello song", deps)).resolves.toEqual({
      kind: "none",
    });
    expect(deps.fetchDriveItem).not.toHaveBeenCalled();
    expect(deps.getTelegramTrack).not.toHaveBeenCalled();
  });

  it("resolves a drive folder link inside a configured root", async () => {
    const deps = makeDeps({
      fetchDriveItem: resolving(
        makeDriveItem({
          id: "shared-folder-id-1234567890abcd",
          name: "Albums",
          parents: [ROOT_ID],
          capabilities: { canAddChildren: true },
        }),
      ),
    });
    const result = await resolveOmnibox(
      `https://drive.google.com/drive/folders/shared-folder-id-1234567890abcd`,
      deps,
    );
    expect(result).toEqual({
      kind: "resolved",
      target: {
        kind: "drive-folder",
        id: "shared-folder-id-1234567890abcd",
        name: "Albums",
        parentId: ROOT_ID,
        capabilities: { canAddChildren: true },
        inRoot: true,
        shared: false,
        rootId: ROOT_ID,
        rootSource: "google",
      },
    });
  });

  it("resolves a drive file link with resourceKey and metadata", async () => {
    const deps = makeDeps();
    const result = await resolveOmnibox(
      `https://drive.google.com/file/d/${VALID_ID}/view?resourcekey=rk_1`,
      deps,
    );
    expect(deps.fetchDriveItem).toHaveBeenCalledWith(
      VALID_ID,
      expect.objectContaining({ resourceKey: "rk_1" }),
    );
    expect(result).toEqual({
      kind: "resolved",
      target: {
        kind: "drive-file",
        id: VALID_ID,
        name: "Song.mp3",
        mimeType: "audio/mpeg",
        parentId: ROOT_ID,
        size: 1234,
        modifiedTime: "2026-01-01T00:00:00.000Z",
        resourceKey: "rk_1",
        capabilities: { canDownload: true, canEdit: false },
        inRoot: true,
        shared: false,
        rootId: ROOT_ID,
        rootSource: "google",
      },
    });
  });

  it("marks a link outside roots as shared and offers its own folder as add-root target", async () => {
    const sharedCapabilities = { canDownload: true, canAddChildren: false };
    const sharedFolderId = "outside-folder-id-1234567890abcd";
    const deps = makeDeps({
      readDriveParentId: resolving("someone-else-parent"),
      fetchDriveItem: resolving(
        makeDriveItem({
          id: sharedFolderId,
          name: "Shared Folder",
          parents: ["someone-else-parent"],
          resourceKey: "rk-shared",
          capabilities: sharedCapabilities,
        }),
      ),
    });
    const result = await resolveOmnibox(
      `https://drive.google.com/drive/folders/${sharedFolderId}?resourcekey=rk-shared`,
      deps,
    );
    expect(result).toEqual({
      kind: "resolved",
      target: {
        kind: "drive-folder",
        id: sharedFolderId,
        name: "Shared Folder",
        parentId: "someone-else-parent",
        resourceKey: "rk-shared",
        capabilities: sharedCapabilities,
        inRoot: false,
        shared: true,
        addRoot: {
          id: sharedFolderId,
          name: "Shared Folder",
          source: "shared",
          resourceKey: "rk-shared",
          capabilities: sharedCapabilities,
        },
      },
    });
  });

  it("resolves a shared file outside roots and offers its parent folder as add-root target", async () => {
    const parentId = "outside-parent-folder-1234567890";
    const deps = makeDeps({
      readDriveParentId: resolving(parentId),
      fetchDriveItem: vi.fn((id: string) =>
        Promise.resolve(
          id === parentId
            ? makeDriveItem({
                id: parentId,
                name: "Shared Albums",
                mimeType: "application/vnd.google-apps.folder",
                parents: ["other"],
                capabilities: { canAddChildren: true },
              })
            : makeDriveItem({
                id: VALID_ID,
                name: "Shared Song.mp3",
                mimeType: "audio/mpeg",
                parents: [parentId],
                size: 99,
                resourceKey: "rk-file",
                capabilities: { canDownload: true },
              }),
        ),
      ),
    });
    const result = await resolveOmnibox(
      `https://drive.google.com/file/d/${VALID_ID}/view`,
      deps,
    );
    expect(result).toMatchObject({
      kind: "resolved",
      target: {
        kind: "drive-file",
        id: VALID_ID,
        name: "Shared Song.mp3",
        parentId,
        parentName: "Shared Albums",
        inRoot: false,
        shared: true,
        addRoot: {
          id: parentId,
          name: "Shared Albums",
          source: "shared",
          capabilities: { canAddChildren: true },
        },
      },
    });
  });

  it("maps drive errors to explicit error codes", async () => {
    const cases: Array<[string, string]> = [
      ["Failed to fetch file x (404)", "notFound"],
      ["Failed to fetch file x (403)", "permission"],
      ["Failed to fetch file x (401)", "unauthenticated"],
      ["Failed to fetch file x (503)", "network"],
      ["network down", "network"],
    ];
    for (const [message, code] of cases) {
      const deps = makeDeps({
        fetchDriveItem: rejecting(message),
      });
      await expect(resolveOmnibox(`id:${VALID_ID}`, deps)).resolves.toEqual({
        kind: "error",
        code,
      });
    }
  });

  it("reports trashed items as trashed and missing token as unauthenticated", async () => {
    await expect(
      resolveOmnibox(
        `id:${VALID_ID}`,
        makeDeps({
          fetchDriveItem: resolving(makeDriveItem({ trashed: true })),
        }),
      ),
    ).resolves.toEqual({ kind: "error", code: "trashed" });

    const deps = makeDeps({ token: null });
    await expect(resolveOmnibox(`id:${VALID_ID}`, deps)).resolves.toEqual({
      kind: "error",
      code: "unauthenticated",
    });
    expect(deps.fetchDriveItem).not.toHaveBeenCalled();
  });

  it("forced id validates shape before any lookup and surfaces error rows", async () => {
    const deps = makeDeps();
    await expect(resolveOmnibox("id:bad", deps)).resolves.toEqual({
      kind: "error",
      code: "invalidId",
    });
    expect(deps.fetchDriveItem).not.toHaveBeenCalled();

    await expect(
      resolveOmnibox(
        `id:${VALID_ID}`,
        makeDeps({
          fetchDriveItem: rejecting("Failed to fetch file x (404)"),
        }),
      ),
    ).resolves.toEqual({ kind: "error", code: "notFound" });
  });

  it("bare ID lookup success resolves and failure falls back to no row", async () => {
    await expect(resolveOmnibox(VALID_ID, makeDeps())).resolves.toMatchObject({
      kind: "resolved",
      target: { kind: "drive-file", id: VALID_ID },
    });
    await expect(
      resolveOmnibox(
        VALID_ID,
        makeDeps({
          fetchDriveItem: rejecting("Failed to fetch file x (404)"),
        }),
      ),
    ).resolves.toEqual({ kind: "none" });
  });

  it("returns unsupportedLink for unknown URLs without network", async () => {
    const deps = makeDeps();
    await expect(
      resolveOmnibox("https://example.com/foo", deps),
    ).resolves.toEqual({ kind: "error", code: "unsupportedLink" });
    expect(deps.fetchDriveItem).not.toHaveBeenCalled();
  });

  it("resolves a Telegram public link via configured root and DB track", async () => {
    const row = makeTelegramRow();
    const deps = makeDeps({
      accountId: "telegram:42",
      rootFolders: [
        {
          id: "telegram--1001234",
          name: "TG Channel",
          source: "telegram",
          telegramPeerId: "-1001234",
          telegramUsername: "music_ch",
        },
      ],
      getTelegramTrack: resolving(row),
    });
    const result = await resolveOmnibox("https://t.me/music_ch/42", deps);
    expect(deps.getTelegramTrack).toHaveBeenCalledWith(
      "telegram:42",
      "-1001234",
      42,
    );
    expect(result).toMatchObject({
      kind: "resolved",
      target: {
        kind: "telegram-track",
        id: "-1001234:42",
        peerId: "-1001234",
        messageId: 42,
        rootId: "telegram--1001234",
        parentId: "telegram--1001234",
        parentName: "TG Channel",
        title: "TG Song",
        originalName: "tg-song.mp3",
      },
    });
  });

  it("maps private Telegram channel links to the -100 peer root", async () => {
    const row = makeTelegramRow({ peerId: "-100123456789", topicId: 7 });
    const deps = makeDeps({
      accountId: "telegram:42",
      rootFolders: [
        {
          id: "telegram--100123456789",
          name: "Private Channel",
          source: "telegram",
          telegramPeerId: "-100123456789",
        },
      ],
      getTelegramTrack: resolving(row),
      getTelegramTopic: resolving({ title: "Topic Seven" }),
    });
    const result = await resolveOmnibox("https://t.me/c/123456789/7/42", deps);
    expect(deps.getTelegramTrack).toHaveBeenCalledWith(
      "telegram:42",
      "-100123456789",
      42,
    );
    expect(result).toMatchObject({
      kind: "resolved",
      target: {
        kind: "telegram-track",
        id: "-100123456789:42",
        peerId: "-100123456789",
        topicId: 7,
        parentId: "telegram-topic:-100123456789:7",
        parentName: "Topic Seven",
      },
    });
  });

  it("returns clear Telegram error rows for unauthenticated/not-configured/missing", async () => {
    await expect(
      resolveOmnibox(
        "https://t.me/music_ch/42",
        makeDeps({ telegramConnected: false }),
      ),
    ).resolves.toEqual({ kind: "error", code: "telegramUnauthenticated" });

    await expect(
      resolveOmnibox("https://t.me/music_ch/42", makeDeps()),
    ).resolves.toEqual({ kind: "error", code: "telegramNotConfigured" });

    await expect(
      resolveOmnibox(
        "https://t.me/music_ch/42",
        makeDeps({
          rootFolders: [
            {
              id: "telegram--1001234",
              name: "TG Channel",
              source: "telegram",
              telegramPeerId: "-1001234",
              telegramUsername: "music_ch",
            },
          ],
          getTelegramTrack: resolving(undefined),
        }),
      ),
    ).resolves.toEqual({ kind: "error", code: "telegramNotFound" });
  });
});
