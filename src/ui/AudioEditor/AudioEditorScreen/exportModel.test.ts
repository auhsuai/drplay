import { describe, expect, it } from "vitest";
import { createEdl } from "../../../audioEditor/edl";
import {
  DEFAULT_DASHBOARD_SETTINGS,
  type DashboardSettings,
} from "../../../audioEditor/settings";
import { formatExportSuccessMessage, resolveExportStart } from "./exportModel";

function edl(withSource: boolean) {
  return createEdl({
    sampleRate: 48000,
    tracks: [
      {
        id: "t1",
        name: "Track 1",
        volumeDb: 0,
        muted: false,
        solo: false,
      },
    ],
    clips: [
      {
        id: "clip-1",
        name: "Clip 1",
        sourceName: "271.flac",
        trackId: "t1",
        startFrame: 0n,
        durationFrames: 1000n,
        offsetFrames: 0n,
        ...(withSource ? { sourceId: "src-271" } : {}),
      },
    ],
  });
}

function settings(patch: Partial<DashboardSettings> = {}): DashboardSettings {
  return {
    ...DEFAULT_DASHBOARD_SETTINGS,
    exportFolderId: "out-folder",
    ...patch,
  };
}

function input(patch: Partial<Parameters<typeof resolveExportStart>[0]> = {}) {
  return {
    reimportBlocking: false,
    hasOnExport: false,
    exportBusy: false,
    currentEdl: edl(true),
    dashboardSettings: settings(),
    episode: 271,
    ...patch,
  };
}

describe("exportModel", () => {
  it("blocks when reimport is active even if a custom export hook exists", () => {
    expect(
      resolveExportStart(input({ reimportBlocking: true, hasOnExport: true })),
    ).toEqual({ kind: "noop" });
  });

  it("delegates to the custom export hook before validation", () => {
    expect(resolveExportStart(input({ hasOnExport: true }))).toEqual({
      kind: "delegate",
    });
  });

  it("blocks while an export is already busy", () => {
    expect(resolveExportStart(input({ exportBusy: true }))).toEqual({
      kind: "noop",
    });
  });

  it("rejects an empty project", () => {
    expect(resolveExportStart(input({ currentEdl: edl(false) }))).toEqual({
      kind: "error",
      message: "Open an episode before exporting",
    });
  });

  it("rejects a missing export folder", () => {
    expect(
      resolveExportStart(
        input({ dashboardSettings: settings({ exportFolderId: "   " }) }),
      ),
    ).toEqual({
      kind: "error",
      message: "Choose an export folder in Dashboard before exporting",
    });
  });

  it("rejects an unopened episode", () => {
    expect(resolveExportStart(input({ episode: null }))).toEqual({
      kind: "error",
      message: "Open an episode from Dashboard before exporting",
    });
  });

  it("proceeds with normalized settings and trimmed folder id", () => {
    const currentEdl = edl(true);
    const decision = resolveExportStart(
      input({
        currentEdl,
        dashboardSettings: settings({ exportFolderId: "  out-folder  " }),
      }),
    );
    expect(decision).toMatchObject({
      kind: "proceed",
      currentEdl,
      exportFolderId: "out-folder",
      episode: 271,
    });
    if (decision.kind !== "proceed") throw new Error("expected proceed");
    expect(decision.settings.exportFolderId).toBe("  out-folder  ");
  });

  it("formats export success messages with and without clipped samples", () => {
    expect(formatExportSuccessMessage("ok_271.mp3", 0)).toBe(
      "Exported ok_271.mp3",
    );
    expect(formatExportSuccessMessage("ok_271.mp3", 3)).toBe(
      "Exported ok_271.mp3 (3 samples clipped)",
    );
  });
});
