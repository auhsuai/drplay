import { describe, expect, it, vi } from "vitest";
import {
  classifyDriveError,
} from "./driveApi";


// Mock the auth-bound transport so we can simulate Drive API responses and
// exercise driveFetch's retry/backoff path without real network calls.
vi.mock("./apiClient", () => ({
  fetchWithAuth: vi.fn(),
}));

vi.mock("./errorLog", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./errorLog")>()),
  captureError: vi.fn(),
}));

describe("classifyDriveError name-based classification", () => {
  it('classifies a caller-abort DOMException ("AbortError") as "timeout"', () => {
    expect(classifyDriveError(new DOMException("aborted", "AbortError"))).toBe(
      "timeout",
    );
  });

  it('classifies an error named "TimeoutError" as "timeout" even without "timeout" in the message', () => {
    expect(
      classifyDriveError(new DOMException("signal timed out", "TimeoutError")),
    ).toBe("timeout");
  });
});
