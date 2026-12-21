import { describe, expect, it } from "vitest";
import { handleRequest } from "./index";
import {
  authRequest,
  EMAIL,
  EMAIL_HASH,
  makeDeps,
  makeEnv,
  SETTINGS_DOC,
  SETTINGS_KEY,
  setup,
  userinfoFetch,
} from "./testUtils";

describe("key derivation", () => {
  it("stores settings under users/<sha256(sub)>/settings-v1.json", async () => {
    const { bucket, env, deps } = setup();

    const response = await handleRequest(
      authRequest("/v1/settings", { method: "PUT", body: SETTINGS_DOC }),
      env,
      deps,
    );

    expect(response.status).toBe(200);
    expect(bucket.calls).toEqual([`put ${SETTINGS_KEY}`]);
    expect(bucket.read(SETTINGS_KEY)).toBe(SETTINGS_DOC);
  });

  it("falls back to the email claim for the hash when sub is missing", async () => {
    const { bucket, env, deps } = setup();
    const envWithEmailVerifier = makeEnv(bucket);
    const depsWithEmail = makeDeps(userinfoFetch({ email: EMAIL }));

    const response = await handleRequest(
      authRequest("/v1/history?part=watch", { method: "PUT", body: '{"v":1}' }),
      envWithEmailVerifier,
      depsWithEmail,
    );

    expect(response.status).toBe(200);
    expect(bucket.has(`users/${EMAIL_HASH}/history-watch-v1.json`)).toBe(true);
    expect(bucket.calls).toEqual([
      `put users/${EMAIL_HASH}/history-watch-v1.json`,
    ]);
    // Sanity: the sub-derived env/deps pair is untouched by this case.
    expect(env).toBeDefined();
    expect(deps).toBeDefined();
  });
});
