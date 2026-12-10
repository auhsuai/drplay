// P12c1: the Rust seam of a folder upload.
//
// Two things can go wrong before the orchestration ever sees a tree: the path
// cannot be put in the fs scope (gone, a system folder, a refused root) or the
// scan answers something that is not an `UploadTree`. Neither may become a
// TypeError inside the walk; both are "cannot use this folder", kept apart in
// the log so a report says which one happened.
//
// `joinDiskPath` is tested here too because it is the same seam: the scan
// reports `/`-separated RELATIVE paths, and the engine needs absolute paths in
// the OS's own separator.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { resetPathGatesForTests } from "./uploadPathGate";
import type { UploadTree } from "./uploadFolderPlan";
import { joinDiskPath, scanFolderTree } from "./uploadFolderScan";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("./errorLog", () => ({ captureError: vi.fn(() => Promise.resolve()) }));

const TREE: UploadTree = {
  dirs: ["Album"],
  files: [{ relativePath: "Album/01.mp3", size: 1024 }],
  truncated: false,
  skipped: 0,
};

beforeEach(() => {
  resetPathGatesForTests();
  vi.mocked(invoke).mockReset();
});

describe("joinDiskPath", () => {
  it("joins with the separator the root uses", () => {
    expect(joinDiskPath("C:\\Music\\Live", "Album/01.mp3")).toBe(
      "C:\\Music\\Live\\Album\\01.mp3",
    );
    expect(joinDiskPath("/home/me/Live", "Album/01.mp3")).toBe(
      "/home/me/Live/Album/01.mp3",
    );
  });

  it("does not double a trailing separator", () => {
    expect(joinDiskPath("/home/me/Live/", "a.mp3")).toBe("/home/me/Live/a.mp3");
    expect(joinDiskPath("C:\\Music\\Live\\\\", "a.mp3")).toBe(
      "C:\\Music\\Live\\a.mp3",
    );
  });
});

describe("scanFolderTree", () => {
  it("registers the root and returns the tree it was given", async () => {
    vi.mocked(invoke).mockImplementation((command: string) =>
      Promise.resolve(command === "scan_upload_tree" ? TREE : undefined),
    );

    const result = await scanFolderTree("C:\\Music\\Live", "Live");

    expect(result).toEqual({ ok: true, tree: TREE });
    const commands = vi.mocked(invoke).mock.calls.map((call) => call[0]);
    // Scope first, then the single walk call.
    expect(commands).toEqual(["register_upload_path", "scan_upload_tree"]);
  });

  it("reports read:false and does not scan when the scope is refused", async () => {
    vi.mocked(invoke).mockImplementation((command: string) =>
      command === "register_upload_path"
        ? Promise.reject(new Error("not a scope path"))
        : Promise.resolve(TREE),
    );

    const result = await scanFolderTree("C:\\Windows", "Windows");

    expect(result).toEqual({ ok: false, read: false });
    expect(vi.mocked(invoke).mock.calls.map((call) => call[0])).not.toContain(
      "scan_upload_tree",
    );
  });

  it("reports read:false when the scan rejects", async () => {
    vi.mocked(invoke).mockImplementation((command: string) =>
      command === "scan_upload_tree"
        ? Promise.reject(new Error("cannot list"))
        : Promise.resolve(undefined),
    );

    expect(await scanFolderTree("C:\\Music\\Live", "Live")).toEqual({
      ok: false,
      read: false,
    });
  });

  it("reports read:true for an answer that is not a tree", async () => {
    for (const malformed of [
      null,
      "text",
      { dirs: ["a"], files: "nope" },
      { dirs: [1], files: [] },
      { dirs: [], files: [{ relativePath: "a.mp3", size: "big" }] },
    ]) {
      vi.mocked(invoke).mockClear();
      vi.mocked(invoke).mockImplementation((command: string) =>
        Promise.resolve(command === "scan_upload_tree" ? malformed : undefined),
      );

      expect(await scanFolderTree("C:\\Music\\Live", "Live")).toEqual({
        ok: false,
        read: true,
      });
    }
  });
});
