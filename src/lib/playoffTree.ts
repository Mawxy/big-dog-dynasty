import type { BracketFile, BracketGame, Matchups, Team, WeekOdds } from "./types";
import { PLAYOFF_TEAMS } from "./playoffMachine";
import { standingOrder } from "./playoffPicture";
import { normCdf } from "./stats";

/**
 * THE BRACKET WHILE IT IS BEING PLAYED (Max, 2026-12-22): "we should have a
 * schedule with a little playoff graphic".
 *
 * Two files should say who plays whom in a playoff week, and neither does on
 * the days a reader asks. `bracket.json` is written only once Sleeper marks a
 * playoff game decided, and `matchups.json`'s `schedule` has no pairing for a
 * playoff week until Sleeper draws it, a day or so after the last round ended.
 * Until then the League tab had a week and no games.
 *
 * But the pairings are not unknown. The seeds are the final table, the scores
 * are in the matchup rows, and the bracket rule is one line: byes for the best
 * seeds, then the best seed left plays the worst. That reseeding is how both
 * leagues have played since 2025 and Big Dog since 2024; before that the
 * bracket was fixed (4 v 5 always fed the 1 seed). The two differ only when
 * the 6 seed wins its first game. The round is worked out here, and anything
 * Sleeper HAS published beats the working-out.
 *
 * Pure, and free of React, so tests/playoffTree.test.ts can pin it.
 */

/** how many rounds a field takes: six teams fill an eight-slot bracket */
const roundsOf = (n: number) => Math.max(1, Math.ceil(Math.log2(n)));

/** a week is on file once any roster has a row for it; the pipeline writes a
 *  week only when all of it is final */
const scored = (mw: Matchups, wk: number) =>
  Object.values(mw.teams).some(l => l.some(e => e[0] === wk));

/** the playoff week to be played next: the first one not scored, once the
 *  regular season is. Null before the playoffs and after the final. */
export function playoffWeekOf(mw: Matchups | null | undefined, nPo = PLAYOFF_TEAMS): number | null {
  if (!mw) return null;
  const ps = mw.playoff_start;
  if (!scored(mw, ps - 1)) return null;
  for (let wk = ps; wk < ps + roundsOf(nPo); wk++) if (!scored(mw, wk)) return wk;
  return null;
}

type Pair = [number, number];

/** Sleeper's own pairing of these teams for the week, or null when it has not
 *  drawn one for all of them. Before a round is drawn the schedule can still
 *  hold the preseason's placeholder weeks, which pair teams across the whole
 *  league, so anything short of a full pairing among `among` is ignored. */
function drawn(mw: Matchups, file: BracketFile | null, r: number, wk: number, among: number[]): Pair[] | null {
  const want = new Set(among);
  const pick = (all: Pair[]) => {
    const got = all.filter(([a, b]) => want.has(a) && want.has(b));
    return got.length * 2 === among.length ? got : null;
  };
  const rows: Pair[] = [];
  for (const [rid, l] of Object.entries(mw.teams))
    for (const e of l) if (e[0] === wk && e[2] != null && Number(rid) < e[2]) rows.push([Number(rid), e[2]]);
  return pick((file?.winners ?? [])
    .filter(g => g.r === r && (g.p == null || g.p === 1) && g.t1 != null && g.t2 != null)
    .map(g => [g.t1!, g.t2!] as Pair))
    ?? pick(rows) ?? pick(mw.schedule?.[String(wk)] ?? []);
}

/**
 * A season's bracket: the file as written once a champion is in it, else the
 * tree as far as it is known, in the same shape. A side not known yet is
 * null. Null when there is no bracket to draw: the regular season is on.
 */
export function playoffBracket(
  teams: Team[] | null | undefined, mw: Matchups | null | undefined,
  file: BracketFile | null | undefined, nPo = PLAYOFF_TEAMS,
): BracketFile | null {
  if (file?.winners.some(g => g.p === 1 && g.w != null)) return file;
  if (!teams || !mw || teams.length < nPo || !scored(mw, mw.playoff_start - 1)) return file ?? null;
  const ps = mw.playoff_start, last = roundsOf(nPo);
  const order = standingOrder(teams).map(i => teams[i].roster_id);
  const seed = new Map(order.map((rid, i) => [rid, i + 1]));
  const bySeed = (a: number, b: number) => seed.get(a)! - seed.get(b)!;
  const ptsOf = (rid: number | null, wk: number) =>
    rid == null ? null : mw.teams[String(rid)]?.find(e => e[0] === wk)?.[1] ?? null;

  const make = (r: number, p: number | null, a: number | null, b: number | null): BracketGame => {
    const week = ps + r - 1;
    const x = ptsOf(a, week), y = ptsOf(b, week);
    const f = file?.winners.find(g => g.w != null && g.r === r
      && ((g.t1 === a && g.t2 === b) || (g.t1 === b && g.t2 === a)));
    // level on points is not called here: Sleeper's tiebreak decides it
    const w = f?.w ?? (a != null && b != null && x != null && y != null && x !== y ? (x > y ? a : b) : null);
    return { r, week, p, t1: a, t2: b, w, l: w == null ? null : w === a ? b : a, t1_pts: x, t2_pts: y };
  };

  const winners: BracketGame[] = [];
  let alive: number[] | null = order.slice(0, nPo);
  let resting = alive.slice(0, 2 ** last - nPo);
  let losers: number[] | null = null;       // the round before's, for placement
  for (let r = 1; r <= last; r++) {
    const week = ps + r - 1, final = r === last;
    const nGames = 2 ** (last - r) - (r === 1 ? resting.length : 0);
    let games: BracketGame[];
    if (alive) {
      const playing = alive.filter(t => r > 1 || !resting.includes(t));
      const pairs = drawn(mw, file ?? null, r, week, playing)
        ?? Array.from({ length: nGames }, (_, i) => [playing[i], playing[playing.length - 1 - i]] as Pair);
      games = pairs.map(([a, b]) => (bySeed(a, b) < 0 ? [a, b] : [b, a]) as Pair)
        .sort((x, y) => bySeed(x[0], y[0]))
        .map(([a, b]) => make(r, final ? 1 : null, a, b));
    } else {
      // the round before is not over: the seeds that rested are in it already
      games = Array.from({ length: nGames }, (_, i) =>
        make(r, final ? 1 : null, r === 2 ? resting[i] ?? null : null, null));
    }
    winners.push(...games);

    // the placement game Sleeper plays beside this round: 5th place in the
    // semifinal week, 3rd in the final's, between the last round's two losers
    if (losers?.length === 2) {
      const [a, b] = losers.slice().sort(bySeed);
      winners.push(make(r, 2 ** (last - r + 1) + 1, a, b));
    }
    const decided: boolean = alive != null && games.every(g => g.w != null);
    losers = decided ? games.map(g => g.l!) : null;
    alive = decided ? [...(r === 1 ? resting : []), ...games.map(g => g.w!)].sort(bySeed) : null;
  }
  return {
    ...(file ?? { losers: [] }), playoff_start: ps, winners,
    seeds: Object.fromEntries(seed),
    names: Object.fromEntries(teams.map(t => [String(t.roster_id), t.team])),
  };
}

/** the round a playoff week plays, counted back from the final */
export function roundName(b: BracketFile, wk: number): string {
  const last = Math.max(...b.winners.filter(g => g.p == null || g.p === 1).map(g => g.week));
  return ["Final", "Semifinals", "Quarterfinals"][last - wk] ?? `Round ${wk - b.playoff_start + 1}`;
}

/** what one game of a playoff week is for, as its card says it */
export function gameLabel(b: BracketFile | null, wk: number, x: number, y: number): string | null {
  if (!b || wk < b.playoff_start) return null;
  const g = b.winners.find(q => q.week === wk
    && ((q.t1 === x && q.t2 === y) || (q.t1 === y && q.t2 === x)));
  if (!g) return "Consolation";
  return g.p === 1 ? "Final" : g.p ? `${g.p}${g.p === 3 ? "rd" : "th"} place` : roundName(b, wk).replace(/s$/, "");
}

/**
 * The matchups file with its playoff weeks' pairings filled in, so every
 * screen that reads `schedule` has the round. A week Sleeper has drawn keeps
 * all its games, the bracket's first; one it has not drawn holds only the
 * games the bracket settles. A copy: `mw` is the shared fetch cache.
 */
export function withPlayoffPairs(mw: Matchups, b: BracketFile | null): Matchups {
  if (!b) return mw;
  const schedule: Record<string, Pair[]> = { ...(mw.schedule ?? {}) };
  for (const wk of new Set(b.winners.map(g => g.week))) {
    delete schedule[String(wk)];
    if (scored(mw, wk)) continue;
    const ours = b.winners.filter(g => g.week === wk && g.t1 != null && g.t2 != null)
      .sort((x, y) => (x.p === 1 ? 0 : x.p ?? 0) - (y.p === 1 ? 0 : y.p ?? 0))
      .map(g => [g.t1!, g.t2!] as Pair);
    if (!ours.length) continue;
    const is = (p: Pair, q: Pair) => p.includes(q[0]) && p.includes(q[1]);
    const theirs = mw.schedule?.[String(wk)] ?? [];
    schedule[String(wk)] = ours.every(p => theirs.some(q => is(p, q)))
      ? [...ours, ...theirs.filter(q => !ours.some(p => is(p, q)))] : ours;
  }
  return { ...mw, schedule };
}

/**
 * The odds file with playoff games quoted in `weeks`: a game to come off
 * week_odds.py's `playoffs` block (each side's total and spread, priced here
 * against whoever the bracket gave it), a decided one off the bracket's own
 * pregame line. For the matchup cards only; the season's record and race read
 * the file itself.
 */
export function withPlayoffLines(odds: WeekOdds | null, mw: Matchups | null, b: BracketFile | null): WeekOdds | null {
  if (!odds || !mw || !b) return odds;
  const weeks = { ...odds.weeks };
  for (const g of Object.values(b.wp ?? {}))
    weeks[String(g.week)] = {
      ...weeks[String(g.week)],
      [String(g.t1)]: { mu: g.mu_t1, sd: 0, opp: g.t2, wp: g.pre_t1 },
      [String(g.t2)]: { mu: g.mu_t2, sd: 0, opp: g.t1, wp: 1 - g.pre_t1 },
    };
  for (const [wk, line] of Object.entries(odds.playoffs ?? {})) {
    if (scored(mw, Number(wk))) continue;
    const out: WeekOdds["weeks"][string] = {};
    for (const [a, c] of mw.schedule?.[wk] ?? []) {
      const x = line[String(a)], y = line[String(c)];
      if (!x || !y) continue;
      const v = Math.hypot(x.sd, y.sd);
      const wp = v > 0 ? normCdf((x.mu - y.mu) / v) : 0.5;
      out[String(a)] = { ...x, opp: c, wp, proj: true };
      out[String(c)] = { ...y, opp: a, wp: 1 - wp, proj: true };
    }
    weeks[wk] = out;
  }
  return { ...odds, weeks };
}
