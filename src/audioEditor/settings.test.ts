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
  MAX_WORKSPACE_RETENTION_CUSTOM_SECONDS,
  MIN_WORKSPACE_RETENTION_CUSTOM_SECONDS,
  customRetentionFromHoursMinutes,
  formatEpisodeFileName,
  loadDashboardSettings,
  loadEditorSettings,
  resolveWorkspaceRetentionSeconds,
  saveDashboardSettings,
  saveEditorSettings,
  splitRetentionHoursMinutes,
} from "./settings";

describe("audio editor settings persistence", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it("defaults to fit track height off, remember track height on and 5 minute retention", () => {
    expect(DEFAULT_EDITOR_SETTINGS).toEqual({
      fitTrackHeight: false,
      rememberTrackHeight: true,
      workspaceRetention: "5m",
      workspaceRetentionCustomSeconds: 300,
      workspaceRetentionTouched: false,
      workspaceRetentionNoticeDismissed: false,
    });
    expect(loadEditorSettings()).toEqual(DEFAULT_EDITOR_SETTINGS);
  });

  it("round-trips editor settings through localStorage", () => {
    saveEditorSettings({
      fitTrackHeight: true,
      rememberTrackHeight: false,
      workspaceRetention: "30m",
      workspaceRetentionCustomSeconds: 5400,
      workspaceRetentionTouched: true,
      workspaceRetentionNoticeDismissed: true,
    });
    expect(
      JSON.parse(localStorage.getItem(EDITOR_SETTINGS_KEY) ?? "{}"),
    ).toEqual({
      fitTrackHeight: true,
      rememberTrackHeight: false,
      workspaceRetention: "30m",
      workspaceRetentionCustomSeconds: 5400,
      workspaceRetentionTouched: true,
      workspaceRetentionNoticeDismissed: true,
    });
    expect(loadEditorSettings()).toEqual({
      fitTrackHeight: true,
      rememberTrackHeight: false,
      workspaceRetention: "30m",
      workspaceRetentionCustomSeconds: 5400,
      workspaceRetentionTouched: true,
      workspaceRetentionNoticeDismissed: true,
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

  it("persists the retention notice dismissal separately from the touched flag", () => {
    saveEditorSettings({
      ...DEFAULT_EDITOR_SETTINGS,
      workspaceRetentionTouched: false,
      workspaceRetentionNoticeDismissed: true,
    });
    expect(loadEditorSettings()).toMatchObject({
      workspaceRetentionTouched: false,
      workspaceRetentionNoticeDismissed: true,
    });
    saveEditorSettings({
      ...DEFAULT_EDITOR_SETTINGS,
      workspaceRetentionTouched: true,
      workspaceRetentionNoticeDismissed: false,
    });
    expect(loadEditorSettings()).toMatchObject({
      workspaceRetentionTouched: true,
      workspaceRetentionNoticeDismissed: false,
    });
    localStorage.setItem(
      EDITOR_SETTINGS_KEY,
      JSON.stringify({
        workspaceRetentionTouched: "yes",
        workspaceRetentionNoticeDismissed: "yes",
      }),
    );
    expect(loadEditorSettings()).toMatchObject({
      workspaceRetentionTouched: false,
      workspaceRetentionNoticeDismissed: false,
    });
  });

  it("maps workspace retention options to seconds with a Never option", () => {
    const base = {
      ...DEFAULT_EDITOR_SETTINGS,
      workspaceRetentionCustomSeconds: 5400,
    };
    expect(
      resolveWorkspaceRetentionSeconds({
        ...base,
        workspaceRetention: "never",
      }),
    ).toBeNull();
    expect(
      resolveWorkspaceRetentionSeconds({ ...base, workspaceRetention: "5m" }),
    ).toBe(300);
    expect(
      resolveWorkspaceRetentionSeconds({ ...base, workspaceRetention: "10m" }),
    ).toBe(600);
    expect(
      resolveWorkspaceRetentionSeconds({ ...base, workspaceRetention: "30m" }),
    ).toBe(1800);
    expect(
      resolveWorkspaceRetentionSeconds({ ...base, workspaceRetention: "1h" }),
    ).toBe(3600);
    expect(
      resolveWorkspaceRetentionSeconds({ ...base, workspaceRetention: "2h" }),
    ).toBe(7200);
    expect(
      resolveWorkspaceRetentionSeconds({
        ...base,
        workspaceRetention: "custom",
      }),
    ).toBe(5400);
  });

  it("clamps custom hh:mm to 00:01..24:00 and derives hh:mm back", () => {
    expect(MIN_WORKSPACE_RETENTION_CUSTOM_SECONDS).toBe(60);
    expect(MAX_WORKSPACE_RETENTION_CUSTOM_SECONDS).toBe(86400);
    expect(customRetentionFromHoursMinutes(0, 0)).toBe(60);
    expect(customRetentionFromHoursMinutes(0, 5)).toBe(300);
    expect(customRetentionFromHoursMinutes(1, 30)).toBe(5400);
    expect(customRetentionFromHoursMinutes(24, 0)).toBe(86400);
    expect(customRetentionFromHoursMinutes(24, 59)).toBe(86400);
    expect(customRetentionFromHoursMinutes(99, 99)).toBe(86400);
    expect(customRetentionFromHoursMinutes(Number.NaN, 10)).toBe(600);
    expect(splitRetentionHoursMinutes(5400)).toEqual({ hours: 1, minutes: 30 });
    expect(splitRetentionHoursMinutes(86400)).toEqual({
      hours: 24,
      minutes: 0,
    });
    expect(splitRetentionHoursMinutes(0)).toEqual({ hours: 0, minutes: 1 });
  });

  it("sanitizes legacy and corrupt workspace retention values and persists touched flag", () => {
    localStorage.setItem(
      EDITOR_SETTINGS_KEY,
      JSON.stringify({ fitTrackHeight: true, rememberTrackHeight: true }),
    );
    expect(loadEditorSettings()).toEqual({
      fitTrackHeight: true,
      rememberTrackHeight: true,
      workspaceRetention: "5m",
      workspaceRetentionCustomSeconds: 300,
      workspaceRetentionTouched: false,
      workspaceRetentionNoticeDismissed: false,
    });
    localStorage.setItem(
      EDITOR_SETTINGS_KEY,
      JSON.stringify({
        workspaceRetention: "forever",
        workspaceRetentionCustomSeconds: "soon",
        workspaceRetentionTouched: "yes",
      }),
    );
    expect(loadEditorSettings()).toEqual(DEFAULT_EDITOR_SETTINGS);
    // Finite out-of-range custom values clamp instead of overflowing 24:00.
    localStorage.setItem(
      EDITOR_SETTINGS_KEY,
      JSON.stringify({
        workspaceRetention: "custom",
        workspaceRetentionCustomSeconds: 999999,
        workspaceRetentionTouched: true,
      }),
    );
    expect(loadEditorSettings()).toMatchObject({
      workspaceRetention: "custom",
      workspaceRetentionCustomSeconds: 86400,
      workspaceRetentionTouched: true,
    });
    localStorage.setItem(
      EDITOR_SETTINGS_KEY,
      JSON.stringify({
        workspaceRetention: "custom",
        workspaceRetentionCustomSeconds: -30,
      }),
    );
    expect(loadEditorSettings()).toMatchObject({
      workspaceRetentionCustomSeconds: 60,
    });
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
