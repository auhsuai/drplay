// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { __setSyncWorkerUrlForTests } from "../syncClient";
import { runSyncCycle } from "./index";
import {
  readSettingsMeta,
  readSettingsSnapshot,
  writeSettingsMeta,
  writeSettingsSnapshot,
} from "../syncState";
import {
  ROOT_FOLDER_KEY,
  ROOT_FOLDERS_KEY,
  ROOT_FOLDERS_UPDATED_KEY,
  USER_EMAIL_KEY,
  accountRootFolderKey,
  accountRootFoldersKey,
  accountRootFoldersUpdatedKey,
} from "../../storageKeys";
import {
  DEFAULT_LIST_COLUMNS_CONFIG,
  LIST_COLUMNS_CONFIG_KEY,
  assignOptionalColumn,
} from "../../listColumnsConfig";
import { KEYBOARD_CARD_NAVIGATION_KEY } from "../../keyboardCardNavigationSetting";
import { THEME_STORAGE_KEY } from "../../themeKeys";
import {
  WORKER,
  EMAIL,
  FakeWorker,
  SETTINGS_ONLY,
  options,
  requireEntry,
  requireSettingsDoc,
  clearDb,
} from "./engine.testUtils";

const { captureErrorMock } = vi.hoisted(() => ({
  captureErrorMock: vi.fn(async () => {}),
}));
vi.mock("../../errorLog", () => ({ captureError: captureErrorMock }));

const OLD_STAMP = "2026-12-01T00:00:00.000Z";
const REMOTE_STAMP = "2026-12-20T00:00:00.000Z";

const ROOTS_A = JSON.stringify([
  { id: "root-a", name: "Root A" },
  { id: "root-b", name: "Root B" },
]);
const ROOTS_B = JSON.stringify([{ id: "root-b", name: "Root B" }]);
const COLUMNS = JSON.stringify(
  assignOptionalColumn(DEFAULT_LIST_COLUMNS_CONFIG, 0, "artist"),
);

let worker: FakeWorker;

beforeEach(async () => {
  localStorage.clear();
  localStorage.setItem(USER_EMAIL_KEY, EMAIL);
  await clearDb();
  vi.clearAllMocks();
  worker = new FakeWorker();
  vi.stubGlobal("fetch", worker.fetch);
  __setSyncWorkerUrlForTests(WORKER);
});

afterEach(() => {
  __setSyncWorkerUrlForTests("");
  vi.unstubAllGlobals();
});

describe("root folders + new settings sync across logout/login", () => {
  it("restores folders and settings after local logout / a fresh install", async () => {
    worker.seed("settings", {
      v: 1,
      updatedAt: REMOTE_STAMP,
      settings: {
        [ROOT_FOLDERS_KEY]: { value: ROOTS_A, updatedAt: REMOTE_STAMP },
        [LIST_COLUMNS_CONFIG_KEY]: { value: COLUMNS, updatedAt: REMOTE_STAMP },
        [KEYBOARD_CARD_NAVIGATION_KEY]: {
          value: "true",
          updatedAt: REMOTE_STAMP,
        },
        [THEME_STORAGE_KEY]: { value: "dark", updatedAt: REMOTE_STAMP },
      },
    });
    const restored = vi.fn();
    window.addEventListener("drplay-root-folders-synced", restored);

    const first = await runSyncCycle(options("both", SETTINGS_ONLY));

    expect(first.parts.settings).toBe("pulled");
    expect(localStorage.getItem(accountRootFoldersKey(EMAIL))).toBe(ROOTS_A);
    expect(localStorage.getItem(accountRootFolderKey(EMAIL))).toBe("root-a");
    expect(localStorage.getItem(accountRootFoldersUpdatedKey(EMAIL))).toBe(
      String(Date.parse(REMOTE_STAMP)),
    );
    expect(
      JSON.parse(localStorage.getItem(LIST_COLUMNS_CONFIG_KEY) ?? ""),
    ).toEqual(JSON.parse(COLUMNS));
    expect(localStorage.getItem(KEYBOARD_CARD_NAVIGATION_KEY)).toBe("true");
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe("dark");
    expect(restored).toHaveBeenCalledTimes(1);
    expect(worker.putCalls).toBe(0);

    // Logout-side / new-install simulation: this machine has no local data,
    // while the cloud document must remain untouched.
    localStorage.clear();
    localStorage.setItem(USER_EMAIL_KEY, EMAIL);
    expect(localStorage.getItem(accountRootFoldersKey(EMAIL))).toBeNull();
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBeNull();

    const second = await runSyncCycle(options("both", SETTINGS_ONLY));

    expect(second.parts.settings).toBe("pulled");
    expect(localStorage.getItem(accountRootFoldersKey(EMAIL))).toBe(ROOTS_A);
    expect(localStorage.getItem(accountRootFolderKey(EMAIL))).toBe("root-a");
    expect(localStorage.getItem(KEYBOARD_CARD_NAVIGATION_KEY)).toBe("true");
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe("dark");
    expect(restored).toHaveBeenCalledTimes(2);
    expect(worker.putCalls).toBe(0);
    window.removeEventListener("drplay-root-folders-synced", restored);
  });

  it("pushes a locally-changed root list (last-write-wins per key) without dropping cloud keys", async () => {
    localStorage.setItem(accountRootFoldersKey(EMAIL), ROOTS_A);
    localStorage.setItem(
      ROOT_FOLDERS_KEY,
      JSON.stringify([{ id: "root-a", name: "Root A" }]),
    );
    writeSettingsSnapshot({
      [ROOT_FOLDERS_KEY]: JSON.stringify([{ id: "root-a", name: "Root A" }]),
      [KEYBOARD_CARD_NAVIGATION_KEY]: "false",
    });
    writeSettingsMeta({
      [ROOT_FOLDERS_KEY]: OLD_STAMP,
      [KEYBOARD_CARD_NAVIGATION_KEY]: OLD_STAMP,
    });
    worker.seed("settings", {
      v: 1,
      updatedAt: REMOTE_STAMP,
      settings: {
        [ROOT_FOLDERS_KEY]: {
          value: JSON.stringify([{ id: "root-old", name: "Old" }]),
          updatedAt: OLD_STAMP,
        },
        [KEYBOARD_CARD_NAVIGATION_KEY]: {
          value: "true",
          updatedAt: REMOTE_STAMP,
        },
      },
    });

    const outcome = await runSyncCycle(options("both", SETTINGS_ONLY));

    expect(outcome.parts.settings).toBe("synced");
    expect(worker.putCalls).toBe(1);
    const published = requireSettingsDoc(worker);
    expect(requireEntry(published, ROOT_FOLDERS_KEY).value).toBe(ROOTS_A);
    // The cloud's newer keyboard setting survived the merge and was applied.
    expect(requireEntry(published, KEYBOARD_CARD_NAVIGATION_KEY).value).toBe(
      "true",
    );
    expect(localStorage.getItem(KEYBOARD_CARD_NAVIGATION_KEY)).toBe("true");
    expect(readSettingsSnapshot()[ROOT_FOLDERS_KEY]).toBe(ROOTS_A);
  });

  it("lets a newer remote root list replace an older local one and updates the primary", async () => {
    localStorage.setItem(accountRootFoldersKey(EMAIL), ROOTS_A);
    localStorage.setItem(ROOT_FOLDER_KEY, "root-a");
    writeSettingsSnapshot({ [ROOT_FOLDERS_KEY]: ROOTS_A });
    writeSettingsMeta({ [ROOT_FOLDERS_KEY]: OLD_STAMP });
    worker.seed("settings", {
      v: 1,
      updatedAt: REMOTE_STAMP,
      settings: {
        [ROOT_FOLDERS_KEY]: { value: ROOTS_B, updatedAt: REMOTE_STAMP },
      },
    });

    const outcome = await runSyncCycle(options("both", SETTINGS_ONLY));

    expect(outcome.parts.settings).toBe("pulled");
    expect(worker.putCalls).toBe(0);
    expect(localStorage.getItem(accountRootFoldersKey(EMAIL))).toBe(ROOTS_B);
    expect(localStorage.getItem(accountRootFolderKey(EMAIL))).toBe("root-b");
    expect(localStorage.getItem(accountRootFoldersUpdatedKey(EMAIL))).toBe(
      String(Date.parse(REMOTE_STAMP)),
    );
    expect(readSettingsMeta()[ROOT_FOLDERS_KEY]).toBe(REMOTE_STAMP);
    expect(readSettingsSnapshot()[ROOT_FOLDERS_KEY]).toBe(ROOTS_B);
    expect(localStorage.getItem(ROOT_FOLDERS_UPDATED_KEY)).toBeNull();
  });

  it("keeps machine-only keys out of the published document", async () => {
    localStorage.setItem(USER_EMAIL_KEY, EMAIL);
    localStorage.setItem(ROOT_FOLDER_KEY, "root-a");
    localStorage.setItem(ROOT_FOLDERS_UPDATED_KEY, "123");
    localStorage.setItem(accountRootFoldersKey(EMAIL), ROOTS_A);

    await runSyncCycle(options("both", SETTINGS_ONLY));

    const published = requireSettingsDoc(worker);
    expect(published.settings).not.toHaveProperty(ROOT_FOLDER_KEY);
    expect(published.settings).not.toHaveProperty(ROOT_FOLDERS_UPDATED_KEY);
    expect(published.settings).not.toHaveProperty(USER_EMAIL_KEY);
  });
});
