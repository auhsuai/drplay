import { describe, expect, it } from "vitest";
import { handleRequest } from "./index";
import {
  authRequest,
  COLLECTIONS_KEY,
  OTHER_HASH,
  OTHER_USER_KEY,
  SETTINGS_KEY,
  setup,
  WATCH_KEY,
} from "./testUtils";

describe("DELETE /v1/all", () => {
  it("deletes only the three documents of the authenticated user", async () => {
    const { bucket, env, deps } = setup();
    bucket.seed(SETTINGS_KEY, '{"v":1}');
    bucket.seed(WATCH_KEY, '{"v":1}');
    bucket.seed(COLLECTIONS_KEY, '{"v":1}');
    bucket.seed(OTHER_USER_KEY, '{"v":1}');

    const response = await handleRequest(
      authRequest("/v1/all", { method: "DELETE" }),
      env,
      deps,
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, deleted: 3 });
    expect(bucket.has(SETTINGS_KEY)).toBe(false);
    expect(bucket.has(WATCH_KEY)).toBe(false);
    expect(bucket.has(COLLECTIONS_KEY)).toBe(false);
    expect(bucket.read(OTHER_USER_KEY)).toBe('{"v":1}');
    expect(bucket.calls.filter((call) => call.includes(OTHER_HASH))).toEqual(
      [],
    );
  });

  it("reports zero deletions when the user has no documents", async () => {
    const { bucket, env, deps } = setup();
    bucket.seed(OTHER_USER_KEY, '{"v":1}');

    const response = await handleRequest(
      authRequest("/v1/all", { method: "DELETE" }),
      env,
      deps,
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, deleted: 0 });
    expect(bucket.read(OTHER_USER_KEY)).toBe('{"v":1}');
  });
});
