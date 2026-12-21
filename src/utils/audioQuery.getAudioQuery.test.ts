import { describe, it, expect } from "vitest";
import { getAudioQuery } from "./audioQuery";
import { AUDIO_QUERY } from "./audioQuery.testUtils";

describe("getAudioQuery", () => {
  it("matches the frozen query contract (playable-only)", () => {
    expect(getAudioQuery()).toBe(AUDIO_QUERY);
  });
});