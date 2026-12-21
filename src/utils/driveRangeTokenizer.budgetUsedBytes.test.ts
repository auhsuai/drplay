import { afterEach, describe, expect, it, vi } from "vitest";
import {
  BudgetExceededError,
  DriveRangeTokenizer,
  resetDriveCircuitBreakerForTests,
} from "./driveRangeTokenizer";
import { TAG_BUDGET_MAX } from "./metadata/constants";
import { installVirtualFile } from "./driveRangeTokenizer.testUtils";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  // The breaker state is module-level (shared like rangeFetchSemaphore) —
  // tests must never leak an open circuit into the next test.
  resetDriveCircuitBreakerForTests();
});

describe("DriveRangeTokenizer ? budgetUsedBytes", () => {
  describe("budgetUsedBytes (C13: one op shares ONE allowance)", () => {
    it("charges the bytes an earlier tokenizer already spent against the budget", async () => {
      const size = 40 * 1024 * 1024;
      const vf = installVirtualFile(size, (i) => i % 256);
      const inherited = 20 * 1024 * 1024;
      const tz = new DriveRangeTokenizer("f1", size, {
        budgetBytes: TAG_BUDGET_MAX,
        budgetUsedBytes: inherited,
      });
      // The inherited prefix is visible before any request.
      expect(tz.loadedBytesCount).toBe(inherited);
      expect(vf.calls).toHaveLength(0);

      // 12MB still fits: 20MB inherited + 12MB = exactly the 32MB cap.
      await tz.readRange(0, 12 * 1024 * 1024);
      expect(tz.loadedBytesCount).toBe(TAG_BUDGET_MAX);

      // One more chunk would cross the cap: proof the prefix was subtracted
      // (without it this read would have 20MB of headroom and succeed).
      await expect(
        tz.readRange(12 * 1024 * 1024, 12 * 1024 * 1024 + 100),
      ).rejects.toBeInstanceOf(BudgetExceededError);
    });

    it("defaults the inherited spend to zero when budgetUsedBytes is omitted", async () => {
      installVirtualFile(200_000, (i) => i % 256);
      const tz = new DriveRangeTokenizer("f1", 200_000);
      expect(tz.loadedBytesCount).toBe(0);
      await tz.readRange(0, 100);
      expect(tz.loadedBytesCount).toBe(65_536);
    });
  });
});