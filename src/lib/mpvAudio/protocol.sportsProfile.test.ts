import { describe, expect, it } from "vitest";
import {
  buildSportsLiveProfileCommands,
  buildVodProfileRestoreCommands,
} from "./protocol";

function propertyMap(commands: string[][]): Map<string, string> {
  const out = new Map<string, string>();
  for (const cmd of commands) {
    expect(cmd[0]).toBe("set_property");
    out.set(cmd[1] ?? "", cmd[2] ?? "");
  }
  return out;
}

describe("sports live mpv profile", () => {
  it("uses a 10-15s cache window instead of the 60s VOD window", () => {
    const live = propertyMap(buildSportsLiveProfileCommands());
    const cacheSecs = Number(live.get("cache-secs"));
    const readaheadSecs = Number(live.get("demuxer-readahead-secs"));
    expect(cacheSecs).toBeGreaterThanOrEqual(10);
    expect(cacheSecs).toBeLessThanOrEqual(15);
    expect(cacheSecs).not.toBe(60);
    expect(readaheadSecs).toBeLessThanOrEqual(cacheSecs);
    expect(live.get("demuxer-max-bytes")).not.toBe("256MiB");
    expect(live.get("demuxer-max-back-bytes")).toBeDefined();
  });

  it("hugs the HLS live edge via the documented lavf option", () => {
    const live = propertyMap(buildSportsLiveProfileCommands());
    expect(live.get("demuxer-lavf-o")).toBe("live_start_index=-1");
  });

  it("restores the exact VOD profile when leaving a live stream", () => {
    const restored = propertyMap(buildVodProfileRestoreCommands());
    expect(restored.get("cache-secs")).toBe("60");
    expect(restored.get("demuxer-readahead-secs")).toBe("30");
    expect(restored.get("demuxer-max-bytes")).toBe("256MiB");
    expect(restored.get("demuxer-max-back-bytes")).toBe("8MiB");
    expect(restored.get("demuxer-lavf-o")).toBe("");
  });
});
