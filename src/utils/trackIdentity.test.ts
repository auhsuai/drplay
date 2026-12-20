import { describe, expect, it } from "vitest";
import { trackIdentityKey } from "./trackIdentity";
import { sameTrack } from "../hooks/player/utils";
import type { Track } from "../types";

const track = (id: string, source?: Track["source"]): Track => ({
  id,
  title: `Track ${id}`,
  artist: "Artist",
  streamUrl: "",
  ...(source === undefined ? {} : { source }),
});

describe("trackIdentityKey", () => {
  it("keys Drive files by their raw file id for google, shared and legacy tracks", () => {
    expect(trackIdentityKey(track("file-1", "google"))).toBe("file-1");
    expect(trackIdentityKey(track("file-1", "shared"))).toBe("file-1");
    expect(trackIdentityKey(track("file-1"))).toBe("file-1");
  });

  it("keeps Telegram distinct with a source prefix so raw-id collisions stay separate", () => {
    const drive = track("same", "google");
    const shared = track("same", "shared");
    const telegram = track("same", "telegram");
    expect(trackIdentityKey(telegram)).toBe("telegram:same");
    expect(trackIdentityKey(telegram)).not.toBe(trackIdentityKey(drive));
    expect(trackIdentityKey(telegram)).not.toBe(trackIdentityKey(shared));
    expect(sameTrack(drive, shared)).toBe(true);
    expect(sameTrack(drive, telegram)).toBe(false);
  });
});
