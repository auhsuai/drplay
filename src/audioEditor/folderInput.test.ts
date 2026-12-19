import { describe, expect, it } from "vitest";
import enTranslation from "../locales/en/translation.json";
import viTranslation from "../locales/vi/translation.json";
import {
  FOLDER_ERROR_I18N_KEYS,
  FolderResolveError,
  folderErrorCode,
  formatFolderDisplay,
  formatFolderPathLine,
  parseFolderInput,
  truncateWithEllipsis,
  type FolderErrorCode,
} from "./folderInput";

const LONG_ID = "1AbCdEfGhIjKlMnOpQrStUvWxYz012345";

describe("parseFolderInput", () => {
  it("treats blank input as empty", () => {
    expect(parseFolderInput("")).toEqual({ ok: false, reason: "empty" });
    expect(parseFolderInput("   ")).toEqual({ ok: false, reason: "empty" });
    expect(parseFolderInput(" / / ")).toEqual({ ok: false, reason: "empty" });
  });

  it("normalizes path whitespace, leading/trailing slashes and NFC", () => {
    expect(parseFolderInput("  /Series/ dub /ok/  ")).toEqual({
      ok: true,
      kind: "path",
      segments: ["Series", "dub", "ok"],
      raw: "/Series/ dub /ok/",
    });
    expect(parseFolderInput("Se\u0301ries/dub")).toMatchObject({
      ok: true,
      kind: "path",
      segments: ["Séries", "dub"],
    });
    expect(parseFolderInput("Series//dub")).toMatchObject({
      ok: true,
      kind: "path",
      segments: ["Series", "dub"],
    });
  });

  it("detects bare folder ids", () => {
    expect(parseFolderInput(LONG_ID)).toEqual({
      ok: true,
      kind: "id",
      id: LONG_ID,
      raw: LONG_ID,
    });
    expect(parseFolderInput(`  drive_${LONG_ID}  `)).toEqual({
      ok: true,
      kind: "id",
      id: LONG_ID,
      raw: `drive_${LONG_ID}`,
    });
  });

  it("extracts ids from common Drive folder links and rejects links without an id", () => {
    expect(
      parseFolderInput(
        `https://drive.google.com/drive/folders/${LONG_ID}?usp=sharing`,
      ),
    ).toMatchObject({ ok: true, kind: "id", id: LONG_ID });
    expect(
      parseFolderInput(`https://drive.google.com/drive/u/0/folders/${LONG_ID}`),
    ).toMatchObject({ ok: true, kind: "id", id: LONG_ID });
    expect(
      parseFolderInput(`https://drive.google.com/open?id=${LONG_ID}`),
    ).toMatchObject({ ok: true, kind: "id", id: LONG_ID });
    expect(
      parseFolderInput(
        `https://drive.google.com/file/d/${LONG_ID}/view?usp=sharing`,
      ),
    ).toMatchObject({ ok: true, kind: "id", id: LONG_ID });
    expect(
      parseFolderInput(`drive.google.com/foo?usp=x&id=${LONG_ID}`),
    ).toMatchObject({ ok: true, kind: "id", id: LONG_ID });
    expect(
      parseFolderInput(
        `https://drive.google.com/drive/folders/${LONG_ID}?usp=sharing&resourcekey=0-AbC_dEF`,
      ),
    ).toMatchObject({
      ok: true,
      kind: "id",
      id: LONG_ID,
      resourceKey: "0-AbC_dEF",
    });
    expect(parseFolderInput("https://drive.google.com/drive/my-drive")).toEqual(
      { ok: false, reason: "invalidLink" },
    );
  });

  it("treats short single names as path segments rather than ids", () => {
    expect(parseFolderInput("Series")).toEqual({
      ok: true,
      kind: "path",
      segments: ["Series"],
      raw: "Series",
    });
  });
});

describe("formatFolderDisplay", () => {
  it("shows up to four segments in full", () => {
    expect(formatFolderDisplay(["ok"])).toBe("ok");
    expect(formatFolderDisplay(["Series", "dub", "ok"])).toBe("Series/dub/ok");
    expect(formatFolderDisplay(["A", "B", "C", "ok"])).toBe("A/B/C/ok");
  });

  it("collapses to ellipsis plus folder and three parents when deeper than four", () => {
    expect(formatFolderDisplay(["Root", "A", "B", "C", "ok", "export"])).toBe(
      "…/B/C/ok/export",
    );
    expect(formatFolderDisplay(["A", "B", "C", "D", "E"])).toBe("…/B/C/D/E");
  });

  it("truncates long names with a visible ellipsis", () => {
    const longName = "a".repeat(80);
    const shown = formatFolderDisplay([longName]);
    expect(shown.endsWith("…")).toBe(true);
    expect(shown.length).toBeLessThanOrEqual(48);
    expect(truncateWithEllipsis("short", 10)).toBe("short");
    expect(truncateWithEllipsis("0123456789", 5)).toBe("0123…");
  });
});

describe("formatFolderPathLine", () => {
  it("uses a leading slash for paths up to four levels", () => {
    expect(formatFolderPathLine([])).toBe("");
    expect(formatFolderPathLine(["ok"])).toBe("/ok");
    expect(formatFolderPathLine(["Series", "dub", "ok"])).toBe(
      "/Series/dub/ok",
    );
    expect(formatFolderPathLine(["A", "B", "C", "ok"])).toBe("/A/B/C/ok");
  });

  it("uses a slash plus three ASCII dots prefix when deeper than four levels", () => {
    expect(
      formatFolderPathLine(["Drive", "2D", "Anime", "One Piece", "Series"]),
    ).toBe("/.../2D/Anime/One Piece/Series");
  });

  it("truncates long path lines with a trailing ellipsis", () => {
    const shown = formatFolderPathLine(["Series", "a".repeat(80)]);
    expect(shown.startsWith("/Series/")).toBe(true);
    expect(shown.endsWith("…")).toBe(true);
    expect(shown.length).toBeLessThanOrEqual(48);
  });
});

function lookupTranslation(source: unknown, key: string): unknown {
  return key.split(".").reduce<unknown>((node, segment) => {
    if (typeof node !== "object" || node === null) return undefined;
    return (node as Record<string, unknown>)[segment];
  }, source);
}

const FOLDER_ERROR_CODES: FolderErrorCode[] = [
  "pathNotFound",
  "ambiguous",
  "idNotFound",
  "notFolder",
  "trashed",
  "permission",
  "network",
  "unauthenticated",
];

describe("folder errors", () => {
  it("extracts the error code and treats unknown errors as network", () => {
    expect(new FolderResolveError("ambiguous").code).toBe("ambiguous");
    expect(folderErrorCode(new FolderResolveError("pathNotFound"))).toBe(
      "pathNotFound",
    );
    expect(folderErrorCode(new Error("boom"))).toBe("network");
  });

  it("maps every error code to an i18n key present in both en and vi", () => {
    expect(Object.keys(FOLDER_ERROR_I18N_KEYS).sort()).toEqual(
      [...FOLDER_ERROR_CODES].sort(),
    );
    for (const code of FOLDER_ERROR_CODES) {
      const key = FOLDER_ERROR_I18N_KEYS[code];
      expect(key.startsWith("audio_editor_dashboard.folder_error."), key).toBe(
        true,
      );
      const en = lookupTranslation(enTranslation, key);
      const vi = lookupTranslation(viTranslation, key);
      expect(typeof en, key).toBe("string");
      expect(typeof vi, key).toBe("string");
      expect(String(en).length, key).toBeGreaterThan(0);
      expect(String(vi).length, key).toBeGreaterThan(0);
      expect(vi, key).not.toBe(en);
    }
    expect(
      lookupTranslation(enTranslation, FOLDER_ERROR_I18N_KEYS.pathNotFound),
    ).toBe("Path not found");
    expect(
      lookupTranslation(viTranslation, FOLDER_ERROR_I18N_KEYS.pathNotFound),
    ).toBe("Đường dẫn không tồn tại");
  });
});
