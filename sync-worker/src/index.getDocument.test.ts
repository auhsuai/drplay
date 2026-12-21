import { describe, expect, it } from "vitest";
import { handleRequest } from "./index";
import {
  authRequest,
  SETTINGS_DOC,
  SETTINGS_KEY,
  setup,
} from "./testUtils";

describe("GET document", () => {
  it("returns 404 when the settings document does not exist yet", async () => {
    const { bucket, env, deps } = setup();

    const response = await handleRequest(
      authRequest("/v1/settings"),
      env,
      deps,
    );

    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: "not-found" });
    expect(bucket.calls).toEqual([`get ${SETTINGS_KEY}`]);
  });

  it("returns the stored bytes verbatim with a quoted ETag and no-store caching", async () => {
    const { bucket, env, deps } = setup();
    const etag = bucket.seed(SETTINGS_KEY, SETTINGS_DOC);

    const response = await handleRequest(
      authRequest("/v1/settings"),
      env,
      deps,
    );

    expect(response.status).toBe(200);
    expect(await response.text()).toBe(SETTINGS_DOC);
    expect(response.headers.get("ETag")).toBe(`"${etag}"`);
    expect(response.headers.get("Content-Type")).toBe(
      "application/json; charset=utf-8",
    );
    expect(response.headers.get("Cache-Control")).toBe("no-store");
  });

  it("returns 304 without a body when If-None-Match matches the current ETag", async () => {
    const { bucket, env, deps } = setup();
    const etag = bucket.seed(SETTINGS_KEY, SETTINGS_DOC);

    const response = await handleRequest(
      authRequest("/v1/settings", {
        headers: { "If-None-Match": `"${etag}"` },
      }),
      env,
      deps,
    );

    expect(response.status).toBe(304);
    expect(await response.text()).toBe("");
    expect(response.headers.get("ETag")).toBe(`"${etag}"`);
  });

  it("returns 200 when If-None-Match does not match the current ETag", async () => {
    const { bucket, env, deps } = setup();
    bucket.seed(SETTINGS_KEY, SETTINGS_DOC);

    const response = await handleRequest(
      authRequest("/v1/settings", {
        headers: { "If-None-Match": '"deadbeef"' },
      }),
      env,
      deps,
    );

    expect(response.status).toBe(200);
    expect(await response.text()).toBe(SETTINGS_DOC);
  });
});
