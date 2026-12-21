import { describe, expect, it } from "vitest";
import { handleRequest } from "./index";
import {
  authRequest,
  COLLECTIONS_KEY,
  setup,
  WATCH_KEY,
} from "./testUtils";

describe("history parts", () => {
  it("maps part=collections to history-collections-v1.json", async () => {
    const { bucket, env, deps } = setup();

    const response = await handleRequest(
      authRequest("/v1/history?part=collections", {
        method: "PUT",
        body: '{"v":1,"favorites":[]}',
      }),
      env,
      deps,
    );

    expect(response.status).toBe(200);
    expect(bucket.calls).toEqual([`put ${COLLECTIONS_KEY}`]);
    expect(bucket.has(WATCH_KEY)).toBe(false);
  });

  it("maps part=watch to history-watch-v1.json", async () => {
    const { bucket, env, deps } = setup();

    const response = await handleRequest(
      authRequest("/v1/history?part=watch", {
        method: "PUT",
        body: '{"v":1,"recentTracks":[]}',
      }),
      env,
      deps,
    );

    expect(response.status).toBe(200);
    expect(bucket.calls).toEqual([`put ${WATCH_KEY}`]);
    expect(bucket.has(COLLECTIONS_KEY)).toBe(false);
  });

  it("defaults to history-watch-v1.json when part is missing", async () => {
    const { bucket, env, deps } = setup();

    const response = await handleRequest(
      authRequest("/v1/history", {
        method: "PUT",
        body: '{"v":1,"recentTracks":[]}',
      }),
      env,
      deps,
    );

    expect(response.status).toBe(200);
    expect(bucket.calls).toEqual([`put ${WATCH_KEY}`]);
  });

  it("returns 400 for an unknown part and never touches R2", async () => {
    const { bucket, env, deps } = setup();

    const response = await handleRequest(
      authRequest("/v1/history?part=favorites", {
        method: "PUT",
        body: '{"v":1}',
      }),
      env,
      deps,
    );

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "bad-part" });
    expect(bucket.calls).toEqual([]);
  });
});
