import { describe, expect, it } from "vitest";
import { SIZE_LIMIT_BYTES } from "./http";
import { handleRequest } from "./index";
import { authRequest, setup } from "./testUtils";

describe("PUT document validation", () => {
  it("rejects a body that is not JSON with 400 bad-document", async () => {
    const { bucket, env, deps } = setup();

    const response = await handleRequest(
      authRequest("/v1/settings", { method: "PUT", body: "not json at all" }),
      env,
      deps,
    );

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "bad-document" });
    expect(bucket.calls).toEqual([]);
  });

  it("rejects a JSON body without v === 1", async () => {
    const { bucket, env, deps } = setup();

    const response = await handleRequest(
      authRequest("/v1/settings", {
        method: "PUT",
        body: '{"theme":"dark","v":2}',
      }),
      env,
      deps,
    );

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "bad-document" });
    expect(bucket.calls).toEqual([]);
  });

  it("rejects a JSON array body", async () => {
    const { bucket, env, deps } = setup();

    const response = await handleRequest(
      authRequest("/v1/settings", { method: "PUT", body: '[{"v":1}]' }),
      env,
      deps,
    );

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "bad-document" });
    expect(bucket.calls).toEqual([]);
  });

  it("rejects a body larger than 5 MB with 413", async () => {
    const { bucket, env, deps } = setup();
    const oversized = `{"v":1,"pad":"${"a".repeat(SIZE_LIMIT_BYTES)}"}`;

    const response = await handleRequest(
      authRequest("/v1/settings", { method: "PUT", body: oversized }),
      env,
      deps,
    );

    expect(new TextEncoder().encode(oversized).byteLength).toBeGreaterThan(
      SIZE_LIMIT_BYTES,
    );
    expect(response.status).toBe(413);
    expect(await response.json()).toEqual({ error: "payload-too-large" });
    expect(bucket.calls).toEqual([]);
  });

  it("rejects early when Content-Length declares more than 5 MB", async () => {
    const { bucket, env, deps } = setup();

    const response = await handleRequest(
      authRequest("/v1/settings", {
        method: "PUT",
        headers: { "Content-Length": String(SIZE_LIMIT_BYTES + 1) },
        body: '{"v":1}',
      }),
      env,
      deps,
    );

    expect(response.status).toBe(413);
    expect(bucket.calls).toEqual([]);
  });
});
