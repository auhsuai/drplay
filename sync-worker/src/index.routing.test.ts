import { describe, expect, it } from "vitest";
import { handleRequest } from "./index";
import { authRequest, setup } from "./testUtils";

describe("routing", () => {
  it("returns 404 for an unknown path", async () => {
    const { bucket, env, deps } = setup();

    const response = await handleRequest(authRequest("/v1/foo"), env, deps);

    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: "not-found" });
    expect(bucket.calls).toEqual([]);
  });

  it("returns 404 for the root path", async () => {
    const { bucket, env, deps } = setup();

    const response = await handleRequest(authRequest("/"), env, deps);

    expect(response.status).toBe(404);
    expect(bucket.calls).toEqual([]);
  });

  it("returns 405 for an unsupported method on a known path", async () => {
    const { bucket, env, deps } = setup();

    const response = await handleRequest(
      authRequest("/v1/settings", { method: "DELETE" }),
      env,
      deps,
    );

    expect(response.status).toBe(405);
    expect(await response.json()).toEqual({ error: "method-not-allowed" });
    expect(bucket.calls).toEqual([]);
  });
});
