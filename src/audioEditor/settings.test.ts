// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../utils/errorLog", () => ({
  captureError: vi.fn().mockResolvedValue(undefined),
}));

import {
  DASHBOARD_SETTINGS_KEY,
  DEFAULT_DASHBOARD_SETTINGS,
  DEFAULT_EDITOR_SETTINGS,
  EDITOR_SETTINGS_KEY,
  formatEpisodeFileName,
  loadDashboardSettings,
  loadEditorSettings,
  saveDashboardSettings,
  saveEditorSettings,
} from "./settings";

describe("audio editor settings persistence", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it("defaults to fit track height off and remember track height on", () => {
    expect(DEFAULT_EDITOR_SETTINGS).toEqual({
      fitTrackHeight: false,
      rememberTrackHeight: true,
    });
    expect(loadEditorSettings()).toEqual(DEFAULT_EDITOR_SETTINGS);
  });

  it("round-trips editor settings through localStorage", () => {
    saveEditorSettings({ fitTrackHeight: true, rememberTrackHeight: false });
    expect(
      JSON.parse(localStorage.getItem(EDITOR_SETTINGS_KEY) ?? "{}"),
    ).toEqual({ fitTrackHeight: true, rememberTrackHeight: false });
    expect(loadEditorSettings()).toEqual({
      fitTrackHeight: true,
      rememberTrackHeight: false,
    });
  });

  it("falls back to defaults on corrupt editor settings", () => {
    localStorage.setItem(EDITOR_SETTINGS_KEY, "{not-json");
    expect(loadEditorSettings()).toEqual(DEFAULT_EDITOR_SETTINGS);
    localStorage.setItem(
      EDITOR_SETTINGS_KEY,
      JSON.stringify({ fitTrackHeight: "yes", rememberTrackHeight: 0 }),
    );
    expect(loadEditorSettings()).toEqual(DEFAULT_EDITOR_SETTINGS);
  });

  it("round-trips dashboard settings and merges missing fields with defaults", () => {
    const next = {
      ...DEFAULT_DASHBOARD_SETTINGS,
      sourceFolderId: "src-folder",
      dubFolderId: "dub-folder",
      exportFolderId: "out-folder",
      namePrefix: "ok_",
      nameSuffix: "_dub",
      fileExtension: "flac",
      format: "flac" as const,
      bitDepth: 24,
      sampleRate: 96000,
      mismatchHandling: "matchDub" as const,
    };
    saveDashboardSettings(next);
    expect(loadDashboardSettings()).toEqual(next);

    localStorage.setItem(
      DASHBOARD_SETTINGS_KEY,
      JSON.stringify({ namePrefix: "ep_" }),
    );
    expect(loadDashboardSettings()).toEqual({
      ...DEFAULT_DASHBOARD_SETTINGS,
      namePrefix: "ep_",
    });
  });

  it("rejects invalid enum/number values on load and corrupt JSON", () => {
    localStorage.setItem(DASHBOARD_SETTINGS_KEY, "oops");
    expect(loadDashboardSettings()).toEqual(DEFAULT_DASHBOARD_SETTINGS);
    localStorage.setItem(
      DASHBOARD_SETTINGS_KEY,
      JSON.stringify({
        format: "ogg",
        mismatchHandling: "weird",
        channels: "7.1",
        bitRateMode: "magic",
        sampleRate: -1,
        bitDepth: 7,
        quality: 99,
        levelDb: "loud",
      }),
    );
    expect(loadDashboardSettings()).toEqual(DEFAULT_DASHBOARD_SETTINGS);
  });

  it("applies the name pattern to every episode and honors the extension", () => {
    const pattern = {
      namePrefix: "ok_",
      nameSuffix: "",
      fileExtension: "wav",
    };
    expect(formatEpisodeFileName(pattern, 271)).toBe("ok_271.wav");
    expect(formatEpisodeFileName(pattern, 272)).toBe("ok_272.wav");
    expect(
      formatEpisodeFileName(
        { namePrefix: "edit_", nameSuffix: "_final", fileExtension: ".FLAC" },
        12,
      ),
    ).toBe("edit_12_final.FLAC");
    expect(
      formatEpisodeFileName(
        { namePrefix: "a/b:", nameSuffix: "?", fileExtension: "wa*v" },
        7,
      ),
    ).toBe("a_b_7_.wa_v");
  });

  it("persists folder display metadata and stays compatible with legacy configs", () => {
    const next = {
      ...DEFAULT_DASHBOARD_SETTINGS,
      sourceFolderId: "src-id",
      sourceFolderMeta: {
        kind: "path" as const,
        raw: "Series/dub/ok",
        path: ["Series", "dub", "ok"],
      },
      dubFolderId: "",
      dubFolderMeta: null,
      exportFolderId: "out-id",
      exportFolderMeta: {
        kind: "id" as const,
        raw: `https://drive.google.com/drive/folders/out-id`,
        path: ["A", "B", "C", "Out"],
      },
    };
    saveDashboardSettings(next);
    expect(loadDashboardSettings()).toEqual(next);

    // Legacy configs (no meta fields) keep their raw folder values untouched.
    localStorage.setItem(
      DASHBOARD_SETTINGS_KEY,
      JSON.stringify({
        sourceFolderId: "legacy-src",
        dubFolderId: "legacy-dub",
        exportFolderId: "",
        namePrefix: "old_",
      }),
    );
    expect(loadDashboardSettings()).toMatchObject({
      sourceFolderId: "legacy-src",
      dubFolderId: "legacy-dub",
      exportFolderId: "",
      sourceFolderMeta: null,
      dubFolderMeta: null,
      exportFolderMeta: null,
      namePrefix: "old_",
    });

    // Malformed metadata is discarded without losing the folder id.
    localStorage.setItem(
      DASHBOARD_SETTINGS_KEY,
      JSON.stringify({
        sourceFolderId: "src-id",
        sourceFolderMeta: { kind: "weird", raw: 1, path: "nope" },
      }),
    );
    expect(loadDashboardSettings()).toMatchObject({
      sourceFolderId: "src-id",
      sourceFolderMeta: null,
    });
  });

  it("round-trips format-specific export options and rejects invalid matrices", () => {
    const next = {
      ...DEFAULT_DASHBOARD_SETTINGS,
      format: "flac" as const,
      bitRateMode: "preset" as const,
      quality: 1,
      bitrateKbps: 256,
      flacLevel: 8,
      customChannelCount: 3,
      channelMatrix: [
        [1, 0],
        [0, 1],
        [0.5, 0.5],
      ],
    };
    saveDashboardSettings(next);
    expect(loadDashboardSettings()).toEqual(next);

    localStorage.setItem(
      DASHBOARD_SETTINGS_KEY,
      JSON.stringify({
        flacLevel: 99,
        bitrateKbps: 1,
        customChannelCount: 0,
        channelMatrix: [[1, "bad"]],
      }),
    );
    expect(loadDashboardSettings()).toEqual({
      ...DEFAULT_DASHBOARD_SETTINGS,
    });
  });
});
