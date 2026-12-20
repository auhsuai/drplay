// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import {
  buildTelegramPhone,
  cancelTelegramLogin,
  fetchTelegramAudioPage,
  getTelegramStatus,
  listTelegramChats,
  listTelegramForumTopics,
  normalizeTelegramError,
  requestTelegramCode,
  signInTelegram,
  TelegramCommandError,
} from "./telegram";

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(),
}));

const invokeMock = vi.mocked(invoke);

function setTauriRuntime(enabled: boolean) {
  if (enabled) {
    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
  } else {
    delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
  }
}

describe("telegram service", () => {
  beforeEach(() => {
    invokeMock.mockReset();
    setTauriRuntime(false);
  });

  afterEach(() => {
    setTauriRuntime(false);
  });

  it("getTelegramStatus returns unavailable without invoke outside Tauri", async () => {
    const status = await getTelegramStatus();

    expect(status).toEqual({
      available: false,
      connected: false,
      profile: null,
    });
    expect(invokeMock).not.toHaveBeenCalled();
  });

  it("getTelegramStatus normalizes the camelCase profile from telegram_status", async () => {
    setTauriRuntime(true);
    invokeMock.mockResolvedValueOnce({
      available: true,
      connected: true,
      profile: {
        id: 42,
        firstName: "An",
        lastName: null,
        fullName: "An",
        username: "an",
        avatarDataUrl: "data:image/jpeg;base64,AA==",
      },
    });

    const status = await getTelegramStatus();

    expect(invokeMock).toHaveBeenCalledWith("telegram_status");
    expect(status.available).toBe(true);
    expect(status.connected).toBe(true);
    expect(status.profile?.id).toBe(42);
    expect(status.profile?.avatarDataUrl).toBe("data:image/jpeg;base64,AA==");
  });

  it("getTelegramStatus swallows errors into unavailable", async () => {
    setTauriRuntime(true);
    invokeMock.mockRejectedValueOnce({ code: "not_configured" });
    await expect(getTelegramStatus()).resolves.toEqual({
      available: false,
      connected: false,
      profile: null,
    });
  });

  it("requestTelegramCode sends the phone arg", async () => {
    setTauriRuntime(true);
    invokeMock.mockResolvedValueOnce({
      flowId: "flow-1",
      codeType: "sms",
      codeLength: 5,
      timeoutSecs: 60,
      nextCodeType: null,
      emailPattern: null,
    });

    const result = await requestTelegramCode("+84912345678");

    expect(invokeMock).toHaveBeenCalledWith("telegram_request_code", {
      phone: "+84912345678",
    });
    expect(result.flowId).toBe("flow-1");
  });

  it("signInTelegram sends camelCase flowId and code", async () => {
    setTauriRuntime(true);
    invokeMock.mockResolvedValueOnce({
      status: "connected",
      profile: {
        id: 1,
        firstName: "A",
        lastName: null,
        fullName: "A",
        username: null,
        avatarDataUrl: null,
      },
    });

    await signInTelegram("flow-1", "12345");

    expect(invokeMock).toHaveBeenCalledWith("telegram_sign_in", {
      flowId: "flow-1",
      code: "12345",
    });
  });

  it("throws TelegramCommandError with retryAfterSecs from backend payload", async () => {
    setTauriRuntime(true);
    invokeMock.mockRejectedValueOnce({
      code: "flood_wait",
      retryAfterSecs: 12,
    });

    await expect(requestTelegramCode("+84912345678")).rejects.toMatchObject({
      name: "TelegramCommandError",
      code: "flood_wait",
      retryAfterSecs: 12,
      hint: null,
    });
  });

  it("normalizes unknown errors to server_error and network-looking ones to network", () => {
    expect(normalizeTelegramError({ code: "mystery" }).code).toBe(
      "server_error",
    );
    expect(normalizeTelegramError(new Error("boom")).code).toBe("server_error");
    expect(normalizeTelegramError("network unreachable").code).toBe("network");
    const known = new TelegramCommandError("invalid_code", {});
    expect(normalizeTelegramError(known)).toBe(known);
  });

  it("cancelTelegramLogin swallows failures (best-effort)", async () => {
    setTauriRuntime(true);
    invokeMock.mockRejectedValueOnce({ code: "restart_required" });

    await expect(cancelTelegramLogin("flow-1")).resolves.toBeUndefined();
    expect(invokeMock).toHaveBeenCalledWith("telegram_cancel_login", {
      flowId: "flow-1",
    });
  });

  it("buildTelegramPhone combines country code and local number", () => {
    expect(buildTelegramPhone("+84", "912 345 678")).toBe("+84912345678");
    expect(buildTelegramPhone("+84", "0912-345-678")).toBe("+84912345678");
    expect(buildTelegramPhone("+1", "4155550100")).toBe("+14155550100");
    expect(buildTelegramPhone("+84", "+84 912 345 678")).toBe("+84912345678");
    expect(buildTelegramPhone(" +84 ", " 912345678 ")).toBe("+84912345678");
  });

  it("listTelegramChats invokes telegram_list_joined_chats and normalizes chats", async () => {
    invokeMock.mockResolvedValueOnce([
      {
        peerId: " -1001 ",
        title: " Music ",
        kind: "channel",
        username: " music_ch ",
      },
      { peerId: "-2002", title: "", kind: "group", forum: true },
      { peerId: "-3003", title: "Future", kind: "supergroup", username: "   " },
      { peerId: "   ", title: "Drop me", kind: "channel" },
      { title: "Missing peer", kind: "channel" },
    ]);

    const chats = await listTelegramChats();

    expect(invokeMock).toHaveBeenCalledWith(
      "telegram_list_joined_chats",
      undefined,
    );
    expect(chats).toEqual([
      {
        peerId: "-1001",
        title: "Music",
        kind: "channel",
        username: "music_ch",
        forum: false,
      },
      {
        peerId: "-2002",
        title: "Untitled",
        kind: "group",
        username: null,
        forum: true,
      },
      {
        peerId: "-3003",
        title: "Future",
        kind: "unknown",
        username: null,
        forum: false,
      },
    ]);
  });

  it("listTelegramForumTopics invokes telegram_list_forum_topics and normalizes topics", async () => {
    invokeMock.mockResolvedValueOnce([
      {
        id: 1,
        title: "General",
        iconColor: 7322096,
        iconEmojiId: null,
        closed: false,
        hidden: false,
      },
      {
        id: 77,
        title: " NHAC TET ",
        iconColor: 16766590,
        iconEmojiId: "5343456789012345678",
        closed: true,
        hidden: true,
      },
      { id: "bad", title: "Drop", closed: false, hidden: false },
      { title: "Missing id", closed: false, hidden: false },
    ]);

    const topics = await listTelegramForumTopics("-1001");

    expect(invokeMock).toHaveBeenCalledWith("telegram_list_forum_topics", {
      peerId: "-1001",
    });
    expect(topics).toEqual([
      {
        id: 1,
        title: "General",
        iconColor: 7322096,
        iconEmojiId: null,
        closed: false,
        hidden: false,
      },
      {
        id: 77,
        title: "NHAC TET",
        iconColor: 16766590,
        iconEmojiId: "5343456789012345678",
        closed: true,
        hidden: true,
      },
    ]);
  });

  it("listTelegramForumTopics defaults missing optional fields and rejects non-arrays", async () => {
    invokeMock.mockResolvedValueOnce([
      { id: 5, title: "Topic" },
      { id: 6, title: "", iconColor: "bad", closed: "yes", hidden: 1 },
      { id: 7, title: "Partial", iconColor: 12, iconEmojiId: 99 },
    ]);

    const topics = await listTelegramForumTopics("-1001");

    expect(topics).toEqual([
      {
        id: 5,
        title: "Topic",
        iconColor: null,
        iconEmojiId: null,
        closed: false,
        hidden: false,
      },
      {
        id: 6,
        title: "",
        iconColor: null,
        iconEmojiId: null,
        closed: false,
        hidden: false,
      },
      {
        id: 7,
        title: "Partial",
        iconColor: 12,
        iconEmojiId: null,
        closed: false,
        hidden: false,
      },
    ]);

    invokeMock.mockResolvedValueOnce({ not: "an array" });
    await expect(listTelegramForumTopics("-1001")).rejects.toMatchObject({
      code: "server_error",
    });
  });

  it("listTelegramChats throws normalized TelegramCommandError", async () => {
    invokeMock.mockRejectedValueOnce({ code: "restart_required" });

    await expect(listTelegramChats()).rejects.toMatchObject({
      name: "TelegramCommandError",
      code: "restart_required",
    });
  });

  it("listTelegramChats throws server_error on a malformed payload", async () => {
    invokeMock.mockResolvedValueOnce({ not: "an array" });

    await expect(listTelegramChats()).rejects.toMatchObject({
      code: "server_error",
    });
  });

  it("fetchTelegramAudioPage sends null optional cursors by default", async () => {
    invokeMock.mockResolvedValueOnce({ tracks: [], nextOffsetId: null });

    const page = await fetchTelegramAudioPage("-1001");

    expect(invokeMock).toHaveBeenCalledWith("telegram_fetch_audio_page", {
      peerId: "-1001",
      offsetId: null,
      minId: null,
      topicId: null,
    });
    expect(page).toEqual({ tracks: [], nextOffsetId: null });
  });

  it("fetchTelegramAudioPage forwards offsetId/minId/topicId and normalizes tracks", async () => {
    invokeMock.mockResolvedValueOnce({
      tracks: [
        {
          peerId: "-1001",
          messageId: 42,
          title: "Song",
          performer: "Artist",
          durationSecs: 180,
          fileName: "song.mp3",
          fileSize: 2048,
          topicId: 77,
          modifiedTime: 1700000500,
        },
        {
          peerId: "",
          messageId: 43,
          title: "Missing peer",
          performer: "",
          durationSecs: 0,
          fileName: "",
          fileSize: 0,
          topicId: 77,
        },
        {
          peerId: "-1001",
          messageId: "bad",
          title: "Bad id",
          performer: "",
          durationSecs: 0,
          fileName: "",
          fileSize: 0,
          topicId: 77,
        },
        {
          peerId: "-1001",
          messageId: 44,
          title: 7,
          performer: null,
          durationSecs: "x",
          fileName: null,
          fileSize: null,
          topicId: null,
          modifiedTime: 0,
        },
      ],
      nextOffsetId: 42,
    });

    const page = await fetchTelegramAudioPage("-1001", {
      offsetId: 100,
      minId: 7,
      topicId: 77,
    });

    expect(invokeMock).toHaveBeenCalledWith("telegram_fetch_audio_page", {
      peerId: "-1001",
      offsetId: 100,
      minId: 7,
      topicId: 77,
    });
    expect(page).toEqual({
      tracks: [
        {
          peerId: "-1001",
          messageId: 42,
          title: "Song",
          performer: "Artist",
          durationSecs: 180,
          fileName: "song.mp3",
          fileSize: 2048,
          topicId: 77,
          modifiedTime: "2023-11-14T22:21:40.000Z",
        },
        {
          peerId: "-1001",
          messageId: 44,
          title: "",
          performer: "",
          durationSecs: 0,
          fileName: "",
          fileSize: 0,
          topicId: null,
          modifiedTime: null,
        },
      ],
      nextOffsetId: 42,
    });
  });

  it("fetchTelegramAudioPage maps missing or malformed modifiedTime to null", async () => {
    invokeMock.mockResolvedValueOnce({
      tracks: [
        {
          peerId: "-1001",
          messageId: 1,
          title: "No time",
          performer: "",
          durationSecs: 0,
          fileName: "",
          fileSize: 0,
        },
        {
          peerId: "-1001",
          messageId: 2,
          title: "Bad time",
          performer: "",
          durationSecs: 0,
          fileName: "",
          fileSize: 0,
          modifiedTime: "bad",
        },
        {
          peerId: "-1001",
          messageId: 3,
          title: "Negative time",
          performer: "",
          durationSecs: 0,
          fileName: "",
          fileSize: 0,
          modifiedTime: -10,
        },
      ],
      nextOffsetId: null,
    });

    const page = await fetchTelegramAudioPage("-1001");
    expect(page.tracks.map((track) => track.modifiedTime)).toEqual([
      null,
      null,
      null,
    ]);
  });

  it("fetchTelegramAudioPage normalizes malformed payloads defensively", async () => {
    invokeMock.mockResolvedValueOnce({ tracks: "nope", nextOffsetId: "bad" });

    await expect(fetchTelegramAudioPage("-1001")).resolves.toEqual({
      tracks: [],
      nextOffsetId: null,
    });
  });

  it("fetchTelegramAudioPage preserves flood_wait retryAfterSecs", async () => {
    invokeMock.mockRejectedValueOnce({
      code: "flood_wait",
      retryAfterSecs: 17,
    });

    await expect(fetchTelegramAudioPage("-1001")).rejects.toMatchObject({
      name: "TelegramCommandError",
      code: "flood_wait",
      retryAfterSecs: 17,
    });
  });
});
