import { describe, expect, it } from "vitest";
import { handleRequest } from "./index";
import {
  authRequest,
  FakeBucket,
  makeDeps,
  makeEnv,
  unusedVerifier,
  userinfoFetch,
  workerRequest,
} from "./testUtils";
import type { FetchLike } from "./types";

describe("authentication", () => {
  it("returns 401 and never touches R2 when the Authorization header is missing", async () => {
    const bucket = new FakeBucket();

    const response = await handleRequest(
      workerRequest("/v1/settings"),
      makeEnv(bucket),
      makeDeps(unusedVerifier),
    );

    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: "unauthorized" });
    expect(bucket.calls).toEqual([]);
  });

  it("returns 401 when Google rejects the token", async () => {
    const bucket = new FakeBucket();

    const response = await handleRequest(
      authRequest("/v1/settings"),
      makeEnv(bucket),
      makeDeps(userinfoFetch({ error: "invalid_token" }, 401)),
    );

    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: "unauthorized" });
    expect(bucket.calls).toEqual([]);
  });

  it("returns 503 (not 401) when the Google verifier is temporarily unavailable", async () => {
    const bucket = new FakeBucket();

    const response = await handleRequest(
      authRequest("/v1/settings"),
      makeEnv(bucket),
      makeDeps(userinfoFetch({ error: "backend" }, 500)),
    );

    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: "verifier-unavailable" });
    expect(bucket.calls).toEqual([]);
  });

  it("returns 503 when the verifier call times out or the network fails", async () => {
    const bucket = new FakeBucket();
    const fetchImpl: FetchLike = async () => {
      throw new DOMException("The operation was aborted.", "AbortError");
    };

    const response = await handleRequest(
      authRequest("/v1/settings"),
      makeEnv(bucket),
      makeDeps(fetchImpl),
    );

    expect(response.status).toBe(503);
    expect(bucket.calls).toEqual([]);
  });
});
