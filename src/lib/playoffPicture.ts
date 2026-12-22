import type { BracketFile, Matchups, PicksOwned, Team } from "./types";
import { PLAYOFF_TEAMS } from "./playoffMachine";

/**
 * THE PLAYOFF PICTURE (Max, 2026-12-01): who is out, and what that does to
 * next year's draft order.
 *
 * Two facts, both read off the standings as they sit and the schedule still
 * to play. Neither is a forecast: the season simulation prices what is LIKELY,
 * and this states what is still POSSIBLE. The two disagree on purpose. A 6-6
 * team the simulation gives 4% is alive here; a team is out only when no set
 * of results gets it into the field.
 *
 * Pure, and free of React, so tests/playoffPicture.test.ts can pin it.
 */

/** wins as the table counts them: a tie is half of one */
const winsOf = (t: Team) => t.wins + 0.5 * t.ties;

/** the league's seeding rule: wins, then points for. Index order, best first. */
export function standingOrder(teams: Team[]): number[] {
  return teams.map((_, i) => i)
    .sort((x, y) => winsOf(teams[y]) - winsOf(teams[x]) || teams[y].fpts - teams[x].fpts);
}

/**
 * The regular-season games not yet in anyone's record, as index pairs into
 * `teams`, and whether the record can be read at all.
 *
 * THE RECORD IS THE CLOCK, not the matchups rows. A week in progress already
 * has rows with scores in them, and reading those as final would bank a win
 * off a Thursday-night lead. Sleeper moves a team's W-L only when the week is
 * over, so the weeks a record covers are the settled ones: one game a week
 * from week 1, which is this league's schedule. A league whose records run
 * ahead of its weeks (a median game on top of the head-to-head) does not fit
 * that reading and gets `ok: false` rather than a wrong answer.
 */
function gamesLeft(teams: Team[], mw: Matchups): { games: [number, number][]; done: number; ok: boolean } {
  const ps = mw.playoff_start;
  const idx = new Map(teams.map((t, i) => [t.roster_id, i]));
  const done = Math.min(...teams.map(t => t.wins + t.losses + t.ties));
  const ok = teams.length > 1 && Number.isFinite(done) && done <= ps - 1;
  const seen = new Set<string>();
  const games: [number, number][] = [];
  const add = (wk: number, a: number, b: number | null) => {
    if (b == null || wk <= done || wk >= ps) return;
    const ia = idx.get(a), ib = idx.get(b);
    if (ia == null || ib == null) return;
    const key = `${wk}:${Math.min(a, b)}-${Math.max(a, b)}`;
    if (seen.has(key)) return;
    seen.add(key);
    games.push([ia, ib]);
  };
  for (const [wk, pairs] of Object.entries(mw.schedule ?? {}))
    for (const [a, b] of pairs) add(Number(wk), a, b);
  // a week under way has left the schedule and sits in the rows instead
  for (const [rid, list] of Object.entries(mw.teams))
    for (const e of list) add(e[0], Number(rid), e[2]);
  return { games, done, ok };
}

/** every outcome of this many games is walked exactly: 2^18 is a quarter of a
 *  million tables of twelve, a few tens of milliseconds. Three weeks out. */
const EXACT_GAMES = 18;

/**
 * The roster ids with no way into the playoffs.
 *
 * A team is OUT when, in every way the remaining games can fall, at least
 * `nPo` teams finish with MORE wins than it. Level on wins is still alive:
 * the tiebreak is points for, and no lead in points is safe from a big week,
 * so a tie on wins is never called.
 *
 * Within three weeks of the end every outcome is enumerated, which is exact:
 * it sees that two teams ahead of you play each other and one of them must
 * win. Further out it falls back to the plain bound (already nPo teams with
 * more wins than you can reach), which can only miss an elimination, never
 * invent one.
 */
export function eliminatedFromPlayoffs(teams: Team[], mw: Matchups, nPo = PLAYOFF_TEAMS): Set<number> {
  const out = new Set<number>();
  const n = teams.length;
  if (n <= nPo) return out;
  const { games, done, ok } = gamesLeft(teams, mw);
  if (!ok) return out;
  const base = teams.map(winsOf);

  if (!games.length) {
    // nothing left to play: the table is the answer, tiebreak and all
    if (done > 0) standingOrder(teams).slice(nPo).forEach(i => out.add(teams[i].roster_id));
    return out;
  }

  if (games.length > EXACT_GAMES) {
    const left = new Array<number>(n).fill(0);
    for (const [a, b] of games) { left[a]++; left[b]++; }
    for (let i = 0; i < n; i++) {
      const best = base[i] + left[i];
      if (base.filter(w => w > best).length >= nPo) out.add(teams[i].roster_id);
    }
    return out;
  }

  const alive = new Array<boolean>(n).fill(false);
  let nAlive = 0;
  const w = new Float64Array(n), sorted = new Float64Array(n);
  for (let mask = 0; mask < (1 << games.length) && nAlive < n; mask++) {
    for (let i = 0; i < n; i++) w[i] = base[i];
    for (let g = 0; g < games.length; g++) w[games[g][(mask >> g) & 1]] += 1;
    sorted.set(w); sorted.sort();
    const cut = sorted[n - nPo];            // the last team in, on wins
    for (let i = 0; i < n; i++)
      if (!alive[i] && w[i] >= cut) { alive[i] = true; nAlive++; }
  }
  for (let i = 0; i < n; i++) if (!alive[i]) out.add(teams[i].roster_id);
  return out;
}

/* ========================================================================
   DRAFT ORDER
   ======================================================================== */

/** why a team sits where it does */
export type DraftBasis =
  /** outside the playoff field: slotted on max PF */
  | { kind: "out" }
  /** in the field and not beaten yet; `seed` is its standing */
  | { kind: "in"; seed: number }
  /** lost an elimination game in this round (1 = the first round); `final`
   *  marks the title game, whose loser is the runner-up */
  | { kind: "lost"; round: number; final: boolean }
  | { kind: "champ" };

export interface DraftSlot {
  /** 1 picks first */
  slot: number;
  /** the roster whose finish sets this slot: the pick's ORIGINAL owner */
  rid: number;
  /** its standing today: wins, then points for */
  seed: number;
  maxPf: number | null;
  basis: DraftBasis;
}

export interface DraftOrder {
  /** "season": regular-season games remain, so the two halves can still trade
   *  teams. "playoffs": the bottom half is set and the bracket is sorting the
   *  top. "final": a champion is crowned and every slot is settled. */
  phase: "season" | "playoffs" | "final";
  slots: DraftSlot[];
}

/**
 * Next year's rookie draft order, as this league sets it (Max, 2026-12-01):
 *
 *   the first picks  the teams that missed the playoffs, by MAX PF, lowest
 *                    first. Potential points, not the record: the worst roster
 *                    picks first, and a lineup set to lose buys nothing.
 *   the rest         the playoff teams by how far they went, the champion
 *                    last. Two teams put out in the same round are split by
 *                    max PF, lowest first. Placement games (3rd, 5th) do not
 *                    enter it: the 2025 draft had the sixth-place finisher
 *                    picking 8th, behind the fifth-place team it lost to.
 *
 * While games remain this is the order AS THE STANDINGS SIT: the field is
 * today's top `nPo`, and a playoff team that has not lost yet is held in
 * reverse seed order behind everyone already out, which is the least it can
 * finish. Each result then moves a team to the slot it has earned.
 */
export function draftOrder(
  teams: Team[], mw: Matchups, bracket: BracketFile | null, nPo = PLAYOFF_TEAMS,
): DraftOrder {
  const order = standingOrder(teams);
  const seedOf = new Map(order.map((i, k) => [teams[i].roster_id, k + 1]));
  const maxPf = (t: Team) => t.ppts;
  // lowest max PF first; with no figure, points for; level, the worse standing
  const byMaxPf = (a: Team, b: Team) =>
    (maxPf(a) ?? a.fpts) - (maxPf(b) ?? b.fpts)
    || seedOf.get(b.roster_id)! - seedOf.get(a.roster_id)!;

  const field = order.slice(0, nPo).map(i => teams[i]);
  const rest = order.slice(nPo).map(i => teams[i]);
  const inField = new Set(field.map(t => t.roster_id));

  // elimination games only: a null `p` is a bracket round, `p === 1` the final
  const lostIn = new Map<number, number>();
  let champ: number | null = null, finalRound = 0;
  for (const g of bracket?.winners ?? []) {
    if (!(g.p == null || g.p === 1) || g.w == null || g.l == null) continue;
    if (!inField.has(g.w) || !inField.has(g.l)) continue;
    lostIn.set(g.l, g.r);
    if (g.p === 1) { champ = g.w; finalRound = g.r; }
  }

  const beaten = field.filter(t => lostIn.has(t.roster_id))
    .sort((a, b) => lostIn.get(a.roster_id)! - lostIn.get(b.roster_id)! || byMaxPf(a, b));
  const standing = field.filter(t => !lostIn.has(t.roster_id))
    .sort((a, b) => seedOf.get(b.roster_id)! - seedOf.get(a.roster_id)!);

  const slots: DraftSlot[] = [];
  const push = (t: Team, basis: DraftBasis) => slots.push({
    slot: slots.length + 1, rid: t.roster_id, seed: seedOf.get(t.roster_id)!,
    maxPf: maxPf(t), basis,
  });
  rest.slice().sort(byMaxPf).forEach(t => push(t, { kind: "out" }));
  beaten.forEach(t => {
    const round = lostIn.get(t.roster_id)!;
    push(t, { kind: "lost", round, final: champ != null && round === finalRound });
  });
  standing.forEach(t => push(t, t.roster_id === champ
    ? { kind: "champ" } : { kind: "in", seed: seedOf.get(t.roster_id)! }));

  const { games: left, done, ok } = gamesLeft(teams, mw);
  const phase = champ != null ? "final" : ok && !left.length && done > 0 ? "playoffs" : "season";
  return { phase, slots };
}

/** the short word for a slot's basis, as a table cell prints it */
export function basisLabel(b: DraftBasis): string {
  switch (b.kind) {
    case "out": return "Out";
    case "in": return `Seed ${b.seed}`;
    case "champ": return "Champ";
    case "lost": return b.final ? "2nd" : `Lost rd ${b.round}`;
  }
}

/**
 * Who holds each pick of one draft: round -> original roster -> holder.
 * picks_owned.json is filed by holder, which is the wrong way round for a
 * board whose columns are the original owners.
 */
export function pickHolders(owned: PicksOwned | null, season: number): Map<number, Map<number, number>> {
  const out = new Map<number, Map<number, number>>();
  for (const [holder, picks] of Object.entries(owned?.owned ?? {}))
    for (const p of picks) {
      if (p.season !== season) continue;
      const m = out.get(p.round) ?? new Map<number, number>();
      m.set(p.orig, Number(holder));
      out.set(p.round, m);
    }
  return out;
}
