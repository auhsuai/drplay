// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "../../../db/db";
import { SETTINGS_EXPORT_KIND, SYNC_EXPORT_KIND, applySyncImport, buildSyncExport, parseImportFile, planSyncImport, saveTextFile } from "./index";
import { SYNCABLE_SETTING_KEYS } from "../syncSettings";
import { EPOCH_ISO, readDirtyFlags, writeSettingsMeta } from "../syncState";
import { captureError } from "../../errorLog";
import { ACCESS_TOKEN_KEY } from "../../storageKeys";
import { THEME_STORAGE_KEY } from "../../themeKeys";
import { NOW_ISO, EMAIL, TOKEN_STORAGE_KEYS, MACHINE_STORAGE_KEYS, TRACK, seedAll, mustFile, seedRecent, clearDb } from "./syncTransfer.testUtils";

vi.mock("../../errorLog", () => ({ captureError: vi.fn() }));
const { saveMock, writeFileMock } = vi.hoisted(() => ({
  saveMock: vi.fn<(options: unknown) => Promise<string | null>>(),
  writeFileMock: vi.fn<(path: string, data: Uint8Array) => Promise<void>>(),
}));
vi.mock("@tauri-apps/plugin-dialog", () => ({ save: saveMock }));
vi.mock("@tauri-apps/plugin-fs", () => ({ writeFile: writeFileMock }));
beforeEach(async () => {
  localStorage.clear();
  await clearDb();
  vi.clearAllMocks();
  // The two Tauri stubs start from "the user closed the dialog" (no write); each
  // test that needs another outcome overrides it with a `*Once`.
  saveMock.mockResolvedValue(null);
  writeFileMock.mockResolvedValue();
});
afterEach(() => {
  localStorage.clear();
  vi.restoreAllMocks();
});

describe("saveTextFile (OS save dialog is the only write path)", () => {
  const TEXT = '{"app":"drplay"}';
  const SUGGESTED = "drplay-sync-2026-12-13.json";
  const TITLE = "Save DrPlay export";
  /** A path OUTSIDE the capability's $DOWNLOAD/** write scope on purpose. */
  const PICKED_PATH = "/tmp/secret-backup.json";

  /** The bytes the module handed to `writeFile`, decoded back to text. */
  function writtenText(): string {
    const call = writeFileMock.mock.calls[0];
    const bytes = call?.[1] as Uint8Array;
    return new TextDecoder().decode(bytes);
  }

  it("5a. writes the encoded text to the picked path and reports 'saved'", async () => {
    saveMock.mockResolvedValueOnce(PICKED_PATH);

    const outcome = await saveTextFile({
      suggestedName: SUGGESTED,
      text: TEXT,
      title: TITLE,
    });

    expect(outcome).toBe("saved");
    expect(writeFileMock).toHaveBeenCalledTimes(1);
    const [path, bytes] = writeFileMock.mock.calls[0] as [string, Uint8Array];
    expect(path).toBe(PICKED_PATH);
    // Realm-agnostic (the jsdom realm's Uint8Array fails `instanceof` here).
    expect(ArrayBuffer.isView(bytes)).toBe(true);
    // Byte-for-byte: the file must hold exactly the JSON the caller built.
    expect(writtenText()).toBe(TEXT);
    expect(captureError).not.toHaveBeenCalled();
  });

  it("5b. a closed dialog is 'cancelled': nothing written, nothing logged", async () => {
    saveMock.mockResolvedValueOnce(null);

    const outcome = await saveTextFile({
      suggestedName: SUGGESTED,
      text: TEXT,
      title: TITLE,
    });

    expect(outcome).toBe("cancelled");
    expect(writeFileMock).not.toHaveBeenCalled();
    // Cancelling is a decision, not an error: the log must stay quiet.
    expect(captureError).not.toHaveBeenCalled();
  });

  it("5c. a failing dialog is 'failed': no write, one log line", async () => {
    saveMock.mockRejectedValueOnce(new Error("no display"));

    const outcome = await saveTextFile({
      suggestedName: SUGGESTED,
      text: TEXT,
      title: TITLE,
    });

    expect(outcome).toBe("failed");
    expect(writeFileMock).not.toHaveBeenCalled();
    expect(captureError).toHaveBeenCalledTimes(1);
  });

  it("5d. a failing write is 'failed' and the log never names the path", async () => {
    saveMock.mockResolvedValueOnce(PICKED_PATH);
    writeFileMock.mockRejectedValueOnce(new Error("permission denied"));

    const outcome = await saveTextFile({
      suggestedName: SUGGESTED,
      text: TEXT,
      title: TITLE,
    });

    expect(outcome).toBe("failed");
    expect(captureError).toHaveBeenCalledTimes(1);
    const logged = vi.mocked(captureError).mock.calls[0]?.[0];
    expect(logged?.level).toBe("error");
    // The chosen path is the user's business: only the error NAME may travel.
    expect(logged?.message).not.toContain(PICKED_PATH);
    expect(logged?.message).toContain("save-write-failed");
    expect(logged?.message).toContain("Error");
  });

  it("5e. the dialog is pre-filled and filtered to JSON", async () => {
    saveMock.mockResolvedValueOnce(PICKED_PATH);

    await saveTextFile({ suggestedName: SUGGESTED, text: TEXT, title: TITLE });

    const options = saveMock.mock.calls[0]?.[0] as {
      title: string;
      defaultPath: string;
      filters: { name: string; extensions: string[] }[];
    };
    expect(options.title).toBe(TITLE);
    expect(options.defaultPath).toBe(SUGGESTED);
    expect(options.filters).toEqual([{ name: "JSON", extensions: ["json"] }]);
  });
});

describe("buildSyncExport (three documents, nothing secret)", () => {
  it("1a. exports settings + both history documents and no token or cover", async () => {
    seedAll(SYNCABLE_SETTING_KEYS, "syncable");
    seedAll(TOKEN_STORAGE_KEYS, "token");
    seedAll(MACHINE_STORAGE_KEYS, "machine");
    await seedRecent("r1", 1000);
    await db.playlists.put({
      id: "p1",
      userEmail: EMAIL,
      name: "Mix",
      createdAt: 100,
      updatedAt: 200,
      coverImage: "data:image/jpeg;base64,AAAA",
      tracks: [TRACK],
    });

    const doc = await buildSyncExport(NOW_ISO, EMAIL);

    expect(doc.app).toBe("drplay");
    expect(doc.kind).toBe(SYNC_EXPORT_KIND);
    expect(doc.v).toBe(1);
    expect(doc.exportedAt).toBe(NOW_ISO);
    // Exactly the three documents the sync client sends to the Worker.
    expect(Object.keys(doc.documents)).toEqual([
      "settings",
      "history-watch",
      "history-collections",
    ]);

    const settings = doc.documents.settings;
    expect(Object.keys(settings.settings).sort()).toEqual(
      [...SYNCABLE_SETTING_KEYS].sort(),
    );
    for (const entry of Object.values(settings.settings)) {
      expect(typeof entry.value).toBe("string");
      // Nothing has been published from this machine (no snapshot/meta) ⇒ the
      // "cloud wins" sentinel, exactly like the cloud document.
      expect(entry.updatedAt).toBe(EPOCH_ISO);
    }

    const watch = doc.documents["history-watch"];
    expect(watch.recentTracks).toHaveLength(1);
    expect(watch.recentTracks[0]?.watchUpdatedAt).toBe(1000);
    expect(doc.documents["history-collections"].playlists[0]?.name).toBe("Mix");

    const serialized = JSON.stringify(doc);
    expect(serialized).not.toContain("token:");
    expect(serialized).not.toContain("machine:");
    // 40 KB of data URL per cover (docs/sync-measurement.md §5) never travels.
    expect(serialized).not.toContain("coverImage");
    expect(serialized).not.toContain("base64");
  });

  it("1b. exports the account's pins inside the collections document", async () => {
    await db.pins.put({
      id: "pin-live",
      userEmail: EMAIL,
      createdAt: 10,
      updatedAt: 20,
    });
    await db.pins.put({
      id: "pin-tomb",
      userEmail: EMAIL,
      createdAt: 10,
      updatedAt: 30,
      deleted: true,
    });
    await db.pins.put({
      id: "pin-other",
      userEmail: "other@example.com",
      createdAt: 10,
      updatedAt: 40,
    });

    const doc = await buildSyncExport(NOW_ISO, EMAIL);

    const pins = doc.documents["history-collections"].pins;
    expect(pins).toEqual([
      { id: "pin-live", updatedAt: 20, createdAt: 10 },
      { id: "pin-tomb", updatedAt: 30, createdAt: 10, deleted: true },
    ]);
  });
});

describe("legacy settings-export still behaves exactly as before", () => {
  it("3a. parses, plans and applies a raw-string file even against a real local stamp", async () => {
    localStorage.setItem(THEME_STORAGE_KEY, "dark");
    // A REAL stamp from an earlier cloud cycle: the legacy path must still win
    // (it stamps the imported entries with `nowIso`, i.e. "just edited here").
    writeSettingsMeta({ [THEME_STORAGE_KEY]: "2026-12-01T00:00:00.000Z" });

    const legacy = {
      app: "drplay",
      kind: SETTINGS_EXPORT_KIND,
      v: 1,
      exportedAt: NOW_ISO,
      settings: {
        [THEME_STORAGE_KEY]: "light",
        [ACCESS_TOKEN_KEY]: "secret-token",
      },
    };

    const file = mustFile(parseImportFile(JSON.stringify(legacy), NOW_ISO));

    expect(file.kind).toBe(SETTINGS_EXPORT_KIND);
    expect(file.watch).toBeNull();
    expect(file.collections).toBeNull();
    expect(file.dropped.settingKeys).toBe(1);
    expect(file.settings.settings[THEME_STORAGE_KEY]).toEqual({
      value: "light",
      updatedAt: NOW_ISO,
    });

    const plan = await planSyncImport(file, EMAIL, NOW_ISO);
    expect(plan.settings.toApply).toEqual({
      [THEME_STORAGE_KEY]: { value: "light" },
    });
    expect(plan.watch).toBeNull();
    expect(plan.collections).toBeNull();
    expect(plan.totals).toEqual({
      settings: 1,
      watch: 0,
      collections: 0,
      unchanged: 0,
      skipped: 1,
    });
    expect(plan.isEmpty).toBe(false);

    const result = await applySyncImport(plan, EMAIL);
    expect(result).toEqual({
      settings: 1,
      watch: 0,
      collections: 0,
      skipped: 1,
    });
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe("light");
    expect(localStorage.getItem(ACCESS_TOKEN_KEY)).toBeNull();
    expect(readDirtyFlags().settings).toBe(true);
  });
});
