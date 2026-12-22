// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_LIST_COLUMNS_CONFIG,
  LIST_COLUMNS_CONFIG_CHANGED_EVENT,
  LIST_COLUMNS_CONFIG_KEY,
  LIST_COLUMNS_CONFIG_VERSION,
  assignOptionalColumn,
  isFieldInMetadata,
  isFieldShownInColumn,
  readListColumnsConfig,
  setMetadataField,
  subscribeListColumnsConfig,
  toggleFixedColumn,
  writeListColumnsConfig,
} from "./listColumnsConfig";
import { captureError } from "./errorLog";

vi.mock("./errorLog", () => ({
  captureError: vi.fn(),
}));

const mockedCaptureError = vi.mocked(captureError);

describe("list columns config defaults and persistence", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    localStorage.clear();
  });

  it("defaults preserve the current list: no optional columns, Date + Size visible, no metadata fields", () => {
    expect(DEFAULT_LIST_COLUMNS_CONFIG).toEqual({
      version: LIST_COLUMNS_CONFIG_VERSION,
      optionalColumns: [
        { field: null, visible: false },
        { field: null, visible: false },
      ],
      modifiedVisible: true,
      sizeVisible: true,
      metadataFields: [],
    });
    expect(readListColumnsConfig()).toEqual(DEFAULT_LIST_COLUMNS_CONFIG);
    expect(mockedCaptureError).not.toHaveBeenCalled();
  });

  it("writes versioned JSON and reads it back", () => {
    const next = assignOptionalColumn(DEFAULT_LIST_COLUMNS_CONFIG, 0, "artist");
    writeListColumnsConfig(next);
    expect(
      JSON.parse(localStorage.getItem(LIST_COLUMNS_CONFIG_KEY) ?? ""),
    ).toEqual(next);
    expect(readListColumnsConfig()).toEqual(next);
  });

  it("returns default for corrupt JSON and logs the parse failure", () => {
    localStorage.setItem(LIST_COLUMNS_CONFIG_KEY, "{not json");
    expect(readListColumnsConfig()).toEqual(DEFAULT_LIST_COLUMNS_CONFIG);
    expect(mockedCaptureError).toHaveBeenCalledWith({
      level: "warn",
      source: "listColumnsConfig",
      message: "list-columns-config-parse-failed:SyntaxError",
    });
  });

  it.each([
    ["array", "[]"],
    [
      "wrong version",
      JSON.stringify({ ...DEFAULT_LIST_COLUMNS_CONFIG, version: 2 }),
    ],
    [
      "bad optional slot field",
      JSON.stringify({
        ...DEFAULT_LIST_COLUMNS_CONFIG,
        optionalColumns: [
          { field: "modified", visible: true },
          { field: null, visible: false },
        ],
      }),
    ],
    [
      "unknown metadata field",
      JSON.stringify({
        ...DEFAULT_LIST_COLUMNS_CONFIG,
        metadataFields: ["nope"],
      }),
    ],
    [
      "non-boolean visibility",
      JSON.stringify({
        ...DEFAULT_LIST_COLUMNS_CONFIG,
        modifiedVisible: "yes",
      }),
    ],
  ])("returns default for an invalid shape (%s)", (_label, raw) => {
    localStorage.setItem(LIST_COLUMNS_CONFIG_KEY, raw);
    expect(readListColumnsConfig()).toEqual(DEFAULT_LIST_COLUMNS_CONFIG);
    expect(mockedCaptureError).toHaveBeenCalledWith({
      level: "warn",
      source: "listColumnsConfig",
      message: "list-columns-config-parse-failed:invalid-shape",
    });
  });

  it("deduplicates metadata fields and drops fields already shown in a column", () => {
    localStorage.setItem(
      LIST_COLUMNS_CONFIG_KEY,
      JSON.stringify({
        version: 1,
        optionalColumns: [
          { field: "artist", visible: true },
          { field: null, visible: false },
        ],
        modifiedVisible: true,
        sizeVisible: false,
        metadataFields: ["size", "artist", "genre", "genre"],
      }),
    );
    const config = readListColumnsConfig();
    expect(config.metadataFields).toEqual(["genre", "size"]);
  });

  it("logs and falls back to default when storage getItem throws", () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new DOMException("blocked", "SecurityError");
    });
    expect(readListColumnsConfig()).toEqual(DEFAULT_LIST_COLUMNS_CONFIG);
    expect(mockedCaptureError).toHaveBeenCalledWith({
      level: "warn",
      source: "listColumnsConfig",
      message: "list-columns-config-read-failed:SecurityError",
    });
  });

  it("logs and does not throw when storage setItem throws", () => {
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("blocked", "SecurityError");
    });
    expect(() => {
      writeListColumnsConfig(DEFAULT_LIST_COLUMNS_CONFIG);
    }).not.toThrow();
    expect(mockedCaptureError).toHaveBeenCalledWith({
      level: "warn",
      source: "listColumnsConfig",
      message: "list-columns-config-write-failed:SecurityError",
    });
  });

  it("dispatches the same-window change event once per write", () => {
    const listener = vi.fn();
    window.addEventListener(LIST_COLUMNS_CONFIG_CHANGED_EVENT, listener);
    try {
      writeListColumnsConfig(DEFAULT_LIST_COLUMNS_CONFIG);
      writeListColumnsConfig(DEFAULT_LIST_COLUMNS_CONFIG);
      expect(listener).toHaveBeenCalledTimes(2);
    } finally {
      window.removeEventListener(LIST_COLUMNS_CONFIG_CHANGED_EVENT, listener);
    }
  });

  it("subscribe follows same-window writes, own storage events, and detaches cleanly", () => {
    const listener = vi.fn();
    const unsubscribe = subscribeListColumnsConfig(listener);

    writeListColumnsConfig(DEFAULT_LIST_COLUMNS_CONFIG);
    expect(listener).toHaveBeenCalledTimes(1);

    window.dispatchEvent(
      new StorageEvent("storage", {
        key: LIST_COLUMNS_CONFIG_KEY,
        newValue: JSON.stringify(DEFAULT_LIST_COLUMNS_CONFIG),
      }),
    );
    expect(listener).toHaveBeenCalledTimes(2);

    window.dispatchEvent(
      new StorageEvent("storage", { key: "drplay_language", newValue: "vi" }),
    );
    window.dispatchEvent(new StorageEvent("storage", { key: null }));
    expect(listener).toHaveBeenCalledTimes(2);

    unsubscribe();
    writeListColumnsConfig(DEFAULT_LIST_COLUMNS_CONFIG);
    window.dispatchEvent(
      new StorageEvent("storage", { key: LIST_COLUMNS_CONFIG_KEY }),
    );
    expect(listener).toHaveBeenCalledTimes(2);
  });
});

describe("list columns config exclusivity transforms", () => {
  it("assigning an optional column shows it; assigning the same field to the other slot hides the first but keeps its width", () => {
    let config = assignOptionalColumn(DEFAULT_LIST_COLUMNS_CONFIG, 0, "artist");
    expect(config.optionalColumns[0]).toEqual({
      field: "artist",
      visible: true,
    });
    expect(isFieldShownInColumn(config, "artist")).toBe(true);

    config = assignOptionalColumn(config, 1, "artist");
    expect(config.optionalColumns[0]).toEqual({
      field: "artist",
      visible: false,
    });
    expect(config.optionalColumns[1]).toEqual({
      field: "artist",
      visible: true,
    });
  });

  it("assigning null hides an optional slot but keeps its field so the width placeholder survives", () => {
    let config = assignOptionalColumn(DEFAULT_LIST_COLUMNS_CONFIG, 0, "album");
    config = assignOptionalColumn(config, 0, null);
    expect(config.optionalColumns[0]).toEqual({
      field: "album",
      visible: false,
    });
    expect(isFieldShownInColumn(config, "album")).toBe(false);
  });

  it("assigning a field to an optional column removes it from metadata", () => {
    let config = setMetadataField(DEFAULT_LIST_COLUMNS_CONFIG, "artist", true);
    expect(isFieldInMetadata(config, "artist")).toBe(true);
    config = assignOptionalColumn(config, 0, "artist");
    expect(config.metadataFields).toEqual([]);
  });

  it("fixed Date/Size toggles move the field out of metadata when turned on", () => {
    let config = toggleFixedColumn(DEFAULT_LIST_COLUMNS_CONFIG, "size", false);
    expect(config.sizeVisible).toBe(false);
    expect(isFieldShownInColumn(config, "size")).toBe(false);
    config = setMetadataField(config, "size", true);
    expect(isFieldInMetadata(config, "size")).toBe(true);
    expect(isFieldShownInColumn(config, "size")).toBe(false);

    config = toggleFixedColumn(config, "size", true);
    expect(config.sizeVisible).toBe(true);
    expect(isFieldInMetadata(config, "size")).toBe(false);
    expect(isFieldShownInColumn(config, "size")).toBe(true);
  });

  it("metadata selection is blocked while the field is shown in a column and allowed once the column is off", () => {
    const shown = setMetadataField(DEFAULT_LIST_COLUMNS_CONFIG, "size", true);
    expect(isFieldInMetadata(shown, "size")).toBe(false);

    const off = toggleFixedColumn(
      DEFAULT_LIST_COLUMNS_CONFIG,
      "modified",
      false,
    );
    const withMeta = setMetadataField(off, "modified", true);
    expect(withMeta.metadataFields).toContain("modified");
  });

  it("metadata fields stay in canonical registry order", () => {
    let config = setMetadataField(DEFAULT_LIST_COLUMNS_CONFIG, "bitrate", true);
    config = setMetadataField(config, "artist", true);
    config = setMetadataField(config, "quality", true);
    expect(config.metadataFields).toEqual(["artist", "quality", "bitrate"]);
  });
});
