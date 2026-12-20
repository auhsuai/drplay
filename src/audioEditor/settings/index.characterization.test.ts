// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../utils/errorLog", () => ({
  captureError: vi.fn().mockResolvedValue(undefined),
}));

import {
  DASHBOARD_SETTINGS_KEY,
  DEFAULT_DASHBOARD_SETTINGS,
  DEFAULT_WORKSPACE_RETENTION_CUSTOM_SECONDS,
  allowedChannelCounts,
  audioEditorWorkspaceId,
  clampWorkspaceRetentionCustomSeconds,
  defaultChannelMatrix,
  formatEpisodeFileName,
  loadDashboardSettings,
  normalizeDashboardSettings,
  resolveWorkspaceRetentionSeconds,
  sanitizeFileName,
  type WorkspaceRetentionMode,
} from "./index";
import { ACTIVE_ACCOUNT_KEY } from "../../utils/storageKeys";

beforeEach(() => {
  localStorage.clear();
});

afterEach(() => {
  localStorage.clear();
});

describe("retention and channel helpers", () => {
  it("clamps non-finite custom seconds to the default", () => {
    expect(clampWorkspaceRetentionCustomSeconds(Number.NaN)).toBe(
      DEFAULT_WORKSPACE_RETENTION_CUSTOM_SECONDS,
    );
    expect(clampWorkspaceRetentionCustomSeconds(Infinity)).toBe(
      DEFAULT_WORKSPACE_RETENTION_CUSTOM_SECONDS,
    );
  });

  it("falls back to 300 seconds for an unknown retention mode", () => {
    expect(
      resolveWorkspaceRetentionSeconds({
        workspaceRetention: "bogus" as WorkspaceRetentionMode,
        workspaceRetentionCustomSeconds: 300,
      }),
    ).toBe(300);
  });

  it("builds default channel matrices for mono and clamped counts", () => {
    expect(defaultChannelMatrix(1)).toEqual([[0.5, 0.5]]);
    expect(defaultChannelMatrix(0)).toEqual([[0.5, 0.5]]);
    expect(defaultChannelMatrix(3)).toEqual([
      [1, 0],
      [0, 1],
      [0, 0],
    ]);
    expect(defaultChannelMatrix(99)).toHaveLength(8);
  });

  it("lists allowed channel counts per export format", () => {
    expect(allowedChannelCounts("mp3")).toEqual([1, 2]);
    expect(allowedChannelCounts("m4a")).toEqual([1, 2, 3, 4, 5, 6, 8]);
    expect(allowedChannelCounts("wav")).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    expect(allowedChannelCounts("flac")).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
  });
});

describe("normalizeDashboardSettings", () => {
  it("snaps mp3 and m4a sample rates to the closest allowed value", () => {
    const mp3 = normalizeDashboardSettings({
      ...DEFAULT_DASHBOARD_SETTINGS,
      format: "mp3",
      sampleRate: 22050,
    });
    expect(mp3.sampleRate).toBe(32000);

    const m4a = normalizeDashboardSettings({
      ...DEFAULT_DASHBOARD_SETTINGS,
      format: "m4a",
      sampleRate: 50000,
    });
    expect(m4a.sampleRate).toBe(48000);
  });

  it("snaps flac bit depth, caps quality per bitrate mode, and clamps bitrate", () => {
    const flac = normalizeDashboardSettings({
      ...DEFAULT_DASHBOARD_SETTINGS,
      format: "flac",
      bitDepth: 32,
      bitRateMode: "preset",
      quality: 9,
    });
    expect(flac.bitDepth).toBe(24);
    expect(flac.quality).toBe(3);

    const variable = normalizeDashboardSettings({
      ...DEFAULT_DASHBOARD_SETTINGS,
      format: "mp3",
      bitRateMode: "variable",
      quality: 10,
      bitrateKbps: 999,
    });
    expect(variable.quality).toBe(9);
    expect(variable.bitrateKbps).toBe(320);

    const average = normalizeDashboardSettings({
      ...DEFAULT_DASHBOARD_SETTINGS,
      format: "flac",
      bitRateMode: "average",
      quality: 10,
      bitrateKbps: 1,
    });
    expect(average.quality).toBe(10);
    expect(average.bitrateKbps).toBe(8);
  });

  it("clamps m4a bitrate for mono and stereo/custom channel modes", () => {
    const mono = normalizeDashboardSettings({
      ...DEFAULT_DASHBOARD_SETTINGS,
      format: "m4a",
      channels: "mono",
      bitrateKbps: 300,
    });
    expect(mono.bitrateKbps).toBe(160);

    const stereo = normalizeDashboardSettings({
      ...DEFAULT_DASHBOARD_SETTINGS,
      format: "m4a",
      channels: "stereo",
      bitrateKbps: 10,
    });
    expect(stereo.bitrateKbps).toBe(98);

    const custom = normalizeDashboardSettings({
      ...DEFAULT_DASHBOARD_SETTINGS,
      format: "m4a",
      channels: "custom",
      customChannelCount: 4,
      bitrateKbps: 500,
    });
    expect(custom.customChannelCount).toBe(4);
    expect(custom.bitrateKbps).toBe(320);
  });

  it("falls back to the closest allowed channel count, matrix, and defaults", () => {
    const mp3 = normalizeDashboardSettings({
      ...DEFAULT_DASHBOARD_SETTINGS,
      format: "mp3",
      customChannelCount: 5,
      channelMatrix: [[1, 0]],
    });
    expect(mp3.customChannelCount).toBe(2);
    expect(mp3.channelMatrix).toEqual([
      [1, 0],
      [0, 1],
    ]);

    const invalidMatrix = normalizeDashboardSettings({
      ...DEFAULT_DASHBOARD_SETTINGS,
      customChannelCount: 0,
      channelMatrix: [[Number.NaN, 0]],
    });
    expect(invalidMatrix.customChannelCount).toBe(2);
    expect(invalidMatrix.channelMatrix).toEqual([
      [1, 0],
      [0, 1],
    ]);
  });
});

describe("workspace ids and file names", () => {
  it("loads persisted m4a mono settings and drops malformed folder metadata", () => {
    localStorage.setItem(
      DASHBOARD_SETTINGS_KEY,
      JSON.stringify({
        ...DEFAULT_DASHBOARD_SETTINGS,
        format: "m4a",
        channels: "mono",
        sampleRate: 96000,
        bitrateKbps: 300,
        sourceFolderMeta: {
          kind: "path",
          raw: "Series/dub",
          path: ["Series", "dub"],
        },
      }),
    );
    const loaded = loadDashboardSettings();
    expect(loaded.format).toBe("m4a");
    expect(loaded.channels).toBe("mono");
    expect(loaded.sampleRate).toBe(96000);
    expect(loaded.bitrateKbps).toBe(160);
    expect(loaded.sourceFolderMeta).toEqual({
      kind: "path",
      raw: "Series/dub",
      path: ["Series", "dub"],
    });

    localStorage.setItem(
      DASHBOARD_SETTINGS_KEY,
      JSON.stringify({
        sourceFolderMeta: { kind: "path", raw: "x", path: [] },
        dubFolderMeta: { kind: "path", raw: "x", path: [1] },
        exportFolderMeta: { kind: "id", raw: "x", path: ["A"] },
      }),
    );
    const malformed = loadDashboardSettings();
    expect(malformed.sourceFolderMeta).toBeNull();
    expect(malformed.dubFolderMeta).toBeNull();
    expect(malformed.exportFolderMeta).toEqual({
      kind: "id",
      raw: "x",
      path: ["A"],
    });
  });

  it("scopes workspace ids to the active account, sanitizing unsafe chars", () => {
    expect(audioEditorWorkspaceId("ep1")).toBe("ep1");
    localStorage.setItem(ACTIVE_ACCOUNT_KEY, "user@example.com");
    expect(audioEditorWorkspaceId("ep1")).toBe("user_example.com-ep1");
    localStorage.setItem(ACTIVE_ACCOUNT_KEY, "telegram:123");
    expect(audioEditorWorkspaceId("ep1")).toBe("telegram_123-ep1");
  });

  it("sanitizes forbidden characters, trailing dots/spaces, and reserved names", () => {
    expect(sanitizeFileName(" . ")).toBe("export");
    expect(sanitizeFileName("a/b:c*d?e")).toBe("a_b_c_d_e");
    expect(sanitizeFileName("CON.txt")).toBe("_CON.txt");
    expect(sanitizeFileName("com1")).toBe("_com1");
    expect(sanitizeFileName("LPT9.log")).toBe("_LPT9.log");
    expect(sanitizeFileName("\u0001name")).toBe("_name");
    expect(sanitizeFileName("file... ")).toBe("file");
  });

  it("formats episode names for an empty extension", () => {
    expect(
      formatEpisodeFileName(
        { namePrefix: "ep_", nameSuffix: "", fileExtension: "." },
        5,
      ),
    ).toBe("ep_5");
  });
});
