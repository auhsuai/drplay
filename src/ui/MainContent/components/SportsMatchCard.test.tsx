// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import type { SportsFixtureRow } from "../../../db/types";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, options?: Record<string, string>) =>
      options !== undefined
        ? `${key}:${Object.values(options).join("|")}`
        : key,
  }),
}));
vi.mock("i18next", () => ({
  default: {
    t: (key: string, options?: Record<string, string>) =>
      options !== undefined
        ? `${key}:${Object.values(options).join("|")}`
        : key,
  },
}));
vi.mock("../../../utils/simpleToast", () => ({ showInfoToast: vi.fn() }));
vi.mock("flag-icons/css/flag-icons.min.css", () => ({}));

import { showInfoToast } from "../../../utils/simpleToast";
import { SPORTS_SORT_KEY } from "../../../utils/storageKeys";
import { __resetSportsNotificationForTests } from "../../../utils/sportsNotification";
import { setHhpandaGateEnabled } from "../../../utils/hhpandaGate";
import { formatSportsLocalDateTime } from "../../../utils/sportsFormat";
import { sportsLogoUrl } from "../../../utils/sportsSources";
import { SportsMatchCard } from "./SportsMatchCard";

const NOW = new Date(2027, 0, 1, 12, 0, 0).getTime();
const KICKOFF_FAR = new Date(2027, 0, 2, 3, 0, 0).getTime();
const mockedToast = vi.mocked(showInfoToast);

function row(overrides: Partial<SportsFixtureRow> = {}): SportsFixtureRow {
  return {
    accountId: "me@example.com",
    id: "m1",
    kickoff: KICKOFF_FAR,
    leagueKey: "epl",
    leagueName: "Premier League",
    countryCode: "gb-eng",
    competitionType: "league",
    homeTeam: "Real Madrid",
    awayTeam: "Arsenal",
    title: "Real Madrid vs Arsenal",
    kickoffUtc: new Date(KICKOFF_FAR).toISOString(),
    status: "upcoming",
    sources: ["espn"],
    updatedAt: 1,
    ...overrides,
  };
}

beforeEach(() => {
  localStorage.clear();
  setHhpandaGateEnabled(true);
  __resetSportsNotificationForTests();
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  vi.clearAllMocks();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  localStorage.clear();
  __resetSportsNotificationForTests();
  expect(localStorage.getItem(SPORTS_SORT_KEY)).toBeNull();
});

describe("SportsMatchCard countdown/time", () => {
  it("shows localized date/time > 12h away, inline team fallbacks and the league, no score", () => {
    render(<SportsMatchCard match={row()} />);
    const time = screen.getByTestId("sports-time");
    expect(time.textContent).toBe("02/01/2027 · 03:00");
    expect(time.className).not.toContain("text-brand-primary");
    expect(time.getAttribute("data-kind")).toBe("date");
    // Team visuals now live inline before each name; the shared competition
    // flag/icon tile is no longer rendered.
    expect(screen.queryByTestId("sports-flag")).toBeNull();
    expect(screen.queryByTestId("sports-competition-tile")).toBeNull();
    const fallbacks = screen.getAllByTestId("sports-team-badge-fallback");
    expect(fallbacks.map((f) => f.getAttribute("aria-label"))).toEqual([
      "Real Madrid",
      "Arsenal",
    ]);
    const title = screen.getByTestId("sports-title");
    expect(title.textContent).toBe("Real Madrid vs Arsenal");
    // Card reserves 20px on the right (pr-5) so the Time column is not flush
    // against the card edge, and its value stays right-aligned in its track.
    const card = screen.getByTestId("sports-match-card");
    expect(card.className).toContain("pr-5");
    expect(time.className).toContain("text-right");
    expect(screen.getByTestId("sports-league").textContent).toBe(
      "Premier League",
    );
    expect(screen.queryByTestId("sports-score")).toBeNull();
    expect(screen.queryByText(/0\s*-\s*0/)).toBeNull();
    expect(screen.queryByTestId("sports-led")).toBeNull();
  });

  it("shows a HH:MM:SS countdown < 12h that ticks every second", () => {
    const kickoff = NOW + 5 * 3_600_000 + 23 * 60_000 + 41 * 1000;
    render(<SportsMatchCard match={row({ kickoff })} />);
    const time = screen.getByTestId("sports-time");
    expect(time.getAttribute("data-kind")).toBe("countdown");
    expect(time.textContent).toBe("sports.countdown:05:23:41");
    expect(time.className).not.toContain("text-brand-primary");

    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(screen.getByTestId("sports-time").textContent).toBe(
      "sports.countdown:05:23:40",
    );
  });

  it("switches to the brand blue token inside 60 minutes", () => {
    const kickoff = NOW + 30 * 60_000;
    render(<SportsMatchCard match={row({ kickoff })} />);
    const time = screen.getByTestId("sports-time");
    expect(time.className).toContain("text-brand-primary");
    expect(time.getAttribute("data-soon")).toBe("true");
    expect(screen.getByTestId("sports-led").getAttribute("data-led")).toBe(
      "red",
    );
  });

  it("far matches tick once per minute, never per second", () => {
    const spy = vi.spyOn(globalThis, "setInterval");
    render(<SportsMatchCard match={row({ kickoff: NOW + 48 * 3_600_000 })} />);
    const delays = spy.mock.calls.map((call) => call[1]);
    expect(delays).toContain(60_000);
    expect(delays).not.toContain(1_000);
    const before = screen.getByTestId("sports-time").textContent;
    act(() => {
      vi.advanceTimersByTime(5_000);
    });
    expect(screen.getByTestId("sports-time").textContent).toBe(before);
    spy.mockRestore();
  });

  it("near matches tick every second", () => {
    const spy = vi.spyOn(globalThis, "setInterval");
    render(<SportsMatchCard match={row({ kickoff: NOW + 2 * 3_600_000 })} />);
    const delays = spy.mock.calls.map((call) => call[1]);
    expect(delays).toContain(1_000);
    spy.mockRestore();
  });

  it("never shows a negative countdown: waiting-to-start + red LED after kickoff", () => {
    const kickoff = NOW - 5 * 60_000;
    render(<SportsMatchCard match={row({ kickoff })} />);
    const time = screen.getByTestId("sports-time");
    expect(time.getAttribute("data-kind")).toBe("waiting");
    expect(time.textContent).toBe("sports.status.waiting");
    expect(time.textContent).not.toContain("-");
    expect(screen.getByTestId("sports-status-label").textContent).toBe(
      "sports.status.waiting",
    );
    expect(screen.getByTestId("sports-led").getAttribute("data-led")).toBe(
      "red",
    );
  });
});

describe("SportsMatchCard score/metadata", () => {
  it("shows live score + clock and the probed LED state", () => {
    render(
      <SportsMatchCard
        match={row({
          status: "live",
          scoreHome: 2,
          scoreAway: 1,
          clock: "67'",
          health: "green",
          healthReason: "ok",
        })}
      />,
    );
    expect(screen.getByTestId("sports-home-team").textContent).toBe(
      "Real Madrid",
    );
    expect(screen.getByTestId("sports-away-team").textContent).toBe("Arsenal");
    expect(screen.getByTestId("sports-score").textContent).toBe("2 - 1");
    expect(screen.getByTestId("sports-score-stage").textContent).toBe("67'");
    const led = screen.getByTestId("sports-led");
    expect(led.getAttribute("data-led")).toBe("green");
    expect(led.getAttribute("aria-label")).toBe("sports.led.green");
    expect(led.className).toContain("absolute");
    expect(led.className).toMatch(/right-/);
    expect(led.className).toMatch(/top-/);
  });

  it("defaults live LED to red and shows orange when probed orange", () => {
    const { rerender } = render(
      <SportsMatchCard
        match={row({ status: "live", scoreHome: 1, scoreAway: 0 })}
      />,
    );
    expect(screen.getByTestId("sports-led").getAttribute("data-led")).toBe(
      "red",
    );
    rerender(
      <SportsMatchCard
        match={row({
          status: "live",
          scoreHome: 1,
          scoreAway: 0,
          health: "orange",
        })}
      />,
    );
    expect(screen.getByTestId("sports-led").getAttribute("data-led")).toBe(
      "orange",
    );
    expect(screen.getByTestId("sports-led").getAttribute("aria-label")).toBe(
      "sports.led.orange",
    );
  });

  it("calls onOpen on click and Enter/Space activation (opens match detail)", () => {
    const onOpen = vi.fn();
    render(<SportsMatchCard match={row({ status: "live" })} onOpen={onOpen} />);
    const card = screen.getByTestId("sports-match-card");
    fireEvent.click(card);
    expect(onOpen).toHaveBeenCalledTimes(1);
    fireEvent.keyDown(card, { key: "Enter" });
    fireEvent.keyDown(card, { key: " " });
    expect(onOpen).toHaveBeenCalledTimes(3);
  });

  it("shows HT + half-time metadata and notifies once when clicked during half-time", () => {
    const halftime = row({
      status: "halftime",
      scoreHome: 1,
      scoreAway: 0,
      health: "green",
    });
    render(<SportsMatchCard match={halftime} />);
    expect(screen.getByTestId("sports-score-stage").textContent).toBe("HT");
    expect(screen.getByTestId("sports-score").textContent).toBe("1 - 0");
    expect(screen.getByTestId("sports-status-label").textContent).toBe(
      "sports.status.halftime",
    );
    fireEvent.click(screen.getByTestId("sports-match-card"));
    expect(mockedToast).toHaveBeenCalledWith(
      "sports.halftime_enter:Real Madrid|Arsenal",
    );
    fireEvent.click(screen.getByTestId("sports-match-card"));
    expect(mockedToast).toHaveBeenCalledTimes(1);
  });

  it("shows FT + finished state for finished matches, no metadata row when no headline, and no LED", () => {
    render(
      <SportsMatchCard
        match={row({
          status: "finished",
          scoreHome: 3,
          scoreAway: 2,
          health: "green",
        })}
      />,
    );
    expect(screen.getByTestId("sports-score-stage").textContent).toBe("FT");
    expect(screen.getByTestId("sports-score").textContent).toBe("3 - 2");
    expect(screen.queryByTestId("sports-status-label")).toBeNull();
    expect(screen.queryByTestId("sports-meta")).toBeNull();
    const card = screen.getByTestId("sports-match-card");
    expect(card.textContent).not.toContain("Finished");
    expect(card.textContent).not.toContain("Kết thúc");
    expect(card.textContent).not.toContain("sports.status.finished");
    const time = screen.getByTestId("sports-time");
    expect(time.getAttribute("data-kind")).toBe("finished");
    expect(time.textContent).toBe("FT");
    expect(screen.queryByTestId("sports-led")).toBeNull();
    expect(screen.queryByText("sports.status.waiting")).toBeNull();
  });

  it("shows only the headline in the metadata row for a finished match with a headline", () => {
    const headline =
      "Leeds thrash Hull to go fourth as Calvert-Lewin scores again";
    render(
      <SportsMatchCard
        match={row({
          status: "finished",
          scoreHome: 0,
          scoreAway: 5,
          headline,
        })}
      />,
    );
    expect(screen.getByTestId("sports-meta")).toBeInTheDocument();
    expect(screen.queryByTestId("sports-status-label")).toBeNull();
    expect(screen.getByTestId("sports-headline").textContent).toBe(headline);
    const card = screen.getByTestId("sports-match-card");
    expect(card.textContent).not.toContain("Finished");
    expect(card.textContent).not.toContain("Kết thúc");
    expect(card.textContent).not.toContain("sports.status.finished");
    expect(screen.getByTestId("sports-score-stage").textContent).toBe("FT");
    const time = screen.getByTestId("sports-time");
    expect(time.getAttribute("data-kind")).toBe("finished");
    expect(time.textContent).toBe("FT");
  });

  it("renders the three real finished EPL matches with scores (including 0-0)", () => {
    const finished = [
      {
        id: "b16dc9fb716c9643",
        homeTeam: "Hull City",
        awayTeam: "Leeds United",
        scoreHome: 0,
        scoreAway: 5,
        expected: "0 - 5",
        headline:
          "Leeds thrash Hull to go fourth as Calvert-Lewin scores again",
      },
      {
        id: "98ade479f5df72b7",
        homeTeam: "Tottenham Hotspur",
        awayTeam: "Brighton & Hove Albion",
        scoreHome: 1,
        scoreAway: 1,
        expected: "1 - 1",
        headline: "Spurs held by Brighton in entertaining draw",
      },
      {
        id: "706c056d38d1f9a5",
        homeTeam: "Everton",
        awayTeam: "Manchester City",
        scoreHome: 0,
        scoreAway: 0,
        expected: "0 - 0",
        headline: "Everton hold Manchester City to goalless draw",
      },
    ];
    for (const item of finished) {
      const { unmount } = render(
        <SportsMatchCard
          match={row({
            id: item.id,
            status: "finished",
            homeTeam: item.homeTeam,
            awayTeam: item.awayTeam,
            title: `${item.homeTeam} vs ${item.awayTeam}`,
            kickoff: Date.parse("2026-12-29T19:30:00Z"),
            kickoffUtc: "2026-12-29T19:30:00Z",
            scoreHome: item.scoreHome,
            scoreAway: item.scoreAway,
            finishedAt: Date.parse("2026-12-30T03:51:00Z"),
            headline: item.headline,
          })}
        />,
      );
      expect(screen.getByTestId("sports-home-team").textContent).toBe(
        item.homeTeam,
      );
      expect(screen.getByTestId("sports-away-team").textContent).toBe(
        item.awayTeam,
      );
      expect(screen.getByTestId("sports-score").textContent).toBe(
        item.expected,
      );
      expect(screen.getByTestId("sports-score-stage").textContent).toBe("FT");
      expect(screen.queryByTestId("sports-status-label")).toBeNull();
      expect(screen.getByTestId("sports-headline").textContent).toBe(
        item.headline,
      );
      const card = screen.getByTestId("sports-match-card");
      expect(card.textContent).not.toContain("Finished");
      expect(card.textContent).not.toContain("Kết thúc");
      const time = screen.getByTestId("sports-time");
      expect(time.getAttribute("data-kind")).toBe("finished");
      expect(time.textContent).toBe("FT");
      expect(screen.queryByTestId("sports-led")).toBeNull();
      expect(screen.queryByText(/Waiting to start/)).toBeNull();
      expect(screen.queryByText("sports.status.waiting")).toBeNull();
      unmount();
    }
  });

  it("keeps upcoming Coventry City showing its local date/time and no score", () => {
    vi.setSystemTime(new Date("2026-12-30T03:51:00Z"));
    const kickoff = Date.parse("2026-12-30T19:30:00Z");
    render(
      <SportsMatchCard
        match={row({
          id: "de56648ff37f9849",
          status: "upcoming",
          homeTeam: "Coventry City",
          awayTeam: "Brentford",
          title: "Coventry City vs Brentford",
          kickoff,
          kickoffUtc: "2026-12-30T19:30:00Z",
        })}
      />,
    );
    const time = screen.getByTestId("sports-time");
    expect(time.getAttribute("data-kind")).toBe("date");
    expect(time.textContent).toBe(formatSportsLocalDateTime(kickoff));
    expect(screen.queryByTestId("sports-score")).toBeNull();
    expect(screen.queryByTestId("sports-status-label")).toBeNull();
    expect(screen.queryByTestId("sports-led")).toBeNull();
    expect(screen.queryByTestId("sports-score-stage")).toBeNull();
  });

  it("shows penalty tally in parentheses and live shootout metadata", () => {
    render(
      <SportsMatchCard
        match={row({
          status: "live",
          phase: "penalties",
          scoreHome: 1,
          scoreAway: 1,
          penaltyHome: 5,
          penaltyAway: 4,
        })}
      />,
    );
    expect(screen.getByTestId("sports-score").textContent).toBe("1(5) - 1(4)");
    expect(screen.getByTestId("sports-status-label").textContent).toBe(
      "sports.status.penalties",
    );
  });

  it("shows the headline only when present and never formats extra time/aggregate", () => {
    const { rerender } = render(
      <SportsMatchCard
        match={row({
          status: "live",
          scoreHome: 1,
          scoreAway: 1,
          headline: "Late equaliser",
        })}
      />,
    );
    expect(screen.getByTestId("sports-headline").textContent).toBe(
      "Late equaliser",
    );

    rerender(
      <SportsMatchCard
        match={row({
          status: "live",
          phase: "extra_time",
          scoreHome: 1,
          scoreAway: 1,
          aggregateHome: 3,
          aggregateAway: 2,
          legLabel: "2nd Leg",
          headline: undefined,
        })}
      />,
    );
    expect(screen.queryByTestId("sports-headline")).toBeNull();
    const card = screen.getByTestId("sports-match-card");
    expect(card.textContent).not.toContain("2nd Leg");
    expect(card.textContent).not.toContain("agg");
    expect(screen.getByTestId("sports-score").textContent).toBe("1 - 1");
  });

  it("never renders a shared competition icon/flag tile for international competitions", () => {
    render(
      <SportsMatchCard
        match={row({
          countryCode: undefined,
          competitionKey: "ucl",
          competitionType: "ucl",
          leagueName: "Champions League",
        })}
      />,
    );
    expect(screen.queryByTestId("sports-flag")).toBeNull();
    expect(screen.queryByTestId("sports-competition-index-ucl")).toBeNull();
    expect(screen.queryByTestId("sports-competition-icon-ucl")).toBeNull();
    expect(screen.queryByTestId("sports-competition-tile")).toBeNull();
    expect(screen.getAllByTestId("sports-team-badge-fallback")).toHaveLength(2);
  });

  it("never uses a league flag as a team badge for La Liga rows without team logos", () => {
    render(
      <SportsMatchCard
        match={row({
          countryCode: "es",
          leagueKey: "laliga",
          leagueName: "La Liga",
        })}
      />,
    );
    expect(screen.queryByTestId("sports-flag")).toBeNull();
    expect(screen.queryByTestId("sports-competition-tile")).toBeNull();
    const fallbacks = screen.getAllByTestId("sports-team-badge-fallback");
    expect(fallbacks.map((f) => f.getAttribute("aria-label"))).toEqual([
      "Real Madrid",
      "Arsenal",
    ]);
  });
});

function logoId(kind: "soccer" | "countries", id: string): string {
  return `sl_${kind}_${id}_team`;
}

function clubIdentity(
  overrides: Partial<SportsFixtureRow> = {},
): SportsFixtureRow {
  return row({
    homeTeam: "Coventry City",
    awayTeam: "Brentford",
    title: "Coventry City vs Brentford",
    homeTeamId: "388",
    homeTeamAbbr: "COV",
    homeTeamLogoId: logoId("soccer", "388"),
    homeTeamKind: "club",
    awayTeamId: "337",
    awayTeamAbbr: "BRE",
    awayTeamLogoId: logoId("soccer", "337"),
    awayTeamKind: "club",
    ...overrides,
  });
}

const BADGE_FORBIDDEN_CLASS = /\b(bg-|rounded-full|ring-|shadow-|border)/;

function assertNoBadgeChrome(element: HTMLElement | null): void {
  expect(element).not.toBeNull();
  const className = element?.className ?? "";
  expect(className).not.toMatch(BADGE_FORBIDDEN_CLASS);
  expect(element?.getAttribute("style")).toBeNull();
}

function assertHomeThenAway(order: ("home" | "away")[]): void {
  const homeGroup = screen.getByTestId("sports-home-team-group");
  const awayGroup = screen.getByTestId("sports-away-team-group");
  const homeBadge = homeGroup.querySelector(
    '[data-testid="sports-team-badge"], [data-testid="sports-team-badge-fallback"]',
  );
  const awayBadge = awayGroup.querySelector(
    '[data-testid="sports-team-badge"], [data-testid="sports-team-badge-fallback"]',
  );
  expect(homeBadge?.getAttribute("data-side")).toBe("home");
  expect(awayBadge?.getAttribute("data-side")).toBe("away");
  const homeName = screen.getByTestId("sports-home-team");
  const awayName = screen.getByTestId("sports-away-team");
  // Badge is the first child of the same group, right before the team name.
  expect(homeGroup.firstElementChild).toBe(homeBadge);
  expect(homeBadge?.nextElementSibling).toBe(homeName);
  expect(awayGroup.firstElementChild).toBe(awayBadge);
  expect(awayBadge?.nextElementSibling).toBe(awayName);
  expect(homeGroup.contains(homeName)).toBe(true);
  expect(awayGroup.contains(awayName)).toBe(true);
  expect(
    homeGroup.compareDocumentPosition(awayGroup) &
      Node.DOCUMENT_POSITION_FOLLOWING,
  ).toBeTruthy();
  expect(order).toEqual(["home", "away"]);
}

describe("SportsMatchCard inline team badges/flags", () => {
  it("places Coventry's badge before Coventry and Brentford's badge before Brentford (home -> away)", () => {
    render(<SportsMatchCard match={clubIdentity()} />);
    assertHomeThenAway(["home", "away"]);
    const badges = screen.getAllByTestId("sports-team-badge");
    expect(badges).toHaveLength(2);
    expect(badges[0]?.getAttribute("src")).toBe(
      sportsLogoUrl(logoId("soccer", "388")),
    );
    expect(badges[0]?.getAttribute("alt")).toBe("Coventry City");
    expect(badges[0]?.getAttribute("title")).toBe("Coventry City");
    expect(badges[0]?.getAttribute("data-team-kind")).toBe("club");
    expect(badges[1]?.getAttribute("src")).toBe(
      sportsLogoUrl(logoId("soccer", "337")),
    );
    expect(badges[1]?.getAttribute("alt")).toBe("Brentford");
    expect(badges[1]?.getAttribute("title")).toBe("Brentford");
    expect(badges[1]?.getAttribute("data-team-kind")).toBe("club");
    for (const badge of badges) {
      expect(badge.getAttribute("loading")).toBe("lazy");
      expect(badge.getAttribute("decoding")).toBe("async");
      expect(badge.className).toContain("object-contain");
      expect(badge.className).toContain("shrink-0");
      assertNoBadgeChrome(badge);
    }
    // Title reads naturally as "Home vs Away" and there is no leading tile.
    expect(screen.getByTestId("sports-title").textContent).toBe(
      "Coventry City vs Brentford",
    );
    expect(screen.queryByTestId("sports-competition-tile")).toBeNull();
    expect(screen.queryByTestId("sports-flag")).toBeNull();
    // Groups/names follow the existing truncation pattern; gaps use gap-1/1.5.
    expect(screen.getByTestId("sports-home-team-group").className).toContain(
      "min-w-0",
    );
    expect(screen.getByTestId("sports-home-team-group").className).toContain(
      "gap-1",
    );
    expect(screen.getByTestId("sports-home-team").className).toContain(
      "truncate",
    );
    expect(screen.getByTestId("sports-home-team").className).toContain(
      "min-w-0",
    );
    expect(screen.getByTestId("sports-away-team").className).toContain(
      "truncate",
    );
    expect(screen.getByTestId("sports-away-team").className).toContain(
      "min-w-0",
    );
    expect(screen.getByTestId("sports-time").className).toContain(
      "whitespace-nowrap",
    );
    expect(screen.getByTestId("sports-league").className).toContain("truncate");
  });

  it("uses inline badges for the other upcoming EPL and Serie A fixtures", () => {
    const cases: Array<{
      home: string;
      away: string;
      homeId: string;
      awayId: string;
    }> = [
      {
        home: "Crystal Palace",
        away: "AFC Bournemouth",
        homeId: "384",
        awayId: "349",
      },
      { home: "Fulham", away: "Arsenal", homeId: "370", awayId: "359" },
      {
        home: "Manchester United",
        away: "Sunderland",
        homeId: "360",
        awayId: "366",
      },
      {
        home: "Newcastle United",
        away: "Nottingham Forest",
        homeId: "361",
        awayId: "393",
      },
      { home: "Aston Villa", away: "Liverpool", homeId: "362", awayId: "364" },
      { home: "Ipswich Town", away: "Chelsea", homeId: "373", awayId: "363" },
      { home: "Leeds United", away: "Everton", homeId: "357", awayId: "368" },
      { home: "Cagliari", away: "Genoa", homeId: "2925", awayId: "3263" },
    ];
    for (const item of cases) {
      const { unmount } = render(
        <SportsMatchCard
          match={row({
            leagueKey: "epl",
            leagueName: "Premier League",
            homeTeam: item.home,
            awayTeam: item.away,
            title: `${item.home} vs ${item.away}`,
            homeTeamId: item.homeId,
            homeTeamLogoId: logoId("soccer", item.homeId),
            homeTeamKind: "club",
            awayTeamId: item.awayId,
            awayTeamLogoId: logoId("soccer", item.awayId),
            awayTeamKind: "club",
          })}
        />,
      );
      assertHomeThenAway(["home", "away"]);
      const badges = screen.getAllByTestId("sports-team-badge");
      expect(badges.map((b) => b.getAttribute("alt"))).toEqual([
        item.home,
        item.away,
      ]);
      expect(badges.map((b) => b.getAttribute("src"))).toEqual([
        sportsLogoUrl(logoId("soccer", item.homeId)),
        sportsLogoUrl(logoId("soccer", item.awayId)),
      ]);
      expect(screen.getByTestId("sports-title").textContent).toBe(
        `${item.home} vs ${item.away}`,
      );
      expect(screen.queryByTestId("sports-competition-tile")).toBeNull();
      unmount();
    }
  });

  it("keeps Hull 0-5 Leeds finished layout: badge before each name, score, FT and headline", () => {
    render(
      <SportsMatchCard
        match={clubIdentity({
          id: "b16dc9fb716c9643",
          status: "finished",
          homeTeam: "Hull City",
          awayTeam: "Leeds United",
          title: "Hull City vs Leeds United",
          homeTeamId: "306",
          homeTeamAbbr: "HUL",
          homeTeamLogoId: logoId("soccer", "306"),
          awayTeamId: "357",
          awayTeamAbbr: "LEE",
          awayTeamLogoId: logoId("soccer", "357"),
          scoreHome: 0,
          scoreAway: 5,
          headline:
            "Leeds thrash Hull to go fourth as Calvert-Lewin scores again",
        })}
      />,
    );
    assertHomeThenAway(["home", "away"]);
    const badges = screen.getAllByTestId("sports-team-badge");
    expect(badges.map((b) => b.getAttribute("alt"))).toEqual([
      "Hull City",
      "Leeds United",
    ]);
    expect(screen.getByTestId("sports-score").textContent).toBe("0 - 5");
    expect(screen.getByTestId("sports-score-stage").textContent).toBe("FT");
    expect(screen.getByTestId("sports-score-stage").className).toContain(
      "shrink-0",
    );
    expect(screen.getByTestId("sports-score").className).toContain("shrink-0");
    expect(screen.getByTestId("sports-headline").textContent).toContain(
      "Leeds thrash Hull",
    );
    const card = screen.getByTestId("sports-match-card");
    expect(card.textContent).not.toContain("Finished");
    expect(card.textContent).not.toContain("Kết thúc");
    expect(screen.queryByTestId("sports-flag")).toBeNull();
    expect(screen.queryByTestId("sports-competition-tile")).toBeNull();
    // Score order in the title line: home name -> score -> away name -> FT.
    const title = screen.getByTestId("sports-match-card").querySelector("h3");
    expect(title?.textContent).toBe("Hull City0 - 5Leeds UnitedFT");
  });

  it("renders national-team flags inline before each national team name", () => {
    render(
      <SportsMatchCard
        match={row({
          homeTeam: "Suriname",
          awayTeam: "Eswatini",
          title: "Suriname vs Eswatini",
          leagueKey: "intl_friendly",
          leagueName: "International Friendly",
          homeTeamId: "2664",
          homeTeamAbbr: "SUR",
          homeTeamLogoId: logoId("countries", "sur"),
          homeTeamKind: "national",
          awayTeamId: "6686",
          awayTeamAbbr: "SWZ",
          awayTeamLogoId: logoId("countries", "swz"),
          awayTeamKind: "national",
        })}
      />,
    );
    assertHomeThenAway(["home", "away"]);
    const badges = screen.getAllByTestId("sports-team-badge");
    expect(badges.map((b) => b.getAttribute("alt"))).toEqual([
      "Suriname",
      "Eswatini",
    ]);
    expect(badges.map((b) => b.getAttribute("src"))).toEqual([
      sportsLogoUrl(logoId("countries", "sur")),
      sportsLogoUrl(logoId("countries", "swz")),
    ]);
    expect(badges.map((b) => b.getAttribute("data-team-kind"))).toEqual([
      "national",
      "national",
    ]);
    expect(screen.getByTestId("sports-title").textContent).toBe(
      "Suriname vs Eswatini",
    );
    expect(screen.queryByTestId("sports-flag")).toBeNull();
    expect(screen.queryByTestId("sports-competition-tile")).toBeNull();
  });

  it("classifies each team independently for mixed national vs club matches", () => {
    render(
      <SportsMatchCard
        match={row({
          homeTeam: "Romania",
          awayTeam: "Coventry City",
          title: "Romania vs Coventry City",
          homeTeamLogoId: logoId("countries", "rom"),
          homeTeamKind: "national",
          awayTeamLogoId: logoId("soccer", "388"),
          awayTeamKind: "club",
        })}
      />,
    );
    assertHomeThenAway(["home", "away"]);
    const badges = screen.getAllByTestId("sports-team-badge");
    expect(badges.map((b) => b.getAttribute("data-team-kind"))).toEqual([
      "national",
      "club",
    ]);
  });

  it("shows a neutral, background-free fallback before the team whose logo is missing", () => {
    render(
      <SportsMatchCard
        match={clubIdentity({
          awayTeam: "Brentford",
          awayTeamLogoId: undefined,
          awayTeamKind: undefined,
        })}
      />,
    );
    assertHomeThenAway(["home", "away"]);
    expect(screen.getAllByTestId("sports-team-badge")).toHaveLength(1);
    expect(screen.getByTestId("sports-team-badge").getAttribute("alt")).toBe(
      "Coventry City",
    );
    const fallback = screen.getByTestId("sports-team-badge-fallback");
    expect(fallback.getAttribute("data-side")).toBe("away");
    expect(fallback.getAttribute("role")).toBe("img");
    expect(fallback.getAttribute("aria-label")).toBe("Brentford");
    expect(fallback.getAttribute("title")).toBe("Brentford");
    // Same w-6 h-6 box as the image so the name does not jump; no background.
    expect(fallback.className).toContain("w-6");
    expect(fallback.className).toContain("h-6");
    expect(fallback.className).toContain("shrink-0");
    assertNoBadgeChrome(fallback);
    expect(fallback.parentElement?.className).not.toMatch(
      BADGE_FORBIDDEN_CLASS,
    );
    expect(screen.queryByAltText("Brentford")).toBeNull();
    expect(screen.queryByTestId("sports-competition-tile")).toBeNull();
  });

  it("replaces a broken badge inline with the fallback without duplicating the other badge", () => {
    render(<SportsMatchCard match={clubIdentity()} />);
    const badges = screen.getAllByTestId("sports-team-badge");
    const homeBadge = badges[0];
    expect(homeBadge).toBeDefined();
    if (homeBadge !== undefined) fireEvent.error(homeBadge);
    expect(screen.getAllByTestId("sports-team-badge")).toHaveLength(1);
    expect(screen.getByTestId("sports-team-badge").getAttribute("alt")).toBe(
      "Brentford",
    );
    assertHomeThenAway(["home", "away"]);
    const fallbacks = screen.getAllByTestId("sports-team-badge-fallback");
    expect(fallbacks).toHaveLength(1);
    expect(fallbacks[0]?.getAttribute("data-side")).toBe("home");
    expect(fallbacks[0]?.getAttribute("aria-label")).toBe("Coventry City");
    assertNoBadgeChrome(fallbacks[0] ?? null);
    expect(screen.queryByTestId("sports-competition-tile")).toBeNull();
  });

  it("renders two background-free inline fallbacks when both teams lack logos", () => {
    render(
      <SportsMatchCard
        match={clubIdentity({
          homeTeamLogoId: undefined,
          awayTeamLogoId: undefined,
          homeTeamKind: undefined,
          awayTeamKind: "national",
        })}
      />,
    );
    assertHomeThenAway(["home", "away"]);
    expect(screen.queryAllByTestId("sports-team-badge")).toHaveLength(0);
    const fallbacks = screen.getAllByTestId("sports-team-badge-fallback");
    expect(fallbacks.map((f) => f.getAttribute("data-side"))).toEqual([
      "home",
      "away",
    ]);
    expect(fallbacks.map((f) => f.getAttribute("aria-label"))).toEqual([
      "Coventry City",
      "Brentford",
    ]);
    expect(fallbacks.map((f) => f.getAttribute("data-team-kind"))).toEqual([
      "unknown",
      "national",
    ]);
    for (const fallback of fallbacks) {
      assertNoBadgeChrome(fallback);
      expect(fallback.className).toContain("w-6");
      expect(fallback.className).toContain("h-6");
    }
    expect(screen.queryByTestId("sports-flag")).toBeNull();
    expect(screen.queryByTestId("sports-competition-tile")).toBeNull();
  });

  it("renders two neutral inline fallbacks for legacy rows with no team identity at all", () => {
    render(<SportsMatchCard match={row()} />);
    assertHomeThenAway(["home", "away"]);
    expect(screen.queryByTestId("sports-flag")).toBeNull();
    expect(screen.queryByTestId("sports-competition-tile")).toBeNull();
    expect(screen.queryAllByTestId("sports-team-badge")).toHaveLength(0);
    expect(screen.getAllByTestId("sports-team-badge-fallback")).toHaveLength(2);
  });

  it("renders inline team visuals for every match status and keeps src stable across rerenders", () => {
    const cases: Array<Partial<SportsFixtureRow>> = [
      { status: "upcoming" },
      { status: "live", scoreHome: 1, scoreAway: 0, clock: "67'" },
      { status: "halftime", scoreHome: 1, scoreAway: 0 },
      { status: "finished", scoreHome: 0, scoreAway: 5 },
      {
        status: "live",
        phase: "penalties",
        scoreHome: 1,
        scoreAway: 1,
        penaltyHome: 5,
        penaltyAway: 4,
      },
    ];
    for (const overrides of cases) {
      const { rerender, unmount } = render(
        <SportsMatchCard match={clubIdentity(overrides)} />,
      );
      assertHomeThenAway(["home", "away"]);
      const before = screen.getAllByTestId("sports-team-badge");
      expect(before).toHaveLength(2);
      // A 60s refresh normally recreates the row object with identical logo URLs.
      rerender(<SportsMatchCard match={clubIdentity(overrides)} />);
      const after = screen.getAllByTestId("sports-team-badge");
      expect(after).toHaveLength(2);
      expect(after[0]).toBe(before[0]);
      expect(after[1]).toBe(before[1]);
      expect(after[0]?.getAttribute("src")).toBe(
        sportsLogoUrl(logoId("soccer", "388")),
      );
      expect(screen.queryByTestId("sports-competition-tile")).toBeNull();
      unmount();
    }
  });

  it("keeps long team names truncated inside their groups without pushing score/FT/time out", () => {
    render(
      <SportsMatchCard
        match={clubIdentity({
          status: "finished",
          homeTeam: "Wolverhampton Wanderers Football Club Academy Under 21",
          awayTeam: "Manchester United Football Club Academy Under 21",
          title:
            "Wolverhampton Wanderers Football Club Academy Under 21 vs Manchester United Football Club Academy Under 21",
          scoreHome: 2,
          scoreAway: 2,
          headline:
            "An extremely long headline that must stay truncated inside the meta line",
        })}
      />,
    );
    assertHomeThenAway(["home", "away"]);
    for (const id of [
      "sports-home-team",
      "sports-away-team",
      "sports-headline",
    ]) {
      const el = screen.getByTestId(id);
      expect(el.className).toContain("truncate");
      expect(el.className).toContain("min-w-0");
    }
    for (const id of [
      "sports-home-team-group",
      "sports-away-team-group",
      "sports-meta",
    ]) {
      expect(screen.getByTestId(id).className).toContain("min-w-0");
    }
    expect(screen.getByTestId("sports-score").className).toContain("shrink-0");
    expect(screen.getByTestId("sports-score-stage").className).toContain(
      "shrink-0",
    );
    expect(screen.getByTestId("sports-time").className).toContain(
      "whitespace-nowrap",
    );
    expect(screen.getByTestId("sports-league").className).toContain("truncate");
    expect(screen.getByTestId("sports-match-card").className).toContain("pr-5");
  });

  it("uses compact League (144px) and Time (128px) tracks and 24px Name clearance shared with the header", () => {
    render(<SportsMatchCard match={clubIdentity()} />);
    const league = screen.getByTestId("sports-league");
    const time = screen.getByTestId("sports-time");
    expect(league.className).toContain("w-[144px]");
    expect(league.className).toContain("shrink-0");
    expect(league.className).toContain("truncate");
    expect(time.className).toContain("w-[128px]");
    expect(time.className).toContain("shrink-0");
    expect(time.className).toContain("text-right");
    expect(time.className).toContain("whitespace-nowrap");
    const nameTrack = screen.getByTestId("sports-title").closest(".pr-2");
    expect(nameTrack).not.toBeNull();
    expect(nameTrack?.className).toContain("flex-1");
    expect(nameTrack?.className).toContain("min-w-0");
    const card = screen.getByTestId("sports-match-card");
    expect(card.className).toContain("gap-4");
  });

  it("keeps the standard 72px row height (p-3 24px + 48px content) for every status and meta state", () => {
    const cases: Array<Partial<SportsFixtureRow>> = [
      { status: "upcoming" },
      { status: "live", scoreHome: 1, scoreAway: 0, clock: "67'" },
      { status: "halftime", scoreHome: 1, scoreAway: 0 },
      { status: "finished", scoreHome: 0, scoreAway: 5 },
      {
        status: "live",
        scoreHome: 1,
        scoreAway: 1,
        headline: "Late equaliser",
      },
    ];
    for (const overrides of cases) {
      const { unmount } = render(
        <SportsMatchCard match={clubIdentity(overrides)} />,
      );
      const card = screen.getByTestId("sports-match-card");
      // Same height as the standard SongCard row: min-h-[72px] with p-3 (24px)
      // leaves 48px for content, vertically centered without growing past 72px.
      expect(card.className).toContain("min-h-[72px]");
      expect(card.className).toContain("p-3");
      expect(card.className).toContain("pr-5");
      expect(card.className).toContain("rounded-xl");
      expect(card.className).toContain("items-center");
      // No restored leading icon/flag track column on the left.
      expect(screen.queryByTestId("sports-flag")).toBeNull();
      expect(screen.queryByTestId("sports-competition-tile")).toBeNull();
      for (const child of Array.from(card.children)) {
        expect(child.className).not.toMatch(/\bw-12\b/);
        expect(child.className).not.toMatch(/\bh-12\b/);
      }
      for (const badge of screen.getAllByTestId("sports-team-badge")) {
        assertNoBadgeChrome(badge);
      }
      unmount();
    }
  });
});

describe("SportsMatchCard hover hitbox (stationary root, inner lift)", () => {
  it("root hitbox stays put; inner card carries the hover lift", () => {
    render(<SportsMatchCard match={row()} />);
    const inner = screen.getByTestId("sports-match-card");
    const root = inner.parentElement as HTMLElement;
    expect(root).not.toBeNull();
    expect(root.className).toContain("group");
    expect(root.className).not.toMatch(
      /(^|\s)(?:group-hover:|hover:)?-translate-y-1(\s|$)/,
    );
    expect(inner.className).toContain("group-hover:-translate-y-1");
    expect(inner.className).toContain("hover:shadow-md");
    expect(inner.className).toContain("active:scale-[0.98]");
    expect(inner.className).toContain("rounded-xl");
  });
});
