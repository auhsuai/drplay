// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The transfer module must never write the error log to IndexedDB in a test;
// the failure paths are asserted through this spy.
vi.mock("../../errorLog", () => ({ captureError: vi.fn() }));

// Both Tauri plugins are native IPC in production: the save dialog and the file
// write are the two things a jsdom test cannot perform.
const mocks = vi.hoisted(() => ({
  saveMock: vi.fn<(options: unknown) => Promise<string | null>>(),
  writeFileMock: vi.fn<(path: string, data: Uint8Array) => Promise<void>>(),
  collectWatchDocMock:
    vi.fn<(email: string, nowIso: string) => Promise<unknown>>(),
  actualCollectWatchDoc: null as
    ((email: string, nowIso: string) => Promise<unknown>) | null,
}));

vi.mock("@tauri-apps/plugin-dialog", () => ({ save: mocks.saveMock }));
vi.mock("@tauri-apps/plugin-fs", () => ({ writeFile: mocks.writeFileMock }));
vi.mock("../syncRows", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../syncRows")>();
  mocks.actualCollectWatchDoc = actual.collectWatchDoc;
  return { ...actual, collectWatchDoc: mocks.collectWatchDocMock };
});

import { db } from "../../../db/db";
import { captureError } from "../../errorLog";
import { LANGUAGE_KEY } from "../../storageKeys";
import {
  SETTINGS_EXPORT_KIND,
  SYNC_EXPORT_KIND,
  applySyncImport,
  buildSyncExport,
  parseImportFile,
  planSyncImport,
  saveTextFile,
} from "./index";
import type { ImportedFile, SyncImportPlan } from "./index";

const NOW_ISO = "2026-12-13T10:00:00.000Z";
const EMAIL = "a@example.com";

type JsonObject = Record<string, unknown>;

function mustFile(result: ReturnType<typeof parseImportFile>): ImportedFile {
  if (!result.ok) throw new Error(`expected a parsed file: ${result.reason}`);
  return result.file;
}

function syncedTrack(id: string): JsonObject {
  return {
    id,
    title: `Song ${id}`,
    artist: "Artist",
    streamUrl: `/drive-stream/${id}`,
  };
}

function recentRow(id: string, watchUpdatedAt: number): JsonObject {
  return {
    id,
    watchUpdatedAt,
    createdAt: watchUpdatedAt,
    track: syncedTrack(id),
  };
}

function fileWith(
  partial: {
    settings?: JsonObject;
    watch?: JsonObject;
    collections?: JsonObject;
  } = {},
): ImportedFile {
  return mustFile(
    parseImportFile(
      JSON.stringify({
        app: "drplay",
        kind: SYNC_EXPORT_KIND,
        v: 1,
        exportedAt: NOW_ISO,
        documents: {
          settings: partial.settings ?? {
            v: 1,
            updatedAt: NOW_ISO,
            settings: {},
          },
          "history-watch": partial.watch ?? {
            v: 1,
            updatedAt: NOW_ISO,
            recentTracks: [],
            playCounts: [],
            folderVisits: [],
          },
          "history-collections": partial.collections ?? {
            v: 1,
            updatedAt: NOW_ISO,
            favorites: [],
            playlists: [],
            pins: [],
          },
        },
      }),
      NOW_ISO,
    ),
  );
}

async function clearDb(): Promise<void> {
  await db.recentTracks.clear();
  await db.playCounts.clear();
  await db.folderVisits.clear();
  await db.favorites.clear();
  await db.playlists.clear();
  await db.pins.clear();
}

beforeEach(async () => {
  localStorage.clear();
  await clearDb();
  vi.clearAllMocks();
  mocks.saveMock.mockResolvedValue(null);
  mocks.writeFileMock.mockResolvedValue();
  mocks.collectWatchDocMock.mockImplementation(
    mocks.actualCollectWatchDoc as (
      email: string,
      nowIso: string,
    ) => Promise<unknown>,
  );
});

afterEach(() => {
  localStorage.clear();
});

describe("syncTransfer characterization (branches moved by the split)", () => {
  it("C1. rejects a legacy settings-export whose settings member is not an object", () => {
    const result = parseImportFile(
      JSON.stringify({
        app: "drplay",
        kind: SETTINGS_EXPORT_KIND,
        v: 1,
        settings: [],
      }),
      NOW_ISO,
    );

    expect(result).toEqual({ ok: false, reason: "bad-documents" });
  });

  it("C2. logs error=unknown when the save dialog rejects with a non-Error value", async () => {
    mocks.saveMock.mockRejectedValueOnce("dialog blew up");

    const outcome = await saveTextFile({
      suggestedName: "drplay-sync.json",
      text: "{}",
      title: "Save DrPlay export",
    });

    expect(outcome).toBe("failed");
    expect(captureError).toHaveBeenCalledTimes(1);
    const logged = vi.mocked(captureError).mock.calls[0]?.[0];
    expect(logged?.level).toBe("warn");
    expect(logged?.source).toBe("sync/transfer");
    expect(logged?.message).toBe("save-dialog-failed error=unknown");
  });

  it("C3. counts a duplicated id in one file table exactly once", async () => {
    const file = fileWith({
      watch: {
        v: 1,
        updatedAt: NOW_ISO,
        recentTracks: [recentRow("r1", 2000), recentRow("r1", 2000)],
        playCounts: [],
        folderVisits: [],
      },
    });

    const plan = await planSyncImport(file, EMAIL, NOW_ISO);

    expect(plan.watch?.recentTracks).toEqual({
      added: 1,
      updated: 0,
      unchanged: 0,
      removed: 0,
      rejected: 0,
    });
  });

  it("C4. falls back to the wall clock when nowIso cannot be parsed", async () => {
    const file = fileWith();

    const plan = await planSyncImport(file, EMAIL, "not-a-timestamp");

    expect(plan.collections?.favorites).toEqual({
      added: 0,
      updated: 0,
      unchanged: 0,
      removed: 0,
      rejected: 0,
    });
    expect(plan.totals).toEqual({
      settings: 0,
      watch: 0,
      collections: 0,
      unchanged: 0,
      skipped: 0,
    });
  });

  it("C5. logs and returns an empty renderable plan when planning throws", async () => {
    const file = fileWith();
    Object.defineProperty(file, "settings", {
      get() {
        throw new Error("settings exploded");
      },
    });

    const plan = await planSyncImport(file, EMAIL, NOW_ISO);

    expect(captureError).toHaveBeenCalledTimes(1);
    const logged = vi.mocked(captureError).mock.calls[0]?.[0];
    expect(logged?.level).toBe("error");
    expect(logged?.source).toBe("sync/transfer");
    expect(logged?.message).toBe("plan-import-failed error=Error");
    expect(plan.kind).toBe(SYNC_EXPORT_KIND);
    expect(plan.file).toBe(file);
    expect(plan.settings).toEqual({ toApply: {}, unchanged: 0, rejected: 0 });
    expect(plan.watch).toEqual({
      recentTracks: {
        added: 0,
        updated: 0,
        unchanged: 0,
        removed: 0,
        rejected: 0,
      },
      playCounts: {
        added: 0,
        updated: 0,
        unchanged: 0,
        removed: 0,
        rejected: 0,
      },
      folderVisits: {
        added: 0,
        updated: 0,
        unchanged: 0,
        removed: 0,
        rejected: 0,
      },
    });
    expect(plan.collections).toEqual({
      favorites: {
        added: 0,
        updated: 0,
        unchanged: 0,
        removed: 0,
        rejected: 0,
      },
      playlists: {
        added: 0,
        updated: 0,
        unchanged: 0,
        removed: 0,
        rejected: 0,
      },
      pins: {
        added: 0,
        updated: 0,
        unchanged: 0,
        removed: 0,
        rejected: 0,
      },
    });
    expect(plan.totals).toEqual({
      settings: 0,
      watch: 0,
      collections: 0,
      unchanged: 0,
      skipped: 0,
    });
    expect(plan.isEmpty).toBe(true);
  });

  it("C5b. returns null watch/collections in the empty plan for a legacy file", async () => {
    const legacy = mustFile(
      parseImportFile(
        JSON.stringify({
          app: "drplay",
          kind: SETTINGS_EXPORT_KIND,
          v: 1,
          settings: {},
        }),
        NOW_ISO,
      ),
    );
    Object.defineProperty(legacy, "settings", {
      get() {
        throw new Error("settings exploded");
      },
    });

    const plan = await planSyncImport(legacy, EMAIL, NOW_ISO);

    expect(plan.kind).toBe(SETTINGS_EXPORT_KIND);
    expect(plan.watch).toBeNull();
    expect(plan.collections).toBeNull();
    expect(plan.totals).toEqual({
      settings: 0,
      watch: 0,
      collections: 0,
      unchanged: 0,
      skipped: 0,
    });
    expect(plan.isEmpty).toBe(true);
  });

  it("C8. skips a file setting whose merged value is not a string", async () => {
    const file = fileWith();
    const settings = file.settings.settings as Record<
      string,
      { value: unknown; updatedAt: string }
    >;
    settings[LANGUAGE_KEY] = { value: 42, updatedAt: NOW_ISO };

    const plan = await planSyncImport(file, EMAIL, NOW_ISO);

    expect(plan.settings).toEqual({ toApply: {}, unchanged: 0, rejected: 0 });
    expect(plan.totals.settings).toBe(0);
  });

  it("C6. logs and returns zero counts plus skipped when applying throws", async () => {
    const file = fileWith();
    Object.defineProperty(file, "settings", {
      get() {
        throw new Error("settings exploded");
      },
    });
    const plan = {
      kind: SYNC_EXPORT_KIND,
      file,
      settings: { toApply: {}, unchanged: 0, rejected: 0 },
      watch: null,
      collections: null,
      totals: {
        settings: 0,
        watch: 0,
        collections: 0,
        unchanged: 0,
        skipped: 7,
      },
      isEmpty: true,
    } as SyncImportPlan;

    const result = await applySyncImport(plan, EMAIL);

    expect(captureError).toHaveBeenCalledTimes(1);
    const logged = vi.mocked(captureError).mock.calls[0]?.[0];
    expect(logged?.level).toBe("error");
    expect(logged?.source).toBe("sync/transfer");
    expect(logged?.message).toBe("apply-import-failed error=Error");
    expect(result).toEqual({
      settings: 0,
      watch: 0,
      collections: 0,
      skipped: 7,
    });
  });

  it("C7. logs and returns empty documents when building the export throws", async () => {
    mocks.collectWatchDocMock.mockRejectedValueOnce(
      new Error("db unavailable"),
    );

    const doc = await buildSyncExport(NOW_ISO, EMAIL);

    expect(captureError).toHaveBeenCalledTimes(1);
    const logged = vi.mocked(captureError).mock.calls[0]?.[0];
    expect(logged?.level).toBe("error");
    expect(logged?.source).toBe("sync/transfer");
    expect(logged?.message).toBe("build-export-failed error=Error");
    expect(doc).toEqual({
      app: "drplay",
      kind: SYNC_EXPORT_KIND,
      v: 1,
      exportedAt: NOW_ISO,
      documents: {
        settings: { v: 1, updatedAt: NOW_ISO, settings: {} },
        "history-watch": {
          v: 1,
          updatedAt: NOW_ISO,
          recentTracks: [],
          playCounts: [],
          folderVisits: [],
        },
        "history-collections": {
          v: 1,
          updatedAt: NOW_ISO,
          favorites: [],
          playlists: [],
          pins: [],
        },
      },
    });
  });
});
