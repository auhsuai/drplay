// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The transfer module must never write the error log to IndexedDB in a test;
// the "download unsupported" path is asserted through this spy.
vi.mock("../errorLog", () => ({ captureError: vi.fn() }));

import {
  EXPORT_APP,
  EXPORT_KIND,
  EXPORT_VERSION,
  applyImport,
  buildSettingsExport,
  downloadTextFile,
  parseSettingsExport,
  planImport,
} from "./syncTransfer";
import type { SettingsExportDoc } from "./syncTransfer";
import { SYNCABLE_SETTING_KEYS } from "./syncSettings";
import { captureError } from "../errorLog";
import {
  ACCESS_TOKEN_KEY,
  LANGUAGE_KEY,
  REFRESH_TOKEN_KEY,
  REFRESH_TOKEN_NEWER_KEY,
  SORT_OPTION_KEY,
  TOKEN_TIME_KEY,
  UPLOAD_STREAMS_KEY,
  USER_EMAIL_KEY,
} from "../storageKeys";
import { LS_SIDEBAR_OPEN } from "../sidebarState";
import { THEME_STORAGE_KEY } from "../themeKeys";

const NOW_ISO = "2026-12-13T10:00:00.000Z";
/** The four real localStorage token keys (the 5th TOKEN_KEYS entry is a DB column). */
const TOKEN_STORAGE_KEYS = [
  ACCESS_TOKEN_KEY,
  REFRESH_TOKEN_KEY,
  TOKEN_TIME_KEY,
  REFRESH_TOKEN_NEWER_KEY,
];
/** Three real machine-only keys: device state, never a portable preference. */
const MACHINE_STORAGE_KEYS = [
  LS_SIDEBAR_OPEN,
  UPLOAD_STREAMS_KEY,
  USER_EMAIL_KEY,
];

function seedAll(keys: readonly string[], prefix: string): void {
  for (const key of keys) localStorage.setItem(key, `${prefix}:${key}`);
}

function validDoc(
  settings: Record<string, unknown> = { [THEME_STORAGE_KEY]: "light" },
): SettingsExportDoc {
  return {
    app: EXPORT_APP,
    kind: EXPORT_KIND,
    v: EXPORT_VERSION,
    exportedAt: NOW_ISO,
    settings,
  };
}

beforeEach(() => {
  localStorage.clear();
  vi.clearAllMocks();
});

afterEach(() => {
  localStorage.clear();
  vi.restoreAllMocks();
});

describe("buildSettingsExport (allowlist only, no secret can leave)", () => {
  it("1. exports exactly the 14 allowlisted settings and never a token/machine key", () => {
    seedAll(SYNCABLE_SETTING_KEYS, "syncable");
    seedAll(TOKEN_STORAGE_KEYS, "token");
    seedAll(MACHINE_STORAGE_KEYS, "machine");

    const doc = buildSettingsExport(NOW_ISO);

    expect(Object.keys(doc.settings)).toHaveLength(14);
    expect(Object.keys(doc.settings).sort()).toEqual(
      [...SYNCABLE_SETTING_KEYS].sort(),
    );
    expect(doc.app).toBe("drplay");
    expect(doc.kind).toBe("settings-export");
    expect(doc.v).toBe(1);
    expect(doc.exportedAt).toBe(NOW_ISO);

    const serialized = JSON.stringify(doc);
    expect(serialized).not.toContain("token:");
    expect(serialized).not.toContain("machine:");
  });
});

describe("parseSettingsExport (structural validation only)", () => {
  it("2a. rejects malformed JSON", () => {
    expect(parseSettingsExport("{not json")).toEqual({
      ok: false,
      reason: "invalid-json",
    });
  });

  it("2b. rejects a top-level array (not an object)", () => {
    expect(parseSettingsExport("[]")).toEqual({
      ok: false,
      reason: "not-an-object",
    });
  });

  it("2c. rejects a document from another app", () => {
    const doc = { ...validDoc(), app: "someone-else" };
    expect(parseSettingsExport(JSON.stringify(doc))).toEqual({
      ok: false,
      reason: "wrong-app",
    });
  });

  it("2d. rejects another document kind", () => {
    const doc = { ...validDoc(), kind: "history-export" };
    expect(parseSettingsExport(JSON.stringify(doc))).toEqual({
      ok: false,
      reason: "wrong-kind",
    });
  });

  it("2e. rejects an unsupported version", () => {
    const doc = { ...validDoc(), v: 2 };
    expect(parseSettingsExport(JSON.stringify(doc))).toEqual({
      ok: false,
      reason: "unsupported-version",
    });
  });

  it("2f. rejects a settings branch that is not an object", () => {
    const doc = { ...validDoc(), settings: [] };
    expect(parseSettingsExport(JSON.stringify(doc))).toEqual({
      ok: false,
      reason: "bad-settings",
    });
  });

  it("2g. accepts a well-formed document and keeps its values untouched", () => {
    const doc = validDoc({ [THEME_STORAGE_KEY]: "dark", extra: 1 });
    const result = parseSettingsExport(JSON.stringify(doc));

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.doc).toEqual(doc);
  });

  it("2h. a rejected file writes nothing, whatever the rejection reason", () => {
    localStorage.setItem(THEME_STORAGE_KEY, "dark");
    const valid = validDoc({ [THEME_STORAGE_KEY]: "light" });
    // One entry per structural rejection (`ExportRejection`), the three the
    // import path is asked about by name included.
    const rejected = [
      "{not json",
      "[]",
      JSON.stringify({ ...valid, app: "someone-else" }),
      JSON.stringify({ ...valid, kind: "history-export" }),
      JSON.stringify({ ...valid, v: 2 }),
      JSON.stringify({ ...valid, settings: [] }),
    ];

    for (const text of rejected) {
      expect(parseSettingsExport(text).ok).toBe(false);
    }

    // No document ⇒ no plan ⇒ no write: the stored value is still the old one.
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe("dark");
  });
});

describe("planImport (allowlist + value class + diff)", () => {
  it("3a. rejects token and machine keys even when they are in the file", () => {
    const plan = planImport(
      validDoc({
        [THEME_STORAGE_KEY]: "light",
        [ACCESS_TOKEN_KEY]: "secret-token",
        [LS_SIDEBAR_OPEN]: "true",
      }),
    );

    expect(plan.rejectedKeys.sort()).toEqual(
      [ACCESS_TOKEN_KEY, LS_SIDEBAR_OPEN].sort(),
    );
    expect(plan.toApply).toEqual({ [THEME_STORAGE_KEY]: { value: "light" } });
    expect(plan.invalidValues).toEqual([]);
  });

  it("3b. drops non-string values and values the key does not accept", () => {
    const plan = planImport(
      validDoc({
        [THEME_STORAGE_KEY]: 42,
        [LANGUAGE_KEY]: "fr",
        [SORT_OPTION_KEY]: "name-asc",
      }),
    );

    expect(plan.invalidValues.sort()).toEqual(
      [THEME_STORAGE_KEY, LANGUAGE_KEY].sort(),
    );
    expect(plan.toApply).toEqual({ [SORT_OPTION_KEY]: { value: "name-asc" } });
    expect(plan.rejectedKeys).toEqual([]);
  });

  it("3c. separates an identical value (unchanged) from a different one (toApply)", () => {
    localStorage.setItem(THEME_STORAGE_KEY, "dark");
    localStorage.setItem(LANGUAGE_KEY, "en");

    const plan = planImport(
      validDoc({ [THEME_STORAGE_KEY]: "dark", [LANGUAGE_KEY]: "vi" }),
    );

    expect(plan.unchanged).toEqual([THEME_STORAGE_KEY]);
    expect(plan.toApply).toEqual({ [LANGUAGE_KEY]: { value: "vi" } });
    expect(plan.isEmpty).toBe(false);
  });

  it("3d. reports isEmpty when nothing would change", () => {
    localStorage.setItem(THEME_STORAGE_KEY, "dark");

    const plan = planImport(
      validDoc({
        [THEME_STORAGE_KEY]: "dark",
        [ACCESS_TOKEN_KEY]: "secret-token",
      }),
    );

    expect(Object.keys(plan.toApply)).toHaveLength(0);
    expect(plan.isEmpty).toBe(true);
  });
});

describe("applyImport (one write path, allowlist honoured)", () => {
  it("4a. writes only the planned keys and counts both live and deferred writes", () => {
    localStorage.setItem(THEME_STORAGE_KEY, "dark");
    const plan = planImport(
      validDoc({
        [THEME_STORAGE_KEY]: "light",
        [SORT_OPTION_KEY]: "name-asc",
        [ACCESS_TOKEN_KEY]: "secret-token",
        [LANGUAGE_KEY]: "fr",
      }),
    );

    const result = applyImport(plan);

    expect(result).toEqual({ applied: 2, skipped: 2 });
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe("light");
    expect(localStorage.getItem(SORT_OPTION_KEY)).toBe("name-asc");
    // The rejected/invalid keys were never written — the token key above all.
    expect(localStorage.getItem(ACCESS_TOKEN_KEY)).toBeNull();
  });

  it("4b. a file of nothing but foreign keys writes nothing", () => {
    localStorage.setItem(THEME_STORAGE_KEY, "dark");
    const plan = planImport(
      validDoc({ [ACCESS_TOKEN_KEY]: "a", [LS_SIDEBAR_OPEN]: "true" }),
    );

    const result = applyImport(plan);

    expect(result).toEqual({ applied: 0, skipped: 2 });
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe("dark");
    expect(localStorage.getItem(ACCESS_TOKEN_KEY)).toBeNull();
    expect(localStorage.getItem(LS_SIDEBAR_OPEN)).toBeNull();
  });
});

describe("downloadTextFile (webview download, never throws)", () => {
  const TEXT = '{"app":"drplay"}';
  const FILENAME = "drplay-settings-2026-12-13.json";

  function installUrlMocks(): {
    create: ReturnType<typeof vi.fn>;
    revoke: ReturnType<typeof vi.fn>;
  } {
    const create = vi.fn(() => "blob:mock-settings");
    const revoke = vi.fn();
    Object.defineProperty(URL, "createObjectURL", {
      configurable: true,
      writable: true,
      value: create,
    });
    Object.defineProperty(URL, "revokeObjectURL", {
      configurable: true,
      writable: true,
      value: revoke,
    });
    return { create, revoke };
  }

  it("5a. builds a JSON blob, clicks a named anchor and revokes the URL", async () => {
    const { create, revoke } = installUrlMocks();
    // `mock.instances` records the `this` of each call, i.e. the anchor itself.
    const clickSpy = vi
      .spyOn(HTMLAnchorElement.prototype, "click")
      .mockImplementation(() => {});

    downloadTextFile(FILENAME, TEXT);

    expect(create).toHaveBeenCalledTimes(1);
    const blob = create.mock.calls[0]?.[0] as Blob;
    expect(blob).toBeInstanceOf(Blob);
    expect(blob.type).toBe("application/json");
    expect(await blob.text()).toBe(TEXT);

    const anchor = clickSpy.mock.instances[0] as HTMLAnchorElement | undefined;
    expect(anchor).toBeInstanceOf(HTMLAnchorElement);
    expect(anchor?.download).toBe(FILENAME);
    expect(anchor?.href).toBe("blob:mock-settings");
    // The anchor does not leak into the document.
    expect(document.querySelectorAll("a[download]")).toHaveLength(0);
    expect(revoke).toHaveBeenCalledWith("blob:mock-settings");
  });

  it("5b. a runtime without createObjectURL logs and returns instead of throwing", () => {
    Object.defineProperty(URL, "createObjectURL", {
      configurable: true,
      writable: true,
      value: undefined,
    });

    expect(() => {
      downloadTextFile(FILENAME, TEXT);
    }).not.toThrow();
    expect(captureError).toHaveBeenCalledTimes(1);
    // Restore for the rest of the suite (jsdom has no real implementation).
    Object.defineProperty(URL, "createObjectURL", {
      configurable: true,
      writable: true,
      value: vi.fn(() => "blob:restored"),
    });
  });
});
