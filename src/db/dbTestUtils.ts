import "fake-indexeddb/auto";
import Dexie from "dexie";

// Migration tests for schema v10 (files per-user scoping): legacy DBs are
// built by opening throwaway Dexie instances that declare ONLY the old
// schema, seeding rows, closing, then opening the real DriveDatabase so the
// real upgrade chain (v9→v10 or v1→v10) runs against seeded data.
export 
const DB_NAME = "DrPlayDriveDB";

// Legacy v9 shape: exactly the store map version(9) declares in db.ts.
export class LegacyV9Database extends Dexie {
  constructor() {
    super(DB_NAME);
    this.version(9).stores({
      files: "id, parentId, name, isFolder",
      syncState: "key",
      errorLogs: "id, ts",
      kv: "key",
      playlists: "id, userEmail",
      recentTracksV2: "[userEmail+id], createdAt, [userEmail+createdAt]",
      playCountsV2: "[userEmail+id], [userEmail+count]",
      folderVisitsV2: "[userEmail+id], [userEmail+count]",
      favoritesV2: "[userEmail+id], createdAt",
      uploadSessions: "id, userEmail, status",
    });
  }
}

// Legacy v1 shape: the two tables as shipped in 480d43d.
export class LegacyV1Database extends Dexie {
  constructor() {
    super(DB_NAME);
    this.version(1).stores({
      files: "id, parentId, name, isFolder",
      syncState: "key",
    });
  }
}

export interface LegacyFileRow {
  id: string;
  name: string;
  mimeType: string;
  parentId: string;
  trashed: boolean;
  isFolder: boolean;
}

export const LEGACY_ROWS: LegacyFileRow[] = [
  {
    id: "song1",
    name: "Đổi thay.mp3",
    mimeType: "audio/mpeg",
    parentId: "folderA",
    trashed: false,
    isFolder: false,
  },
  {
    id: "trashed1",
    name: "old.mp3",
    mimeType: "audio/mpeg",
    parentId: "folderA",
    trashed: true,
    isFolder: false,
  },
  {
    id: "pending-abc",
    name: "uploading.mp3",
    mimeType: "audio/mpeg",
    parentId: "root",
    trashed: false,
    isFolder: false,
  },
  {
    id: "folderB",
    name: "Albums",
    mimeType: "application/vnd.google-apps.folder",
    parentId: "root",
    trashed: false,
    isFolder: true,
  },
];

export async function seedLegacyFiles(rows: LegacyFileRow[]): Promise<void> {
  const legacy = new LegacyV9Database();
  await legacy.open();
  await legacy.table("files").bulkPut(rows);
  await legacy.table("syncState").put({ key: "cursor", value: "tok-1" });
  legacy.close();
}
