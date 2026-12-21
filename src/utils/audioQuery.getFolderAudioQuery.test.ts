import { describe, it, expect } from "vitest";
import { getFolderAudioQuery } from "./audioQuery";
import { FOLDER_AUDIO_QUERY } from "./audioQuery.testUtils";

describe("getFolderAudioQuery", () => {
  it("matches the frozen query contract for a folder id", () => {
    expect(getFolderAudioQuery("abc123")).toBe(FOLDER_AUDIO_QUERY);
  });
});