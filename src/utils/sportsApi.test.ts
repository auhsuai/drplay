// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { setHhpandaGateEnabled } from "./hhpandaGate";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("./errorLog", () => ({ captureError: vi.fn() }));

import { captureError } from "./errorLog";
import {
  SPORTS_LIST_MATCHES_COMMAND,
  SPORTS_LIST_TIMEOUT_MS,
  SPORTS_MATCH_SOURCES_COMMAND,
  SPORTS_MATCH_SOURCES_TIMEOUT_MS,
  SPORTS_PROBE_HEALTH_COMMAND,
  sportsListMatches,
  sportsMatchSources,
  sportsProbeHealth,
  SportsApiError,
} from "./sportsApi";

const mockedInvoke = vi.mocked(invoke);
const mockedCapture = vi.mocked(captureError);

const RAW_MATCH = {
  id: "abc123",
  leagueKey: "epl",
  leagueName: "Premier League",
  countryCode: "gb-eng",
  competitionType: "league",
  homeTeam: "Home",
  awayTeam: "Away",
  title: "Home vs Away",
  kickoffUtc: "2027-01-15T12:00:00Z",
  status: "live",
  clock: "67'",
  scoreHome: 1,
  scoreAway: 0,
  sources: ["espn", "footybite"],
};

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  setHhpandaGateEnabled(true);
});

afterEach(() => {
  vi.useRealTimers();
});

describe("sports API", () => {
  it("invokes sports_list_matches and normalizes the result", async () => {
    mockedInvoke.mockResolvedValue({
      matches: [
        RAW_MATCH,
        { id: "broken" },
        { ...RAW_MATCH, id: "dup" },
        RAW_MATCH,
      ],
      sourcesOk: ["espn", "footybite"],
      sourcesFailed: [
        { source: "livescore", code: "network", message: "offline" },
      ],
    });
    const result = await sportsListMatches();
    expect(mockedInvoke).toHaveBeenCalledWith(SPORTS_LIST_MATCHES_COMMAND, {});
    expect(result.matches.map((match) => match.id)).toEqual(["abc123", "dup"]);
    expect(result.matches[0]).toMatchObject({
      id: "abc123",
      status: "live",
      clock: "67'",
      scoreHome: 1,
      scoreAway: 0,
      countryCode: "gb-eng",
    });
    expect(result.sourcesOk).toEqual(["espn", "footybite"]);
    expect(result.sourcesFailed).toEqual([
      { source: "livescore", code: "network", message: "offline" },
    ]);
    expect(mockedCapture).not.toHaveBeenCalled();
  });

  it("normalizes source language values vi/en/null", async () => {
    mockedInvoke.mockResolvedValue({
      matchId: "abc123",
      state: "available",
      checkedAt: "2026-12-30T00:00:00Z",
      sources: [
        {
          id: "s1",
          name: "VN-A",
          provider: "x",
          health: "green",
          language: "vi",
        },
        {
          id: "s2",
          name: "EN-B",
          provider: "x",
          health: "green",
          language: "en",
        },
        {
          id: "s3",
          name: "Unknown",
          provider: "x",
          health: "red",
          language: "fr",
        },
      ],
    });
    const sources = await sportsMatchSources("abc123");
    expect(sources.sources.map((item) => item.language)).toEqual([
      "vi",
      "en",
      undefined,
    ]);
  });

  it("sanitizes provider failure messages and health reasons", async () => {
    mockedInvoke.mockResolvedValue({
      matches: [RAW_MATCH],
      sourcesOk: ["espn"],
      sourcesFailed: [
        {
          source: "livescore",
          code: "network",
          message:
            "failed https://prod-public-api.livescore.com/v1/x?token=secret123 HTTP 503",
        },
      ],
    });
    const listed = await sportsListMatches();
    const failureMessage = listed.sourcesFailed[0]?.message ?? "";
    expect(failureMessage).not.toMatch(/livescore|secret123|https?:\/\//i);
    expect(failureMessage).toContain("sports-source-3");

    mockedInvoke.mockResolvedValue({
      matchId: "abc123",
      state: "available",
      checkedAt: "2026-12-30T00:00:00Z",
      sources: [
        {
          id: "s1",
          name: "Alpha",
          provider: "footybite",
          health: "orange",
          healthReason: "slow https://footybite.gd/a/b?token=xyz",
        },
      ],
    });
    const sources = await sportsMatchSources("abc123");
    const reason = sources.sources[0]?.healthReason ?? "";
    expect(reason).not.toMatch(/footybite|token=xyz|https?:\/\//i);
    expect(reason).toContain("sports-source-2");
  });

  it("never invokes the command while the shared gate is off", async () => {
    setHhpandaGateEnabled(false);
    await expect(sportsListMatches()).rejects.toMatchObject({
      kind: "gate_disabled",
    });
    await expect(sportsProbeHealth("abc123")).rejects.toMatchObject({
      kind: "gate_disabled",
    });
    expect(mockedInvoke).not.toHaveBeenCalled();
    expect(mockedCapture).not.toHaveBeenCalled();
  });

  it("classifies malformed payloads as parse errors and logs once", async () => {
    mockedInvoke.mockResolvedValue({ matches: "not-an-array" });
    await expect(sportsListMatches()).rejects.toBeInstanceOf(SportsApiError);
    await expect(sportsListMatches()).rejects.toMatchObject({ kind: "parse" });
    expect(mockedCapture).toHaveBeenCalledWith(
      expect.objectContaining({
        level: "warn",
        source: "sportsApi",
        message: "sports-list-matches-failed:parse",
      }),
    );
  });

  it("classifies command failures without logging raw error text", async () => {
    mockedInvoke.mockRejectedValue("sports_list_matches: all providers failed");
    await expect(sportsListMatches()).rejects.toMatchObject({
      kind: "command",
    });
    const calls = mockedCapture.mock.calls.map(
      (call) => call[0] as { message: string },
    );
    expect(calls[calls.length - 1]?.message).toBe(
      "sports-list-matches-failed:command",
    );
    expect(JSON.stringify(calls)).not.toContain("providers failed");
  });

  it("times out long-running list calls", async () => {
    vi.useFakeTimers();
    mockedInvoke.mockReturnValue(new Promise(() => {}));
    const pending = sportsListMatches();
    const expectation = expect(pending).rejects.toMatchObject({
      kind: "timeout",
    });
    await vi.advanceTimersByTimeAsync(SPORTS_LIST_TIMEOUT_MS + 1);
    await expectation;
  });

  it("invokes sports_match_sources with matchId only and normalizes sources", async () => {
    mockedInvoke.mockResolvedValue({
      matchId: "abc123",
      state: "available",
      checkedAt: "2026-12-30T00:00:00Z",
      sources: [
        {
          id: "s1",
          name: "Alpha",
          provider: "footybite",
          qualityHint: "HD",
          health: "green",
          healthReason: "ok",
        },
        {
          id: "s2",
          name: "Beta",
          provider: "clapper",
          health: null,
        },
        { id: "", name: "broken", provider: "x" },
        { id: "s3", name: "Gamma", provider: "x", health: "purple" },
        {
          id: "s1",
          name: "Duplicate",
          provider: "footybite",
        },
      ],
    });
    const result = await sportsMatchSources("abc123");
    expect(mockedInvoke).toHaveBeenCalledWith(SPORTS_MATCH_SOURCES_COMMAND, {
      matchId: "abc123",
    });
    expect(result).toEqual({
      matchId: "abc123",
      state: "available",
      checkedAt: "2026-12-30T00:00:00Z",
      sources: [
        {
          id: "s1",
          name: "Alpha",
          provider: "footybite",
          qualityHint: "HD",
          health: "green",
          healthReason: "ok",
        },
        { id: "s2", name: "Beta", provider: "clapper", health: null },
        { id: "s3", name: "Gamma", provider: "x", health: null },
      ],
    });

    mockedInvoke.mockResolvedValue({
      matchId: "abc123",
      state: "pre_live",
      checkedAt: "2026-12-30T00:00:00Z",
      sources: [],
    });
    await expect(sportsMatchSources("  abc123  ")).resolves.toMatchObject({
      state: "pre_live",
      sources: [],
    });
    expect(mockedInvoke).toHaveBeenLastCalledWith(
      SPORTS_MATCH_SOURCES_COMMAND,
      { matchId: "abc123" },
    );
  });

  it("rejects malformed match source payloads and logs without leaking raw data", async () => {
    mockedInvoke.mockResolvedValue({
      matchId: "abc123",
      state: "weird",
      checkedAt: "2026-12-30T00:00:00Z",
      sources: "not-array",
    });
    await expect(sportsMatchSources("abc123")).rejects.toMatchObject({
      kind: "parse",
    });
    await expect(sportsMatchSources("   ")).rejects.toMatchObject({
      kind: "parse",
    });
    const calls = mockedCapture.mock.calls.map(
      (call) => call[0] as { message: string },
    );
    expect(calls[calls.length - 1]?.message).toBe(
      "sports-match-sources-failed:parse",
    );
  });

  it("times out long-running match source calls and respects the gate", async () => {
    vi.useFakeTimers();
    mockedInvoke.mockReturnValue(new Promise(() => {}));
    const pending = sportsMatchSources("abc123");
    const expectation = expect(pending).rejects.toMatchObject({
      kind: "timeout",
    });
    await vi.advanceTimersByTimeAsync(SPORTS_MATCH_SOURCES_TIMEOUT_MS + 1);
    await expectation;
    vi.useRealTimers();

    vi.clearAllMocks();
    setHhpandaGateEnabled(false);
    await expect(sportsMatchSources("abc123")).rejects.toMatchObject({
      kind: "gate_disabled",
    });
    expect(mockedInvoke).not.toHaveBeenCalled();
  });

  it("probes health with matchId only and validates the response", async () => {
    mockedInvoke.mockResolvedValue({
      state: "orange",
      reason: "slow_segment",
      checkedAt: "2026-12-30T00:00:00Z",
    });
    const health = await sportsProbeHealth("abc123");
    expect(mockedInvoke).toHaveBeenCalledWith(SPORTS_PROBE_HEALTH_COMMAND, {
      matchId: "abc123",
    });
    expect(health).toEqual({
      state: "orange",
      reason: "slow_segment",
      checkedAt: "2026-12-30T00:00:00Z",
    });

    mockedInvoke.mockResolvedValue({
      state: "purple",
      reason: "x",
      checkedAt: "y",
    });
    await expect(sportsProbeHealth("abc123")).rejects.toMatchObject({
      kind: "parse",
    });
    await expect(sportsProbeHealth("  ")).rejects.toMatchObject({
      kind: "parse",
    });
  });

  it("normalizes optional per-team identity fields and drops invalid ones", async () => {
    mockedInvoke.mockResolvedValue({
      matches: [
        {
          ...RAW_MATCH,
          homeTeamId: "388",
          homeTeamAbbr: "COV",
          homeTeamLogoId: "sl_coventry_388_0001",
          homeTeamKind: "club",
          awayTeamId: " 337 ",
          awayTeamAbbr: "BRE",
          awayTeamLogoId: "sl_brentford_337_0001",
          awayTeamKind: "national",
        },
        {
          ...RAW_MATCH,
          id: "bad-fields",
          homeTeamId: 123,
          homeTeamAbbr: "   ",
          homeTeamLogoId: "javascript:alert(1)",
          homeTeamKind: "alien",
          awayTeamLogoId: "https://insecure.example/logo.png",
          awayTeamKind: "club",
          awayTeamId: "",
          awayTeamAbbr: 42,
        },
        {
          ...RAW_MATCH,
          id: "old-cache",
        },
      ],
      sourcesOk: ["espn"],
      sourcesFailed: [],
    });
    const result = await sportsListMatches();
    expect(result.matches[0]).toMatchObject({
      homeTeamId: "388",
      homeTeamAbbr: "COV",
      homeTeamLogoId: "sl_coventry_388_0001",
      homeTeamKind: "club",
      awayTeamId: "337",
      awayTeamAbbr: "BRE",
      awayTeamLogoId: "sl_brentford_337_0001",
      awayTeamKind: "national",
    });
    const bad = result.matches[1];
    expect(bad?.homeTeamId).toBeUndefined();
    expect(bad?.homeTeamAbbr).toBeUndefined();
    expect(bad?.homeTeamLogoId).toBeUndefined();
    expect(bad?.homeTeamKind).toBeUndefined();
    expect(bad?.awayTeamId).toBeUndefined();
    expect(bad?.awayTeamAbbr).toBeUndefined();
    expect(bad?.awayTeamLogoId).toBeUndefined();
    expect(bad?.awayTeamKind).toBe("club");
    const legacy = result.matches[2];
    expect(legacy?.homeTeamLogoId).toBeUndefined();
    expect(legacy?.awayTeamLogoId).toBeUndefined();
    expect(legacy?.homeTeamKind).toBeUndefined();
  });
});
