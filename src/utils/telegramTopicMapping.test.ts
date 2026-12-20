import { afterEach, describe, expect, it } from "vitest";
import type { TelegramTrackRow } from "../db/db";
import { useDriveStore } from "../store/driveStore";
import {
  mapTelegramTrackRow,
  parseTelegramTopicFolderId,
  telegramRootId,
  telegramTopicFolderId,
  telegramTopicTitle,
  TELEGRAM_GENERAL_TOPIC_ID,
} from "./telegramTrackMapping";
import { telegramCopyInputForTrack } from "./telegramLinks";

const PEER = "-1009";

function row(overrides: Partial<TelegramTrackRow> = {}): TelegramTrackRow {
  return {
    accountId: "telegram:42",
    peerId: PEER,
    messageId: 50,
    title: "Tet song",
    performer: "Artist",
    durationSecs: 120,
    fileName: "tet.flac",
    fileSize: 2048,
    indexedAt: 1,
    ...overrides,
  };
}

afterEach(() => {
  useDriveStore.setState({ rootFolders: [] });
});

describe("telegram topic folder ids", () => {
  it("roundtrips peerId + topicId, including negative peer ids and the General topic", () => {
    expect(TELEGRAM_GENERAL_TOPIC_ID).toBe(1);
    const id = telegramTopicFolderId("-1009", 7);
    expect(id).toBe("telegram-topic:-1009:7");
    expect(parseTelegramTopicFolderId(id)).toEqual({
      peerId: "-1009",
      topicId: 7,
    });
    expect(
      parseTelegramTopicFolderId(telegramTopicFolderId("-1009", 1)),
    ).toEqual({ peerId: "-1009", topicId: 1 });
  });

  it("rejects malformed topic folder ids", () => {
    expect(parseTelegramTopicFolderId("telegram--1009")).toBeNull();
    expect(parseTelegramTopicFolderId("telegram-topic:-1009:0")).toBeNull();
    expect(parseTelegramTopicFolderId("telegram-topic:-1009:abc")).toBeNull();
    expect(parseTelegramTopicFolderId("telegram-topic:1009:7")).toBeNull();
    expect(
      parseTelegramTopicFolderId("telegram-topic:-1009:7:extra"),
    ).toBeNull();
  });

  it("falls back to a short topic label when the title is missing/empty", () => {
    expect(telegramTopicTitle(1, "")).toBe("General");
    expect(telegramTopicTitle(7, "  NHAC TET  ")).toBe("NHAC TET");
    expect(telegramTopicTitle(7, null)).toBe("Topic #7");
  });
});

describe("topic tracks keep existing identity/shape plus additive topicId", () => {
  it("maps topic rows with the existing peerId:messageId id and additive topicId", () => {
    const display = mapTelegramTrackRow(row({ topicId: 7 }), "music_ch");
    expect(display).toMatchObject({
      id: `${PEER}:50`,
      title: "Tet song",
      artist: "Artist",
      rootId: telegramRootId(PEER),
      topicId: 7,
      telegramUsername: "music_ch",
    });
    // Non-forum rows omit topicId so their shape stays unchanged.
    const flat = mapTelegramTrackRow(row({ topicId: null }));
    expect("topicId" in flat).toBe(false);
    expect(
      telegramCopyInputForTrack({ ...display, source: "telegram" }),
    ).toMatchObject({
      peerId: PEER,
      messageId: 50,
      fileName: "tet.flac",
    });
  });

  it("resolves the root username by peer even when the track parent is a topic folder", async () => {
    useDriveStore.setState({
      rootFolders: [
        {
          id: telegramRootId(PEER),
          name: "Forum",
          source: "telegram",
          telegramPeerId: PEER,
          telegramForum: true,
          telegramUsername: "music_ch",
        },
      ],
    });
    const { buildTelegramTrackUrl } = await import("./telegramLinks");
    expect(
      buildTelegramTrackUrl({
        id: `${PEER}:50`,
        title: "Tet song",
        artist: "Artist",
        streamUrl: "",
        source: "telegram",
        parentId: telegramTopicFolderId(PEER, 7),
        parentName: "NHAC TET",
        topicId: 7,
      }),
    ).toBe("https://t.me/music_ch/50");
  });
});
