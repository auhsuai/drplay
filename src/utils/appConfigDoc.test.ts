import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getAppConfig, saveAppConfig } from "./driveApi";
import type { AppConfigFailureReason } from "./driveApi";
import { updateAppConfig } from "./appConfigDoc";
import type { AppConfigDoc } from "./appConfigDoc";
import { captureError } from "./errorLog";

// The Drive read/write pair is a pure seam here: this module's whole
// responsibility is the ORDER and the GUARDS around those two calls, so mocking
// them is what makes the contract observable (a real fetch would test Drive).
vi.mock("./driveApi", () => ({
  getAppConfig: vi.fn(),
  saveAppConfig: vi.fn(),
}));

vi.mock("./errorLog", () => ({
  captureError: vi.fn(),
}));

const mockedGetAppConfig = vi.mocked(getAppConfig);
const mockedSaveAppConfig = vi.mocked(saveAppConfig);
const mockedCaptureError = vi.mocked(captureError);

type AppConfigReadResult = Awaited<ReturnType<typeof getAppConfig>>;

const found = (config: Record<string, unknown>): AppConfigReadResult => ({
  status: "found",
  config,
});
const failed = (reason: AppConfigFailureReason): AppConfigReadResult => ({
  status: "failed",
  reason,
});

/** The document handed to saveAppConfig on the Nth call. */
function writtenDocAt(index = 0): AppConfigDoc | undefined {
  const call = mockedSaveAppConfig.mock.calls[index];
  if (call === undefined) return undefined;
  return call[1] as AppConfigDoc;
}

beforeEach(() => {
  vi.clearAllMocks();
  mockedGetAppConfig.mockResolvedValue({ status: "missing" });
  mockedSaveAppConfig.mockResolvedValue(true);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("updateAppConfig - read-merge-write", () => {
  it("merges the mutation onto the CURRENT document instead of replacing it", async () => {
    mockedGetAppConfig.mockResolvedValue(
      found({ updatedAt: 111, rootFolderId: "root-A" }),
    );

    const outcome = await updateAppConfig("tok", (current) => ({
      ...current,
      skipSegments: { v: 1, updatedAt: 222, segments: [] },
    }));

    expect(outcome).toEqual({
      ok: true,
      doc: {
        updatedAt: 111,
        rootFolderId: "root-A",
        skipSegments: { v: 1, updatedAt: 222, segments: [] },
      },
    });
    expect(mockedSaveAppConfig).toHaveBeenCalledWith(
      "tok",
      expect.objectContaining({
        rootFolderId: "root-A",
        skipSegments: { v: 1, updatedAt: 222, segments: [] },
      }),
      undefined,
    );
  });

  it("preserves an UNKNOWN key across a root-folder update (forward compatibility)", async () => {
    // `foo` is nobody's field in this build: it stands in for a key a future
    // version wrote. Losing it would be the same bug class as losing segments.
    mockedGetAppConfig.mockResolvedValue(
      found({ foo: { bar: 1 }, updatedAt: 5 }),
    );

    const outcome = await updateAppConfig("tok", (current) => ({
      ...current,
      rootFolders: [{ id: "r1", name: "One" }],
      updatedAt: 900,
    }));

    expect(outcome.ok).toBe(true);
    expect(writtenDocAt()).toEqual({
      foo: { bar: 1 },
      updatedAt: 900,
      rootFolders: [{ id: "r1", name: "One" }],
    });
  });

  it("treats a CONFIRMED missing file as first run and creates the document", async () => {
    mockedGetAppConfig.mockResolvedValue({ status: "missing" });

    const outcome = await updateAppConfig("tok", () => ({
      rootFolderId: "root-A",
      updatedAt: 7,
    }));

    expect(outcome).toEqual({
      ok: true,
      doc: { rootFolderId: "root-A", updatedAt: 7 },
    });
    expect(mockedSaveAppConfig).toHaveBeenCalledTimes(1);
  });

  it("never writes when the READ failed, and never runs the mutation on it", async () => {
    mockedGetAppConfig.mockResolvedValue(failed("network"));
    const mutate = vi.fn((current: AppConfigDoc) => current);

    const outcome = await updateAppConfig("tok", mutate);

    expect(outcome).toEqual({ ok: false, reason: "network" });
    // Writing on an unknown remote state is how one writer clobbers the other,
    // and a mutation computed from a phantom document is meaningless.
    expect(mutate).not.toHaveBeenCalled();
    expect(mockedSaveAppConfig).not.toHaveBeenCalled();
    expect(mockedCaptureError).toHaveBeenCalledWith(
      expect.objectContaining({
        level: "warn",
        message: expect.stringContaining(
          "update-skipped-read-failed",
        ) as unknown as string,
      }),
    );
  });

  it.each<AppConfigFailureReason>([
    "search",
    "download",
    "malformed",
    "aborted",
  ])("reports the read failure reason verbatim (%s)", async (reason) => {
    mockedGetAppConfig.mockResolvedValue(failed(reason));

    await expect(updateAppConfig("tok", (c) => c)).resolves.toEqual({
      ok: false,
      reason,
    });
    expect(mockedSaveAppConfig).not.toHaveBeenCalled();
  });

  it("catches a THROWING mutation as a malformed write, without propagating", async () => {
    mockedGetAppConfig.mockResolvedValue(found({ updatedAt: 1 }));

    const outcome = await updateAppConfig("tok", () => {
      throw new Error("mutate boom");
    });

    expect(outcome).toEqual({ ok: false, reason: "malformed" });
    expect(mockedSaveAppConfig).not.toHaveBeenCalled();
    expect(mockedCaptureError).toHaveBeenCalledWith(
      expect.objectContaining({ level: "error", source: "appConfigDoc" }),
    );
  });

  it("reports a write that did not land as network, and does not claim success", async () => {
    mockedGetAppConfig.mockResolvedValue(found({ updatedAt: 1 }));
    mockedSaveAppConfig.mockResolvedValue(false);

    const outcome = await updateAppConfig("tok", (current) => ({
      ...current,
      updatedAt: 2,
    }));

    expect(outcome).toEqual({ ok: false, reason: "network" });
    expect(mockedCaptureError).toHaveBeenCalledWith(
      expect.objectContaining({
        message: expect.stringContaining(
          "update-write-not-landed",
        ) as unknown as string,
      }),
    );
  });
});

describe("updateAppConfig - serialisation", () => {
  // A tiny in-memory Drive: the read returns whatever the last write stored.
  // This is what makes a LOST UPDATE observable (without the lock, both
  // concurrent callers read the same document and the second write drops the
  // first caller's key).
  const useInMemoryDrive = () => {
    let remote: Record<string, unknown> | null = null;
    mockedGetAppConfig.mockImplementation(() =>
      Promise.resolve(
        remote === null
          ? ({ status: "missing" } as const)
          : ({ status: "found", config: remote } as const),
      ),
    );
    mockedSaveAppConfig.mockImplementation(
      (_token: string, config: unknown) => {
        remote = config as Record<string, unknown>;
        return Promise.resolve(true);
      },
    );
    return () => remote;
  };

  it("serialises concurrent updates so neither writer loses the other's key", async () => {
    const readRemote = useInMemoryDrive();

    const [a, b] = await Promise.all([
      updateAppConfig("tok", (current) => ({
        ...current,
        updatedAt: 10,
        a: 1,
      })),
      updateAppConfig("tok", (current) => ({
        ...current,
        updatedAt: 10,
        b: 2,
      })),
    ]);

    expect(a.ok).toBe(true);
    expect(b.ok).toBe(true);
    expect(readRemote()).toEqual({ updatedAt: 10, a: 1, b: 2 });
  });

  it("a failed update does not leave the lock stuck for the next writer", async () => {
    const readRemote = useInMemoryDrive();
    mockedSaveAppConfig.mockResolvedValueOnce(false);

    const first = await updateAppConfig("tok", (current) => ({
      ...current,
      updatedAt: 1,
      dropped: true,
    }));
    expect(first.ok).toBe(false);

    const second = await updateAppConfig("tok", (current) => ({
      ...current,
      updatedAt: 2,
      kept: true,
    }));
    expect(second.ok).toBe(true);
    expect(readRemote()).toEqual({ updatedAt: 2, kept: true });
  });

  it("gives the mutation a COPY, so a stray in-place write cannot leak into the document", async () => {
    mockedGetAppConfig.mockResolvedValue(found({ updatedAt: 1, keep: "me" }));

    const outcome = await updateAppConfig("tok", (current) => {
      // Deliberately mutate the passed object and return it: the source
      // document must not be affected by anything outside the returned value.
      current.updatedAt = 99;
      return { updatedAt: 2 };
    });

    expect(outcome).toEqual({ ok: true, doc: { updatedAt: 2 } });
    expect(writtenDocAt()).toEqual({ updatedAt: 2 });
  });
});

describe("updateAppConfig - logging discipline", () => {
  it("never logs the document, the token or an id", async () => {
    mockedGetAppConfig.mockResolvedValue(
      found({ updatedAt: 1, rootFolderId: "secret-folder-id" }),
    );
    mockedSaveAppConfig.mockResolvedValue(false);

    await updateAppConfig("tok-super-secret", (current) => ({
      ...current,
      updatedAt: 2,
    }));

    const logged = JSON.stringify(mockedCaptureError.mock.calls);
    expect(logged).not.toContain("tok-super-secret");
    expect(logged).not.toContain("secret-folder-id");
  });
});
