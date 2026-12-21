import { describe, expect, it } from "vitest";
import { handleRequest } from "./index";
import {
  EMAIL,
  FakeBucket,
  makeDeps,
  makeEnv,
  USER_HASH,
  USER_SUB,
  userinfoFetch,
  workerRequest,
} from "./testUtils";

describe("secret hygiene", () => {
  it("never echoes the bearer token or identity claims in error bodies", async () => {
    const bucket = new FakeBucket();
    const token = "fake-google-token-c";

    const invalidToken = await handleRequest(
      workerRequest("/v1/settings", {
        headers: { Authorization: `Bearer ${token}` },
      }),
      makeEnv(bucket),
      makeDeps(userinfoFetch({ error: "invalid_token" }, 401)),
    );
    const unavailable = await handleRequest(
      workerRequest("/v1/settings", {
        headers: { Authorization: `Bearer ${token}` },
      }),
      makeEnv(bucket),
      makeDeps(userinfoFetch({ error: "backend" }, 503)),
    );

    for (const response of [invalidToken, unavailable]) {
      const body = await response.text();
      expect(body).not.toContain(token);
      expect(body).not.toContain(USER_SUB);
      expect(body).not.toContain(EMAIL);
      expect(body).not.toContain(USER_HASH);
    }
    expect(bucket.calls).toEqual([]);
  });
});
