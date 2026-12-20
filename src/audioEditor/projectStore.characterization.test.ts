import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../utils/errorLog", () => ({
  captureError: vi.fn().mockResolvedValue(undefined),
}));

const invokeMock = vi.fn();
vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => invokeMock(...args) as Promise<unknown>,
}));

import {
  ProjectStoreError,
  checkSourceOnDrive,
  loadProjectDocument,
  parseProjectDocument,
  saveProjectDocument,
} from "./projectStore";

type JsonObject = Record<string, unknown>;

function validDoc(): JsonObject {
  return {
    schemaVersion: 1,
    savedAt: 10,
    episode: 3,
    edl: {
      sampleRate: 48000,
      tracks: [
        {
          id: "t1",
          name: "Voice",
          volumeDb: 0,
          muted: false,
          solo: false,
          format: {
            format: "flac",
            channels: 2,
            sampleRate: 44100,
            bitDepth: 24,
            durationFrames: "1000",
            sizeBytes: 100,
            md5: "abc",
          },
        },
      ],
      clips: [
        {
          id: "c1",
          name: "Clip",
          sourceName: "a.flac",
          trackId: "t1",
          startFrame: "0",
          durationFrames: "10",
          offsetFrames: "0",
          sourceId: "s1",
          stretch: 1,
          pitchSemitones: 0,
          formantCompensation: false,
          sourceFormat: {
            format: "flac",
            channels: 2,
            sampleRate: 44100,
            bitDepth: 24,
            durationFrames: "1000",
            sizeBytes: 100,
            md5: "abc",
          },
        },
      ],
      selectedTrackId: "t1",
      selectedClipIds: ["c1"],
    },
    sources: [{ id: "s1", name: "a.flac", sizeBytes: 100, md5: "abc" }],
    view: {
      framesPerPixel: 600,
      viewStartFrame: "0",
      playheadFrame: "0",
      selection: { startFrame: "0", endFrame: "10", trackIds: ["t1"] },
    },
  };
}

function objectAt(parent: JsonObject, key: string): JsonObject {
  const value = parent[key];
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`expected object at ${key}`);
  }
  return value as JsonObject;
}

function arrayAt(parent: JsonObject, key: string): JsonObject[] {
  const value = parent[key];
  if (!Array.isArray(value)) throw new Error(`expected array at ${key}`);
  return value as JsonObject[];
}

function firstOf(items: JsonObject[]): JsonObject {
  const first = items[0];
  if (first === undefined) throw new Error("expected first item");
  return first;
}

function rawWith(mutate: (doc: JsonObject) => void): string {
  const doc = validDoc();
  mutate(doc);
  return JSON.stringify(doc);
}

describe("parseProjectDocument field validation branches", () => {
  it.each<[string, (doc: JsonObject) => void, RegExp]>([
    [
      "fractional episode",
      (doc) => {
        doc.episode = 1.5;
      },
      /episode/,
    ],
    [
      "invalid EDL sample rate",
      (doc) => {
        objectAt(doc, "edl").sampleRate = 0;
      },
      /edl\.sampleRate/,
    ],
    [
      "non-array tracks",
      (doc) => {
        objectAt(doc, "edl").tracks = {};
      },
      /edl\.tracks/,
    ],
    [
      "non-boolean mute flag",
      (doc) => {
        firstOf(arrayAt(objectAt(doc, "edl"), "tracks")).muted = "no";
      },
      /muted/,
    ],
    [
      "non-finite volume",
      (doc) => {
        firstOf(arrayAt(objectAt(doc, "edl"), "tracks")).volumeDb = "loud";
      },
      /volumeDb/,
    ],
    [
      "non-string track id",
      (doc) => {
        firstOf(arrayAt(objectAt(doc, "edl"), "tracks")).id = 7;
      },
      /id/,
    ],
    [
      "invalid format channels",
      (doc) => {
        const track = firstOf(arrayAt(objectAt(doc, "edl"), "tracks"));
        objectAt(track, "format").channels = 0;
      },
      /format\.channels/,
    ],
    [
      "invalid format bit depth",
      (doc) => {
        const track = firstOf(arrayAt(objectAt(doc, "edl"), "tracks"));
        objectAt(track, "format").bitDepth = 65;
      },
      /format\.bitDepth/,
    ],
    [
      "non-numeric format duration",
      (doc) => {
        const track = firstOf(arrayAt(objectAt(doc, "edl"), "tracks"));
        objectAt(track, "format").durationFrames = "12x";
      },
      /format\.durationFrames/,
    ],
    [
      "unsafe-integer frame string",
      (doc) => {
        const track = firstOf(arrayAt(objectAt(doc, "edl"), "tracks"));
        objectAt(track, "format").durationFrames = "9007199254740992";
      },
      /format\.durationFrames/,
    ],
    [
      "non-positive clip stretch",
      (doc) => {
        firstOf(arrayAt(objectAt(doc, "edl"), "clips")).stretch = 0;
      },
      /clips\[0\]\.stretch/,
    ],
    [
      "non-string clip sourceId",
      (doc) => {
        firstOf(arrayAt(objectAt(doc, "edl"), "clips")).sourceId = 5;
      },
      /clips\[0\]\.sourceId/,
    ],
    [
      "non-boolean clip formant flag",
      (doc) => {
        firstOf(arrayAt(objectAt(doc, "edl"), "clips")).formantCompensation =
          "yes";
      },
      /formantCompensation/,
    ],
    [
      "non-array sources",
      (doc) => {
        doc.sources = {};
      },
      /sources/,
    ],
    [
      "negative source size",
      (doc) => {
        firstOf(arrayAt(doc, "sources")).sizeBytes = -1;
      },
      /sources\[0\]\.sizeBytes/,
    ],
    [
      "non-positive frames per pixel",
      (doc) => {
        objectAt(doc, "view").framesPerPixel = 0;
      },
      /view\.framesPerPixel/,
    ],
    [
      "non-array selection track ids",
      (doc) => {
        const selection = objectAt(objectAt(doc, "view"), "selection");
        selection.trackIds = "t1";
      },
      /view\.selection\.trackIds/,
    ],
    [
      "non-string selection track id",
      (doc) => {
        const selection = objectAt(objectAt(doc, "view"), "selection");
        selection.trackIds = [1];
      },
      /view\.selection\.trackIds\[0\]/,
    ],
    [
      "non-numeric selection frame",
      (doc) => {
        const selection = objectAt(objectAt(doc, "view"), "selection");
        selection.startFrame = "-1";
      },
      /view\.selection\.startFrame/,
    ],
    [
      "non-string selected track id",
      (doc) => {
        objectAt(doc, "edl").selectedTrackId = 7;
      },
      /edl\.selectedTrackId/,
    ],
    [
      "non-string selected clip id",
      (doc) => {
        objectAt(doc, "edl").selectedClipIds = [1];
      },
      /edl\.selectedClipIds\[0\]/,
    ],
  ])("rejects %s", (_name, mutate, pattern) => {
    expect(() => parseProjectDocument(rawWith(mutate))).toThrow(pattern);
  });

  it("keeps a valid selection and returns null when selection is absent", () => {
    const valid = parseProjectDocument(rawWith(() => {}));
    expect(valid.edl.selectedTrackId).toBe("t1");

    const noSelection = parseProjectDocument(
      rawWith((doc) => {
        delete objectAt(doc, "view").selection;
      }),
    );
    expect(noSelection.view.selection).toBeNull();
  });
});

describe("backend persistence error branches", () => {
  beforeEach(() => {
    invokeMock.mockReset();
  });

  it("maps load failures to the unavailable/load-failed error codes", async () => {
    invokeMock.mockRejectedValueOnce(new Error("__TAURI_INTERNALS__ missing"));
    await expect(loadProjectDocument()).rejects.toMatchObject({
      code: "project_unavailable",
    });

    invokeMock.mockRejectedValueOnce("plain failure");
    await expect(loadProjectDocument()).rejects.toMatchObject({
      code: "project_load_failed",
      message: "load project failed: plain failure",
    });

    invokeMock.mockRejectedValueOnce({ message: "object failure" });
    await expect(loadProjectDocument()).rejects.toMatchObject({
      message: "load project failed: object failure",
    });

    invokeMock.mockRejectedValueOnce({ code: "object-code" });
    await expect(loadProjectDocument()).rejects.toMatchObject({
      message: "load project failed: object-code",
    });

    invokeMock.mockRejectedValueOnce(42);
    await expect(loadProjectDocument()).rejects.toMatchObject({
      message: "load project failed: unknown",
    });

    invokeMock.mockResolvedValueOnce(null);
    await expect(loadProjectDocument()).rejects.toMatchObject({
      code: "project_load_failed",
      message: "invalid load result",
    });
  });

  it("wraps save failures in ProjectStoreError", async () => {
    invokeMock.mockRejectedValueOnce(new Error("disk full"));
    await expect(
      saveProjectDocument(validDoc() as never),
    ).rejects.toMatchObject({
      code: "project_save_failed",
      message: "save project failed: disk full",
    });
  });
});

describe("checkSourceOnDrive response branches", () => {
  const saved = {
    id: "file-1",
    name: "271.flac",
    sizeBytes: 1234,
    md5: "abc123",
  };

  it.each([
    [401, { status: "unverified", reason: "auth" }],
    [403, { status: "unverified", reason: "auth" }],
    [500, { status: "unverified", reason: "network" }],
    [400, { status: "unverified", reason: "error" }],
  ])("maps HTTP %i to the matching unverified reason", async (status, expected) => {
    const fetchImpl = vi.fn().mockResolvedValue(new Response("{}", { status }));
    await expect(checkSourceOnDrive(saved, "tok", fetchImpl)).resolves.toMatchObject(
      expected,
    );
  });

  it("rejects invalid JSON and non-object response bodies", async () => {
    const badJson = vi.fn().mockResolvedValue(new Response("not-json", { status: 200 }));
    await expect(
      checkSourceOnDrive(saved, "tok", badJson),
    ).resolves.toMatchObject({
      status: "unverified",
      reason: "error",
      message: "Google Drive returned an invalid response",
    });

    const arrayBody = vi.fn().mockResolvedValue(new Response("[]", { status: 200 }));
    await expect(
      checkSourceOnDrive(saved, "tok", arrayBody),
    ).resolves.toMatchObject({
      status: "unverified",
      reason: "error",
      message: "Google Drive returned an invalid response",
    });
  });

  it("accepts numeric size and reports a missing checksum only when expected", async () => {
    const numericSize = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ size: 1234, md5Checksum: "ABC123" }), {
        status: 200,
      }),
    );
    await expect(
      checkSourceOnDrive(saved, "tok", numericSize),
    ).resolves.toEqual({ status: "ok" });

    const missingChecksum = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ size: 1234 }), { status: 200 }),
    );
    await expect(
      checkSourceOnDrive(saved, "tok", missingChecksum),
    ).resolves.toMatchObject({
      status: "unverified",
      reason: "error",
      message: "Google Drive did not report a checksum",
    });

    const noExpectedMd5 = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ size: 1234 }), { status: 200 }),
    );
    await expect(
      checkSourceOnDrive({ ...saved, md5: "" }, "tok", noExpectedMd5),
    ).resolves.toEqual({ status: "ok" });
  });

  it("throws ProjectStoreError instances for parse failures", () => {
    let caught: unknown;
    try {
      parseProjectDocument(
        rawWith((doc) => {
          objectAt(doc, "edl").sampleRate = 0;
        }),
      );
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(ProjectStoreError);
  });
});
