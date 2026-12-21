import { describe, expect, it } from "vitest";
import { handleRequest } from "./index";
import { authRequest, SETTINGS_KEY, setup } from "./testUtils";

describe("conditional writes", () => {
  it("honours If-Match and stores the new document with a fresh ETag", async () => {
    const { bucket, env, deps } = setup();
    const previousEtag = bucket.seed(SETTINGS_KEY, '{"v":1,"theme":"dark"}');
    const nextDoc = '{"v":1,"theme":"light"}';

    const response = await handleRequest(
      authRequest("/v1/settings", {
        method: "PUT",
        headers: { "If-Match": `"${previousEtag}"` },
        body: nextDoc,
      }),
      env,
      deps,
    );

    expect(response.status).toBe(200);
    const payload = (await response.json()) as { ok: boolean; etag: string };
    expect(payload.ok).toBe(true);
    expect(payload.etag).not.toBe(previousEtag);
    expect(response.headers.get("ETag")).toBe(`"${payload.etag}"`);
    expect(bucket.read(SETTINGS_KEY)).toBe(nextDoc);
  });

  it("returns 412 and keeps the old content when If-Match does not match", async () => {
    const { bucket, env, deps } = setup();
    const previousDoc = '{"v":1,"theme":"dark"}';
    bucket.seed(SETTINGS_KEY, previousDoc);

    const response = await handleRequest(
      authRequest("/v1/settings", {
        method: "PUT",
        headers: { "If-Match": '"deadbeef"' },
        body: '{"v":1,"theme":"light"}',
      }),
      env,
      deps,
    );

    expect(response.status).toBe(412);
    expect(await response.json()).toEqual({ error: "precondition-failed" });
    expect(bucket.read(SETTINGS_KEY)).toBe(previousDoc);
  });

  it("returns 412 and does not overwrite when If-None-Match * and the document exists", async () => {
    const { bucket, env, deps } = setup();
    const previousDoc = '{"v":1,"theme":"dark"}';
    bucket.seed(SETTINGS_KEY, previousDoc);

    const response = await handleRequest(
      authRequest("/v1/settings", {
        method: "PUT",
        headers: { "If-None-Match": "*" },
        body: '{"v":1,"theme":"light"}',
      }),
      env,
      deps,
    );

    expect(response.status).toBe(412);
    expect(await response.json()).toEqual({ error: "precondition-failed" });
    expect(bucket.read(SETTINGS_KEY)).toBe(previousDoc);
  });

  it("creates the document when If-None-Match * and it does not exist", async () => {
    const { bucket, env, deps } = setup();

    const response = await handleRequest(
      authRequest("/v1/settings", {
        method: "PUT",
        headers: { "If-None-Match": "*" },
        body: '{"v":1,"theme":"light"}',
      }),
      env,
      deps,
    );

    expect(response.status).toBe(200);
    expect(bucket.read(SETTINGS_KEY)).toBe('{"v":1,"theme":"light"}');
  });

  it("treats a weak W/ quoted If-Match as the same ETag", async () => {
    const { bucket, env, deps } = setup();
    const previousEtag = bucket.seed(SETTINGS_KEY, '{"v":1,"theme":"dark"}');

    const response = await handleRequest(
      authRequest("/v1/settings", {
        method: "PUT",
        headers: { "If-Match": `W/"${previousEtag}"` },
        body: '{"v":1,"theme":"light"}',
      }),
      env,
      deps,
    );

    expect(response.status).toBe(200);
    expect(bucket.read(SETTINGS_KEY)).toBe('{"v":1,"theme":"light"}');
  });
});
