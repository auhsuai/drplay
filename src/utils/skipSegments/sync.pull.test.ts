// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "../../db/db";
import { getAppConfig } from "../driveApi";
import { SKIP_SEGMENTS_CHANGED_EVENT } from "./repository";
import {
  SEGMENT_DOC_VERSION,
  SKIP_SEGMENTS_DOC_FIELD,
  pullSegments,
} from "./sync";
import type { SkipSegment } from "./types";
import {
  EMAIL,
  row,
  segment,
  setUser,
  type CapturedError,
} from "./sync.testUtils";

// The Drive pair is mocked at the seam this module actually owns: the merge
// decisions. `updateAppConfig` is mocked for push tests (it is tested on its
// own in appConfigDoc.test.ts) so the callback can be driven with an exact
// remote document; `getAppConfig` is mocked for pull tests.
vi.mock("../driveApi", () => ({ getAppConfig: vi.fn() }));
vi.mock("../appConfigDoc", () => ({ updateAppConfig: vi.fn() }));

const { captureErrorMock } = vi.hoisted(() => ({
  captureErrorMock: vi.fn<(input: CapturedError) => Promise<void>>(
    async () => {},
  ),
}));

vi.mock("../errorLog", () => ({ captureError: captureErrorMock }));

const mockedGetAppConfig = vi.mocked(getAppConfig);

beforeEach(async () => {
  captureErrorMock.mockClear();
  mockedGetAppConfig.mockReset();
  await db.skipSegments.clear();
  setUser(EMAIL);
});

afterEach(async () => {
  vi.restoreAllMocks();
  await db.skipSegments.clear();
  setUser(null);
});

describe("pullSegments", () => {
  const remoteDoc = (segments: SkipSegment[]): Record<string, unknown> => ({
    updatedAt: 7,
    [SKIP_SEGMENTS_DOC_FIELD]: {
      v: SEGMENT_DOC_VERSION,
      updatedAt: 7,
      segments,
    },
  });

  it("writes remote-only rows locally, mapped to the indexed row shape", async () => {
    mockedGetAppConfig.mockResolvedValue({
      status: "found",
      config: remoteDoc([
        segment({
          id: "from-remote",
          scope: { kind: "folder", folderId: "F9" },
        }),
      ]),
    });

    await expect(pullSegments("tok")).resolves.toBe(true);

    const stored = await db.skipSegments.get("from-remote");
    expect(stored).toMatchObject({
      id: "from-remote",
      userEmail: EMAIL,
      scopeKind: "folder",
      folderId: "F9",
      trackId: undefined,
      category: "intro",
    });
  });

  it("does NOT overwrite a local row that is newer than the remote copy", async () => {
    await db.skipSegments.bulkPut([row({ id: "both", updatedAt: 9_000 })]);
    mockedGetAppConfig.mockResolvedValue({
      status: "found",
      config: remoteDoc([segment({ id: "both", updatedAt: 1_000, end: 30 })]),
    });

    await pullSegments("tok");

    expect(await db.skipSegments.get("both")).toMatchObject({
      end: 10,
      updatedAt: 9_000,
    });
  });

  it("applies a remote tombstone so the delete reaches this device", async () => {
    await db.skipSegments.bulkPut([row({ id: "gone", updatedAt: 1_000 })]);
    mockedGetAppConfig.mockResolvedValue({
      status: "found",
      config: remoteDoc([
        segment({
          id: "gone",
          deleted: true,
          enabled: false,
          updatedAt: 2_000,
        }),
      ]),
    });

    await pullSegments("tok");

    expect(await db.skipSegments.get("gone")).toMatchObject({
      deleted: true,
      enabled: false,
    });
  });

  it("dispatches the changed event so the UI repaints", async () => {
    const listener = vi.fn();
    window.addEventListener(SKIP_SEGMENTS_CHANGED_EVENT, listener);
    mockedGetAppConfig.mockResolvedValue({
      status: "found",
      config: remoteDoc([segment({ id: "new" })]),
    });

    await pullSegments("tok");

    expect(listener).toHaveBeenCalledTimes(1);
    window.removeEventListener(SKIP_SEGMENTS_CHANGED_EVENT, listener);
  });

  it("does NOT dispatch the event when nothing needed writing", async () => {
    await db.skipSegments.bulkPut([row({ id: "same", updatedAt: 5_000 })]);
    const listener = vi.fn();
    window.addEventListener(SKIP_SEGMENTS_CHANGED_EVENT, listener);
    mockedGetAppConfig.mockResolvedValue({
      status: "found",
      config: remoteDoc([segment({ id: "same", updatedAt: 5_000 })]),
    });

    await pullSegments("tok");

    expect(listener).not.toHaveBeenCalled();
    window.removeEventListener(SKIP_SEGMENTS_CHANGED_EVENT, listener);
  });

  it("is a no-op for a confirmed missing config (first run)", async () => {
    mockedGetAppConfig.mockResolvedValue({ status: "missing" });

    await expect(pullSegments("tok")).resolves.toBe(true);
    expect(await db.skipSegments.count()).toBe(0);
  });

  it("writes nothing when the read failed (unknown remote state)", async () => {
    mockedGetAppConfig.mockResolvedValue({
      status: "failed",
      reason: "network",
    });

    await expect(pullSegments("tok")).resolves.toBe(false);

    expect(await db.skipSegments.count()).toBe(0);
    const logged = captureErrorMock.mock.calls.map((call) => call[0].message);
    expect(logged.some((m) => m.includes("pull-read-failed: network"))).toBe(
      true,
    );
  });

  it("treats an unsupported remote version as empty data, with a warn", async () => {
    mockedGetAppConfig.mockResolvedValue({
      status: "found",
      config: { [SKIP_SEGMENTS_DOC_FIELD]: { v: 99, segments: [segment()] } },
    });

    await expect(pullSegments("tok")).resolves.toBe(true);

    expect(await db.skipSegments.count()).toBe(0);
    const logged = captureErrorMock.mock.calls.map((call) => call[0].message);
    expect(
      logged.some((m) => m.includes("remote-doc-version-unsupported")),
    ).toBe(true);
  });

  it("never throws when the read itself throws", async () => {
    mockedGetAppConfig.mockRejectedValue(new Error("boom"));

    await expect(pullSegments("tok")).resolves.toBe(false);
    expect(captureErrorMock).toHaveBeenCalledWith(
      expect.objectContaining({
        level: "error",
        source: "skipSegments/sync",
        message: expect.stringContaining("pull-crashed") as unknown as string,
      }),
    );
  });
});
