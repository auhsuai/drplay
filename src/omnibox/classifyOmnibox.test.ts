import { describe, expect, it } from "vitest";
import {
  classifyOmniboxInput,
  isDriveIdShape,
  parseDriveLink,
  parseTelegramLink,
} from "./classifyOmnibox";

const VALID_ID = "1AbCdEfGhIjKlMnOpQrStUvWxYz012345";
const SHORT_WORD = "alpha";

describe("classifyOmniboxInput", () => {
  it("treats normal words and ambiguous single words as search", () => {
    expect(classifyOmniboxInput("")).toEqual({ type: "search", raw: "" });
    expect(classifyOmniboxInput("   ")).toEqual({ type: "search", raw: "" });
    expect(classifyOmniboxInput("hello world")).toMatchObject({
      type: "search",
    });
    expect(classifyOmniboxInput(SHORT_WORD)).toMatchObject({ type: "search" });
    expect(classifyOmniboxInput("song.mp3")).toMatchObject({ type: "search" });
    expect(classifyOmniboxInput("lang:vi song")).toMatchObject({
      type: "search",
    });
  });

  it("classifies drive folder links with resource keys", () => {
    const result = classifyOmniboxInput(
      `  https://drive.google.com/drive/folders/${VALID_ID}?resourcekey=0-abc_DEF  `,
    );
    expect(result).toEqual({
      type: "drive-link",
      id: VALID_ID,
      resourceKey: "0-abc_DEF",
      linkKind: "folder",
      raw: `https://drive.google.com/drive/folders/${VALID_ID}?resourcekey=0-abc_DEF`,
    });
  });

  it("classifies drive file links and open?id links", () => {
    expect(
      classifyOmniboxInput(
        `https://drive.google.com/file/d/${VALID_ID}/view?usp=sharing`,
      ),
    ).toMatchObject({
      type: "drive-link",
      id: VALID_ID,
      linkKind: "file",
    });
    expect(
      classifyOmniboxInput(`https://drive.google.com/open?id=${VALID_ID}`),
    ).toMatchObject({
      type: "drive-link",
      id: VALID_ID,
      linkKind: "any",
    });
    expect(
      classifyOmniboxInput(`drive.google.com/drive/folders/${VALID_ID}`),
    ).toMatchObject({
      type: "drive-link",
      id: VALID_ID,
      linkKind: "folder",
    });
  });

  it("classifies telegram public/private links with optional topic segments", () => {
    expect(classifyOmniboxInput("https://t.me/music_ch/42")).toEqual({
      type: "telegram-link",
      username: "music_ch",
      messageId: 42,
      raw: "https://t.me/music_ch/42",
    });
    expect(classifyOmniboxInput("t.me/music_ch/12/42")).toEqual({
      type: "telegram-link",
      username: "music_ch",
      topicId: 12,
      messageId: 42,
      raw: "t.me/music_ch/12/42",
    });
    expect(classifyOmniboxInput("https://t.me/c/123456789/42")).toEqual({
      type: "telegram-link",
      channelId: "123456789",
      messageId: 42,
      raw: "https://t.me/c/123456789/42",
    });
    expect(classifyOmniboxInput("https://t.me/c/123456789/12/42")).toEqual({
      type: "telegram-link",
      channelId: "123456789",
      topicId: 12,
      messageId: 42,
      raw: "https://t.me/c/123456789/12/42",
    });
  });

  it("returns unsupported-link for unknown schemes, hosts and malformed known links", () => {
    expect(classifyOmniboxInput("ftp://example.com/file")).toEqual({
      type: "unsupported-link",
      raw: "ftp://example.com/file",
    });
    expect(classifyOmniboxInput("https://example.com/abc")).toEqual({
      type: "unsupported-link",
      raw: "https://example.com/abc",
    });
    expect(classifyOmniboxInput("https://drive.google.com/drive/home")).toEqual(
      { type: "unsupported-link", raw: "https://drive.google.com/drive/home" },
    );
    expect(classifyOmniboxInput("https://t.me/music_ch")).toEqual({
      type: "unsupported-link",
      raw: "https://t.me/music_ch",
    });
    expect(classifyOmniboxInput("mailto:user@example.com")).toEqual({
      type: "unsupported-link",
      raw: "mailto:user@example.com",
    });
  });

  it("classifies valid bare IDs only within the 25-44 char shape", () => {
    expect(isDriveIdShape(VALID_ID)).toBe(true);
    expect(isDriveIdShape("a".repeat(25))).toBe(true);
    expect(isDriveIdShape("a".repeat(44))).toBe(true);
    expect(isDriveIdShape("a".repeat(24))).toBe(false);
    expect(isDriveIdShape("a".repeat(45))).toBe(false);
    expect(isDriveIdShape("bad id with spaces 1234567890")).toBe(false);
    expect(isDriveIdShape("song.with.dots.1234567890123456")).toBe(false);
    expect(classifyOmniboxInput(VALID_ID)).toEqual({
      type: "bare-id",
      id: VALID_ID,
      raw: VALID_ID,
    });
  });

  it("forces ID interpretation with the id: prefix and marks invalid shapes", () => {
    expect(classifyOmniboxInput(`id:${VALID_ID}`)).toEqual({
      type: "id",
      id: VALID_ID,
      valid: true,
      raw: `id:${VALID_ID}`,
    });
    expect(classifyOmniboxInput("id:not-valid")).toEqual({
      type: "id",
      id: "not-valid",
      valid: false,
      raw: "id:not-valid",
    });
  });
});

describe("parseDriveLink / parseTelegramLink helpers", () => {
  it("returns null for non-matching URLs", () => {
    expect(parseDriveLink("https://example.com")).toBeNull();
    expect(parseTelegramLink("https://example.com")).toBeNull();
  });

  it("parses shared drive link resourceKey query", () => {
    expect(
      parseDriveLink(
        `https://drive.google.com/file/d/${VALID_ID}/view?resourcekey=rk_1`,
      ),
    ).toEqual({
      id: VALID_ID,
      resourceKey: "rk_1",
      linkKind: "file",
    });
  });

  it("parses telegram thread query as topic", () => {
    expect(parseTelegramLink("https://t.me/music_ch/42?thread=7")).toEqual({
      username: "music_ch",
      topicId: 7,
      messageId: 42,
    });
  });
});
