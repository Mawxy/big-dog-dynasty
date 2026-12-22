/**
 * Locks `src/lib/playoffTree.ts`: the bracket worked out from the table and
 * the scores while Sleeper has not drawn it, and the playoff weeks' pairings
 * and lines. Same runner as playoffPicture.test.ts.
 *
 * NOT TYPECHECKED, like the other test files (see tsconfig.test.json).
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { registerHooks } from "node:module";
import test from "node:test";

registerHooks({
  resolve(spec, ctx, next) {
    return next(/^\.\.?\//.test(spec) && !/\.\w+$/.test(spec) ? `${spec}.ts` : spec, ctx);
  },
});
const { gameLabel, playoffBracket, playoffWeekOf, withPlayoffLines, withPlayoffPairs } =
  await import("../src/lib/playoffTree.ts");

/** eight teams, rid = seed; rows for week 14 and whatever playoff weeks given */
const teams = Array.from({ length: 8 }, (_, i) =>
  ({ roster_id: i + 1, team: `T${i + 1}`, wins: 12 - i, losses: 2 + i, ties: 0, fpts: 2000 - i })) as any;
const mw = (weeks: Record<number, Record<number, number>>, schedule = {}) => {
  const t: any = Object.fromEntries(teams.map((x: any) => [x.roster_id, [[14, 100, null, null, [], []]]]));
  for (const [wk, pts] of Object.entries(weeks))
    for (const [rid, p] of Object.entries(pts)) t[rid].push([Number(wk), p, null, null, [], []]);
  return { playoff_start: 15, teams: t, schedule } as any;
};
const pairs = (b: any, wk: number) => b.winners.filter((g: any) => g.week === wk).map((g: any) => [g.p, g.t1, g.t2, g.w]);
const QF = { 15: { 3: 90, 6: 95, 4: 80, 5: 120, 1: 60, 2: 60 } };   // 6 and 5 win

test("no bracket while the regular season is on", () => {
  const m = mw({}); for (const k of Object.keys(m.teams)) m.teams[k] = [[13, 1, null, null, [], []]];
  assert.equal(playoffBracket(teams, m, null), null);
  assert.equal(playoffWeekOf(m), null);
});

test("round one off the table, the rested seeds waiting in the semifinals", () => {
  const b = playoffBracket(teams, mw({}), null);
  assert.deepEqual(pairs(b, 15), [[null, 3, 6, null], [null, 4, 5, null]]);
  assert.deepEqual(pairs(b, 16), [[null, 1, null, null], [null, 2, null, null]]);
  assert.deepEqual(pairs(b, 17), [[1, null, null, null]]);
  assert.equal(playoffWeekOf(mw({})), 15);
});

test("the semifinals reseed, and the two losers play for 5th", () => {
  const m = mw(QF), b = playoffBracket(teams, m, null);
  assert.deepEqual(pairs(b, 16), [[null, 1, 6, null], [null, 2, 5, null], [5, 3, 4, null]]);
  assert.equal(playoffWeekOf(m), 16);
  assert.equal(gameLabel(b, 16, 6, 1), "Semifinal");
  assert.equal(gameLabel(b, 16, 3, 4), "5th place");
  assert.equal(gameLabel(b, 16, 7, 8), "Consolation");
});

test("the preseason's placeholder pairings are not the bracket", () => {
  const m = mw(QF, { "16": [[1, 5], [2, 7], [3, 4], [6, 8]] });
  const b = playoffBracket(teams, m, null);
  assert.deepEqual(withPlayoffPairs(m, b).schedule["16"], [[1, 6], [2, 5], [3, 4]]);
  assert.deepEqual(m.schedule["16"], [[1, 5], [2, 7], [3, 4], [6, 8]]);     // the cache is not touched
});

test("Sleeper's own drawing wins, and brings the consolation games", () => {
  const m = mw(QF, { "16": [[1, 5], [2, 6], [3, 4], [7, 8]] });
  const b = playoffBracket(teams, m, null);
  assert.deepEqual(withPlayoffPairs(m, b).schedule["16"], [[1, 5], [2, 6], [3, 4], [7, 8]]);
});

test("level on points is left open until Sleeper says", () => {
  const m = mw({ 15: { 3: 90, 6: 90, 4: 80, 5: 120 } });
  assert.deepEqual(pairs(playoffBracket(teams, m, null), 16), [[null, 1, null, null], [null, 2, null, null]]);
  const file = { winners: [{ r: 1, week: 15, p: null, t1: 6, t2: 3, w: 3, l: 6 }], losers: [] } as any;
  assert.deepEqual(pairs(playoffBracket(teams, m, file), 16).slice(0, 2), [[null, 1, 5, null], [null, 2, 3, null]]);
});

test("through to a champion and a third place", () => {
  const b = playoffBracket(teams, mw({ ...QF, 16: { 1: 1, 6: 2, 2: 2, 5: 1, 3: 1, 4: 2 }, 17: { 2: 5, 6: 4, 1: 1, 5: 2 } }), null);
  assert.deepEqual(pairs(b, 17), [[1, 2, 6, 2], [3, 1, 5, 5]]);
});

test("a line is priced on the drawn pairing, never for a scored week", () => {
  const m = mw(QF), b = playoffBracket(teams, m, null), full = withPlayoffPairs(m, b);
  const l = Object.fromEntries(teams.map((t: any) => [t.roster_id, { mu: t.roster_id === 1 ? 130 : 110, sd: 20 }]));
  const o = withPlayoffLines({ meta: {}, weeks: {}, playoffs: { "15": l, "16": l } } as any, full, b)!;
  assert.equal(o.weeks["15"], undefined);
  assert.ok(o.weeks["16"]["1"].wp! > 0.7 && o.weeks["16"]["1"].opp === 6);
  assert.ok(Math.abs(o.weeks["16"]["1"].wp! + o.weeks["16"]["6"].wp! - 1) < 1e-9);
});

/* THE RULE AGAINST THE RECORD: worked out with no bracket file, a finished
   bracket on disk comes out game for game as Sleeper played it. Three seasons
   are not this rule and are named: Big Dog 2022 did not seed off the table,
   and Big Dog 2023 and Pizza 2024 did not reseed. */
const OTHER_RULES = ["814608002207334400 2022", "814608002207334400 2023", "1001613650664165376 2024"];
test("reproduces the finished brackets on file", () => {
  let n = 0;
  const root = new URL("../data/leagues/", import.meta.url);
  for (const lg of readdirSync(root)) for (const yr of readdirSync(new URL(`${lg}/`, root))) {
    const at = (f: string) => new URL(`${lg}/${yr}/${f}`, root);
    if (OTHER_RULES.includes(`${lg} ${yr}`)) continue;
    if (!/^\d{4}$/.test(yr) || !existsSync(at("bracket.json"))) continue;
    const file = JSON.parse(readFileSync(at("bracket.json"), "utf8"));
    if (!file.winners.some((g: any) => g.p === 1 && g.w != null)) continue;
    const m = JSON.parse(readFileSync(at("matchups.json"), "utf8"));
    for (const l of Object.values(m.teams) as any[]) for (const e of l) if (e[0] >= 15) { e[2] = null; e[3] = null; }
    const ts = JSON.parse(readFileSync(at("teams.json"), "utf8"));
    const key = (b: any) => b.winners.map((g: any) => `${g.week}:${g.p ?? ""}:${[g.t1, g.t2].sort()}:${g.w}`).sort();
    assert.deepEqual(key(playoffBracket(ts, m, null)), key(file), `${lg} ${yr}`);
    n++;
  }
  assert.ok(n >= 4);
});
