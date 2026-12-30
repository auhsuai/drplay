import { describe, expect, it } from "vitest";
import {
  buildTelegramVirtualProxyStreamUrl,
  buildTrackProxyStreamUrl,
  serializeTelegramVirtualParts,
} from "./index";
import type { Track } from "../../types";

const parts = [
  { messageId: 50, size: 10 },
  { messageId: 51, size: 20 },
];

function manifestTrack(overrides: Partial<Track> = {}): Track {
  return {
    id: "tgmanifest:-1001:77",
    title: "movie.mkv",
    artist: "",
    streamUrl: "",
    source: "telegram",
    originalName: "movie.mkv",
    telegramManifest: {
      peerId: "-1001",
      messageId: 77,
      status: "ok",
      partCount: 2,
      okCount: 2,
      missingCount: 0,
      corruptCount: 0,
      parts,
    },
    ...overrides,
  };
}

describe("Telegram virtual multi-part proxy stream URL", () => {
  it("serializes parts as messageId-size entries joined by underscores", () => {
    expect(serializeTelegramVirtualParts(parts)).toBe("50-10_51-20");
    expect(
      buildTelegramVirtualProxyStreamUrl("-1001", parts, 45678, "cap-1", "movie.mkv"),
    ).toBe(
      "http://127.0.0.1:45678/stream/cap-1/vf/-1001/50-10_51-20?ext=mkv",
    );
    expect(
      buildTelegramVirtualProxyStreamUrl("-1001", parts, 45678, "cap-1", "movie.exe"),
    ).toBe("http://127.0.0.1:45678/stream/cap-1/vf/-1001/50-10_51-20");
  });

  it("routes a valid manifest track to /vf/ like mpv playback expects", () => {
    expect(buildTrackProxyStreamUrl(manifestTrack(), 45678, "cap-1")).toBe(
      "http://127.0.0.1:45678/stream/cap-1/vf/-1001/50-10_51-20?ext=mkv",
    );
  });

  it("does not build a /vf/ URL for incomplete, invalid, partless or mismatched manifests", () => {
    const invalidTracks: Track[] = [
      manifestTrack({
        telegramManifest: {
          peerId: "-1001",
          messageId: 77,
          status: "incomplete",
          partCount: 2,
          okCount: 1,
          missingCount: 1,
          corruptCount: 0,
          parts,
        },
      }),
      manifestTrack({
        telegramManifest: {
          peerId: "-1001",
          messageId: 77,
          status: "invalid",
          partCount: 0,
          okCount: 0,
          missingCount: 0,
          corruptCount: 0,
          errorCode: "invalid_json",
          parts: [],
        },
      }),
      manifestTrack({
        telegramManifest: {
          peerId: "-1001",
          messageId: 77,
          status: "ok",
          partCount: 2,
          okCount: 2,
          missingCount: 0,
          corruptCount: 0,
        },
      }),
      manifestTrack({
        id: "tgmanifest:-1001:78",
      }),
    ];
    for (const track of invalidTracks) {
      expect(buildTrackProxyStreamUrl(track, 45678, "cap-1")).not.toContain(
        "/vf/",
      );
    }
  });
});
