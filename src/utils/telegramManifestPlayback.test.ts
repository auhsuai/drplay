import { describe, expect, it } from "vitest";
import type { TrackTelegramManifest } from "../types";
import {
  manifestSummary,
  parseTelegramManifestTrackId,
  playableTelegramManifestParts,
  telegramManifestTrackId,
  telegramManifestPlaybackTarget,
} from "./telegramManifest";

function okManifest(
  overrides: Partial<TrackTelegramManifest> = {},
): TrackTelegramManifest {
  return {
    peerId: "-1001",
    messageId: 77,
    status: "ok",
    partCount: 2,
    okCount: 2,
    missingCount: 0,
    corruptCount: 0,
    parts: [
      { messageId: 50, size: 10 },
      { messageId: 51, size: 20 },
    ],
    ...overrides,
  };
}

describe("telegram manifest playback helpers", () => {
  it("includes ordered part message ids and sizes in the manifest summary", () => {
    const summary = manifestSummary({
      peerId: "-1001",
      messageId: 77,
      status: "ok",
      parts: [
        {
          index: 1,
          fileName: "movie.mkv.001",
          size: 10,
          sha256: "a".repeat(64),
          messageId: 50,
          status: "ok",
        },
        {
          index: 2,
          fileName: "movie.mkv.002",
          size: 20,
          sha256: "b".repeat(64),
          messageId: 51,
          status: "ok",
        },
      ],
    });
    expect(summary.parts).toEqual([
      { messageId: 50, size: 10 },
      { messageId: 51, size: 20 },
    ]);
  });

  it("parses valid manifest track ids and rejects malformed ones", () => {
    expect(parseTelegramManifestTrackId("tgmanifest:-1001:77")).toEqual({
      peerId: "-1001",
      messageId: 77,
    });
    for (const bad of [
      "tgmanifest:-1001:0",
      "tgmanifest:-0:77",
      "tgmanifest:abc:77",
      "-1001:77",
      "tgmanifest:-1001:99999999999",
    ]) {
      expect(parseTelegramManifestTrackId(bad)).toBeNull();
    }
  });

  it("accepts only a complete ok manifest with valid parts", () => {
    expect(playableTelegramManifestParts(okManifest())).toEqual([
      { messageId: 50, size: 10 },
      { messageId: 51, size: 20 },
    ]);
    const rejected: TrackTelegramManifest[] = [
      okManifest({ status: "incomplete", okCount: 1, missingCount: 1 }),
      okManifest({ status: "invalid", errorCode: "invalid_json" }),
      okManifest({ parts: undefined }),
      okManifest({ parts: [] }),
      okManifest({ parts: [{ messageId: 50, size: 10 }] }),
      okManifest({
        parts: [
          { messageId: 50, size: 10 },
          { messageId: 50, size: 20 },
        ],
      }),
      okManifest({
        parts: [
          { messageId: 0, size: 10 },
          { messageId: 51, size: 20 },
        ],
      }),
      okManifest({
        parts: [
          { messageId: 50, size: 0 },
          { messageId: 51, size: 20 },
        ],
      }),
      okManifest({
        parts: [
          { messageId: 50, size: 10.5 },
          { messageId: 51, size: 20 },
        ],
      }),
      okManifest({
        parts: [
          { messageId: 50, size: Number.MAX_SAFE_INTEGER },
          { messageId: 51, size: 1 },
        ],
      }),
    ];
    for (const manifest of rejected) {
      expect(playableTelegramManifestParts(manifest)).toBeNull();
    }
  });

  it("resolves playback only when the manifest track id matches the manifest", () => {
    const manifest = okManifest();
    const valid = {
      id: telegramManifestTrackId("-1001", 77),
      telegramManifest: manifest,
    };
    expect(telegramManifestPlaybackTarget(valid)).toEqual({
      peerId: "-1001",
      messageId: 77,
      parts: manifest.parts,
    });
    expect(
      telegramManifestPlaybackTarget({
        id: telegramManifestTrackId("-1001", 78),
        telegramManifest: manifest,
      }),
    ).toBeNull();
    expect(
      telegramManifestPlaybackTarget({
        id: telegramManifestTrackId("-1002", 77),
        telegramManifest: manifest,
      }),
    ).toBeNull();
    expect(telegramManifestPlaybackTarget({ id: "tgmanifest:-1001:77" })).toBeNull();
  });
});
