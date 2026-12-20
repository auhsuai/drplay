import { afterEach, describe, expect, it } from "vitest";
import { buildTelegramMessageUrl } from "./telegram";
import {
  buildTelegramTrackUrl,
  resolveTelegramUsername,
} from "./telegramLinks";
import { useDriveStore } from "../store/driveStore";
import type { Track } from "../types";

function makeTelegramTrack(over: Partial<Track> = {}): Track {
  return {
    id: "-1001:7",
    title: "TG Song",
    artist: "Artist",
    streamUrl: "",
    source: "telegram",
    parentId: "telegram--1001",
    parentName: "TG Root",
    ...over,
  };
}

afterEach(() => {
  useDriveStore.setState({ rootFolders: [] });
});

describe("buildTelegramMessageUrl", () => {
  it("builds a public channel/group message link", () => {
    expect(buildTelegramMessageUrl("music_ch", 7)).toBe(
      "https://t.me/music_ch/7",
    );
    expect(buildTelegramMessageUrl("  @music_ch  ", 42)).toBe(
      "https://t.me/music_ch/42",
    );
  });

  it("returns null when the channel has no username or the id is invalid", () => {
    expect(buildTelegramMessageUrl(null, 7)).toBeNull();
    expect(buildTelegramMessageUrl(undefined, 7)).toBeNull();
    expect(buildTelegramMessageUrl("   ", 7)).toBeNull();
    expect(buildTelegramMessageUrl("bad name", 7)).toBeNull();
    expect(buildTelegramMessageUrl("music_ch", 0)).toBeNull();
    expect(buildTelegramMessageUrl("music_ch", -1)).toBeNull();
  });
});

describe("buildTelegramTrackUrl", () => {
  it("uses the username carried on the track", () => {
    expect(
      buildTelegramTrackUrl(
        makeTelegramTrack({ telegramUsername: "music_ch" }),
      ),
    ).toBe("https://t.me/music_ch/7");
  });

  it("falls back to the configured Telegram root's username by peer id", () => {
    useDriveStore.setState({
      rootFolders: [
        {
          id: "telegram--1001",
          name: "Local alias",
          source: "telegram",
          telegramPeerId: "-1001",
          telegramUsername: "root_channel",
        },
      ],
    });
    expect(buildTelegramTrackUrl(makeTelegramTrack())).toBe(
      "https://t.me/root_channel/7",
    );
    expect(resolveTelegramUsername(makeTelegramTrack())).toBe("root_channel");
  });

  it("returns null for private channels (no username) and Google tracks", () => {
    useDriveStore.setState({
      rootFolders: [
        {
          id: "telegram--1001",
          name: "Private",
          source: "telegram",
          telegramPeerId: "-1001",
        },
      ],
    });
    expect(buildTelegramTrackUrl(makeTelegramTrack())).toBeNull();
    expect(
      buildTelegramTrackUrl(
        makeTelegramTrack({
          id: "drive-file-1",
          source: "google",
          telegramUsername: "music_ch",
        }),
      ),
    ).toBeNull();
  });
});
