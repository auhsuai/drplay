import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DriveRangeTokenizer,
  RangeFetchNetworkError,
  RangeNotSupportedError,
  isDriveCircuitOpen,
  resetDriveCircuitBreakerForTests,
} from "./driveRangeTokenizer";
import { installVirtualFile, settleWithTimers } from "./driveRangeTokenizer.testUtils";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  // The breaker state is module-level (shared like rangeFetchSemaphore) —
  // tests must never leak an open circuit into the next test.
  resetDriveCircuitBreakerForTests();
});

describe("DriveRangeTokenizer ? retryPolicy", () => {
  it("retries 5xx responses up to 2 times before succeeding", async () => {
    const vf = installVirtualFile(1000, (i) => i % 256, [500, 500, 206]);
    const tz = new DriveRangeTokenizer("f1", 1000);
    const data = await tz.readRange(0, 8);
    expect(data).toHaveLength(8);
    expect(vf.calls).toHaveLength(3);
  });

  it("retries 429 responses up to 2 times before succeeding", async () => {
    const vf = installVirtualFile(1000, (i) => i % 256, [429, 429, 206]);
    const tz = new DriveRangeTokenizer("f1", 1000);
    await tz.readRange(0, 8);
    expect(vf.calls).toHaveLength(3);
  });

  // Google Drive handle-errors: a 403 whose body reports a usage-limit reason
  // (userRateLimitExceeded / rateLimitExceeded) is the same throttle signal as
  // a 429 — driveHttp.isRateLimit403Response is the shared detector.
  const RATE_LIMIT_403_BODY = {
    error: { errors: [{ reason: "userRateLimitExceeded" }] },
  };

  it("retries a rate-limit 403 like a 429 and succeeds on the next attempt", async () => {
    vi.useFakeTimers();
    const vf = installVirtualFile(1000, (i) => i % 256, [
      { status: 403, body: RATE_LIMIT_403_BODY },
      206,
    ]);
    const tz = new DriveRangeTokenizer("f1", 1000);
    const data = await settleWithTimers(tz.readRange(0, 8));
    expect(data).toHaveLength(8);
    expect(vf.calls).toHaveLength(2); // retried once, unlike a plain 403
  });

  it("gives up on repeated rate-limit 403s with the transient throttled error", async () => {
    vi.useFakeTimers();
    const rateLimit403 = { status: 403, body: RATE_LIMIT_403_BODY };
    const vf = installVirtualFile(1000, (i) => i % 256, [
      rateLimit403,
      rateLimit403,
      rateLimit403,
    ]);
    const tz = new DriveRangeTokenizer("f1", 1000);
    const err = await settleWithTimers(tz.readRange(0, 8));
    expect(err).toBeInstanceOf(RangeFetchNetworkError);
    // PHASE A1: a Drive rate-limit 403 is its own kind, distinct from a bare
    // network error, so cooldown policy can treat it as a throttle signal.
    expect(err).toMatchObject({
      name: "RangeFetchNetworkError",
      kind: "rate_limited",
      status: 403,
    });
    expect(vf.calls).toHaveLength(3); // all attempts spent before giving up
    // ONE logical op ⇒ ONE throttle failure: below the 3-failure threshold,
    // so a single throttled request does NOT black out the app.
    expect(isDriveCircuitOpen()).toBe(false);
  });

  it("keeps a non-rate-limit 403 deterministic (RangeNotSupportedError, no retry)", async () => {
    const vf = installVirtualFile(1000, (i) => i % 256, [
      { status: 403, body: { error: { errors: [{ reason: "forbidden" }] } } },
    ]);
    const tz = new DriveRangeTokenizer("f1", 1000);
    await expect(tz.readRange(0, 8)).rejects.toBeInstanceOf(
      RangeNotSupportedError,
    );
    expect(vf.calls).toHaveLength(1);
    expect(isDriveCircuitOpen()).toBe(false);
  });

  // FLIPPED deliberately per the android contract (2a2d909/e839613): retry
  // exhaustion on 429/5xx now surfaces the TRANSIENT RangeFetchNetworkError
  // instead of the deterministic RangeNotSupportedError, so fetchPipeline
  // stops pinning the placeholder after throttle storms.
  it("gives up after 2 retries and reports a transient throttled error", async () => {
    const vf = installVirtualFile(1000, (i) => i % 256, [500, 500, 500]);
    const tz = new DriveRangeTokenizer("f1", 1000);
    await expect(tz.readRange(0, 8)).rejects.toMatchObject({
      name: "RangeFetchNetworkError",
      kind: "network",
      status: 500,
    });
    expect(vf.calls).toHaveLength(3); // all attempts spent before giving up
  });

  // PHASE A2 CONTRACT (one failure per LOGICAL operation): a timed-out
  // request consumes exactly ONE breaker slot even though the fetcher tries
  // it twice. A 5xx storm likewise records ONE failure, not three.
  it("records ONE breaker failure per logical operation, including the exhausted retries", async () => {
    const vf = installVirtualFile(1000, (i) => i % 256, [500, 500, 500]);
    const tz = new DriveRangeTokenizer("f1", 1000);
    await expect(tz.readRange(0, 8)).rejects.toBeInstanceOf(
      RangeFetchNetworkError,
    );
    expect(vf.calls).toHaveLength(3);
    // 5xx is TRANSIENT: even at threshold it never opens the global circuit.
    expect(isDriveCircuitOpen()).toBe(false);
  });

  it("single non-retryable 404 stays deterministic RangeNotSupportedError without feeding the breaker", async () => {
    const vf = installVirtualFile(1000, (i) => i % 256, [404]);
    const tz = new DriveRangeTokenizer("f1", 1000);
    await expect(tz.readRange(0, 8)).rejects.toBeInstanceOf(
      RangeNotSupportedError,
    );
    expect(vf.calls).toHaveLength(1); // no retry on 404
    expect(isDriveCircuitOpen()).toBe(false); // deterministic: no breaker feed
  });
});