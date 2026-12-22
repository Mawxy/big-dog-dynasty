import {
  Fragment, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode,
} from "react";
import { useLocation, useNavigate, useNavigationType } from "react-router-dom";
import type {
  Absences, EcrFile, Matchups, MatrixFile, MatrixRow, SummaryRow, Team, Values,
  Weekly, WeeklyRow,
} from "../../lib/types";
import { useJson } from "../../lib/useJson";
import { useLeagueCaps } from "../../lib/caps";
import { leagueSeg, useLeague } from "../../lib/context";
import { useCviQuery, useDviQuery, useOutlook1 } from "../../lib/useIndices";
import { useEcrShown } from "../model";
import { outlookLabel, outlookNote } from "../../lib/outlook";
import { fmt } from "../../lib/stats";
import { ktcOf } from "../../lib/values";
import {
  latestSeasonOf, ownerOf, pInfo, POS_CHIPS, POS_COLOR, rosterSeasonOf,
} from "../../lib/league";
import {
  HONOR_LABEL, honorTotals, loadCareer, loadHonors, playerHonors,
  type CareerSeason, type HonorIndex, type HonorKey,
} from "../../lib/honors";
import {
  emptyWL, loadRecords, recordsOf, wlByLosses, wlByWins, wlGames, wlSum, wlText,
  type RecordIndex, type WL,
} from "../../lib/records";
import {
  loadPostseason, postseasonOf, type PostSeasonIndex,
} from "../../lib/postseason";
import { loadWinShare, winShareOf, type WinShareIndex } from "../../lib/winshare";
import {
  loadWeekPoints, weekPointsOf, type WeekPointsIndex,
} from "../../lib/weekpoints";
import HonorMarks, { HonorSprite } from "../../components/HonorMarks";
// the five-number summary only — the marks are drawn in this shell's own ink,
// see Spread
import { boxStats } from "../../components/BoxMarks";
// the fourteen-cell season strip, the classic board's — same component, so the
// two shells cannot disagree about what a bye looks like
import WeekGrid from "../../components/WeekGrid";
import { useMobile } from "../../lib/useWidth";
import ScopeControl, { ALL_SEASONS, useScope, type ScopeSel } from "../Scope";
import {
  fmtUsage, loadUsage, loadUsageWeekly, POS_USAGE, USAGE_LABEL, usageOf, usageOfWeeks,
  type UsageIndex, type UsageKey, type UsageWeeklyFile,
} from "../../lib/usage";
import {
  filterFieldsFor, filterLabel, filterNeeds, parseFilters, passes, seasonFacts,
  serializeFilters, type FactsIndex, type Filter,
} from "../filters";
import FilterSheet from "../FilterSheet";
import { playedWeeks } from "../week";
import {
  effectiveSpan, inSpan, parseSpan, spanLine, spanParam, spanRecords, spanText,
  spanWinShare, type WeekSpan,
} from "../weekSpan";
import {
  Band, DataError, fmtWar, IdCell, LensStrip, NUL, readSticky, SheetRow, Spine, sortBy,
  useSticky, writeSticky,
  TapRow, Th, useBetaPath, useSort,
} from "../ui";
import "./players.css";

/**
 * PLAYERS — every player, in one board, in one tense at a time.
 *
 * This replaces the Rankings screen's player half and merges the classic
 * board's two player tables, Value and Stats. Those were split because eleven
 * columns is one row over the budget that keeps a row on one line; the split
 * cost was that "what is he worth" and "what did he do" looked like two
 * populations. They are one population measured in two tenses, so the tense is
 * a control and not a screen:
 *
 *   CURRENT  a price — DVI, CVI, Proj WAR, KTC, FantasyCalc, ECR
 *   STATS    production — GP, Points, PPG, the two won-lost records, WAR,
 *            scoped to one settled season or to every season at once
 *
 * THE RIGHT SEGMENT IS "STATS", NOT "HISTORY" (Max, 2026-09-03). The two words
 * describe different things and the control was named for the wrong one: the
 * segment does not select a PERIOD, it selects a KIND OF FIGURE — what a player
 * produced rather than what he costs — and All-time is one of the things that
 * kind can be scoped to. Under the old name "All-time history" was the phrase
 * the picker was reaching for, which is a period inside a period.
 *
 * ONE TENSE PER VIEW, all the way down. There is no market price anywhere in
 * the Stats board and no per-season production anywhere in the Current one,
 * including in the drawer: a 2023 season priced against a 2026 market is two
 * claims stapled together, and the reader would have no way to tell which half
 * the row was ordered by.
 *
 * The columns and the sort strip are the same board at two widths, not two
 * boards. On a phone the header row collapses into the sort strip and the
 * picked key becomes the row's lead figure, with the keys it displaced demoted
 * to a micro line underneath. On desktop those are columns again and the
 * headers sort. Nothing about what a row SAYS changes across the breakpoint.
 */

/* ========================================================================
   COLUMNS
   ======================================================================== */

/** every figure either tense measures. One union so the sort state, the column
 *  descriptors and the strip all speak the same key. */
type Key =
  | "dvi" | "cvi" | "war" | "ktc" | "fc" | "ecr"
  | "gp" | "pts" | "ppg" | "ws"
  /** the two won-lost records — see lib/records. They print as "12-2", which is
   *  why every figure on this board reaches the cell through `cellOf` rather
   *  than FMT alone, and they sort two ways: by wins, then by losses. */
  | "wls" | "wlr"
  /** the Maxalytics lens's figures — lib/usage, keyed by the nflverse column
   *  name. `snap_pct` is one of them and sits on the box score. */
  | UsageKey;

/** the keys whose header cycles WINS -> LOSSES rather than flipping direction */
const RECORD_KEYS = new Set<Key>(["wls", "wlr"]);

interface Col {
  id: Key;
  label: string;
  /** the label on the sort strip and the micro line, where "FantasyCalc" has
   *  no room to be itself */
  short?: string;
  /** percentage width, declared on the header cell — never pixels, which break
   *  under viewport squish, and never a <colgroup>, which the runtime strips */
  width: string;
  /** first column of a group: takes the group divider */
  edge?: boolean;
  /** a RANK — 1 is best, so the first click sorts ascending */
  asc?: boolean;
}

/* Reading left to right, a Current row answers one question in three
 * currencies: our own model, what the dynasty market pays, and where the
 * win-now consensus ranks him. They are never blended — where they disagree is
 * the point, and one line is what makes the disagreement visible. */
const CUR_COLS: Col[] = [
  { id: "dvi", label: "DVI", width: "9%", edge: true },
  { id: "cvi", label: "CVI", width: "9%" },
  { id: "war", label: "Proj WAR", short: "WAR", width: "14%" },
  { id: "ktc", label: "KTC", width: "9%", edge: true },
  { id: "fc", label: "FantasyCalc", short: "FC", width: "11%" },
  { id: "ecr", label: "ECR", width: "8%", edge: true, asc: true },
];
const CUR_GRPS = [
  { label: "Our model", span: 3 },
  { label: "Dynasty market", span: 2 },
  { label: "Redraft", span: 1 },
];

/* THE RECORD COLUMNS SIT BETWEEN PRODUCTION AND WAR, and the order is the
   argument: what he scored, then what happened in the weeks he was there, then
   what he was worth. The two records are their own group because neither of
   them is production — a record is a fact about the roster around him, and
   grouping them under "Production" would have claimed otherwise. */
const HIST_COLS: Col[] = [
  { id: "gp", label: "GP", width: "8%", edge: true },
  { id: "pts", label: "Points", short: "PTS", width: "12%" },
  { id: "ppg", label: "PPG", width: "11%" },
  // SNAP % ON THE BOX SCORE (Max, 2026-09-17): the one nflverse figure that
  // belongs beside league production rather than on the Maxalytics lens,
  // because it answers the box score's own question — was he on the field
  // for the points he did or did not score. From usage.json like the rest of
  // the lens, so it fills in a beat after the league figures.
  { id: "snap_pct", label: "Snap %", short: "SNAP", width: "11%" },
  { id: "wls", label: "Started", short: "W-L S", width: "12%", edge: true },
  { id: "wlr", label: "Rostered", short: "W-L R", width: "12%" },
];
/* NO WAR AND NO WIN SHARE ON THE BOX SCORE (Max, 2026-09-17). They were the
   "Wins added" group here until today, and they do not belong: everything
   else on this board is arithmetic the league performed — games, points, the
   rate, the share of snaps, and what the lineups he was in went on to do.
   WAR and win share are the board's OWN measures, computed against a
   replacement level this site chose, and putting them at the end of a box
   score let them read as two more league figures. They lead the Maxalytics
   lens instead, which is what that lens is named for. */
const HIST_GRPS = [
  { label: "Production", span: 4 },
  { label: "Won-lost", span: 2 },
];

/* THE MAXALYTICS LENS (Max, 2026-09-16; named 2026-09-17): the same
   population, a different set of measures — the lens-control pattern, behind
   a chip above the phase chips. The board's own two figures lead, WAR and win
   share, because they are what the lens is named for; then expected PPG and
   actual over it; then the POSITION'S OWN FOUR, which exist only once a
   position chip narrows the board to one: a running back's carry share and a
   receiver's aDOT are not one column. G and PPG are box-score facts and were
   moved off this lens (Max, 2026-09-17): GP and PPG live on the box score,
   and the NFL game count behind these rates is in the Key, not a column. */
const MAXA_COMMON: Col[] = [
  { id: "war", label: "WAR", width: "9%", edge: true },
  { id: "ws", label: "WS", width: "8%" },
  { id: "fp_exp_pg", label: "Exp PPG", short: "EXP", width: "9%", edge: true },
  { id: "fp_diff_pg", label: "Vs exp", short: "VS EXP", width: "9%" },
];
function maxaCols(pos: string): Col[] {
  const own = (POS_USAGE[pos] ?? []).filter(k => k !== "fp_exp_pg");
  return [
    ...MAXA_COMMON,
    ...own.map((k, i): Col => ({
      id: k, label: USAGE_LABEL[k].label, short: USAGE_LABEL[k].short, width: "9%", edge: i === 0,
    })),
  ];
}
function maxaGrps(pos: string) {
  const own = (POS_USAGE[pos] ?? []).length - 1;
  return [
    { label: "Wins added", span: 2 },
    { label: "Expected", span: 2 },
    ...(own > 0 ? [{ label: `${pos} usage`, span: own }] : []),
  ];
}
function maxaStrip(pos: string): Key[] {
  const own = (POS_USAGE[pos] ?? []).filter(k => k !== "fp_exp_pg").slice(0, 1);
  return ["war", "ws", "fp_exp_pg", ...own];
}

/* THE STRIP SCROLLS (Max, 2026-09-16). Capped at four keys, the phone lost
   GP and Points on the box score and Car %, RBT % and G under the usage
   lens — half of what the desktop header can sort by. So the strip carries
   EVERY column of the lens in column order and scrolls sideways, the way the
   Seasons week strip does, with the lit key scrolled into view. The
   four-key lists above are now only the micro line's preference: which
   displaced keys the row shows under the lead figure. */

/**
 * THE PHONE SORT STRIP'S KEYS — four is the ceiling at 390px.
 *
 * Not every column is here, and that is the constraint rather than an
 * oversight: five segments at that width are 66px each, which is narrower than
 * the word they carry. Current keeps the three model figures and the one market
 * price a dynasty reader actually quotes; FantasyCalc and ECR stay in the
 * drawer and on the desktop header, where there is room to sort by them.
 */
const CUR_STRIP: Key[] = ["dvi", "cvi", "war", "ktc"];
const HIST_STRIP: Key[] = ["war", "ws", "ppg", "wls", "wlr"];

/** One formatter per key, so a figure carries the same precision in a column,
 *  on the micro line and in the drawer. WAR is 2dp everywhere on the beta
 *  board (ui.tsx WAR_DP_BETA); the indices are 0–100 and take one place. */
const FMT: Record<Key, (v: number) => string> = {
  dvi: v => fmt(v, 1), cvi: v => fmt(v, 1),
  war: fmtWar,
  ktc: v => Math.round(v).toLocaleString(),
  fc: v => Math.round(v).toLocaleString(),
  ecr: v => String(Math.round(v)),
  gp: v => String(v),
  pts: v => fmt(v, 1),
  ppg: v => fmt(v, 2),
  // in WINS, at WAR's precision, because the two sit in the same group and a
  // reader compares them down the row
  ws: v => fmt(v, 2),
  // never reached — a record always arrives through `text`, and its numeric
  // value is a sort key, not a figure — but the map is total over Key so that
  // adding a column cannot silently skip a formatter
  wls: v => String(v), wlr: v => String(v),
  snap_pct: v => fmtUsage("snap_pct", v),
  fp_exp_pg: v => fmtUsage("fp_exp_pg", v), fp_diff_pg: v => fmtUsage("fp_diff_pg", v),
  att_pg: v => fmtUsage("att_pg", v), car_pg: v => fmtUsage("car_pg", v),
  epa_db: v => fmtUsage("epa_db", v), cpoe: v => fmtUsage("cpoe", v),
  tgt_pg: v => fmtUsage("tgt_pg", v), tgt_share: v => fmtUsage("tgt_share", v),
  ay_share: v => fmtUsage("ay_share", v), adot: v => fmtUsage("adot", v),
  car_share: v => fmtUsage("car_share", v), rb_touch_share: v => fmtUsage("rb_touch_share", v),
};

/* ========================================================================
   THE KEY

   Every column, defined, behind one press above the table.

   A HEADER IS AN ABBREVIATION AND THE KEY IS WHERE IT IS SPELLED OUT (Max,
   2026-09-03). "WS" cannot fit its own name in a 10% column and neither can
   DVI, CVI, ECR or PPG; widening one to hold a word would set the whole header
   row to the width of its longest label. So the labels stay short and the
   definitions live in one place a reader can open — and, because it is one
   place, the two tenses and the two phases can each define the same header
   differently without a footnote arguing with a header.

   It replaces nothing: the closing note under the table still carries the
   argument — what the figures are FOR, where they disagree — while this
   answers "what does that column say".
   ======================================================================== */

const DEF: Record<Key, string> = {
  dvi: "Dynasty Value Index, 0–100. What a player is worth in a dynasty trade: "
    + "half market, half projected WAR, roster share and start share.",
  cvi: "Contender Value Index, 0–100. What he is worth for this season alone. No "
    + "age channel — that is DVI's job.",
  war: "Wins above replacement, on this league's own scoring. His margin over the "
    + "best unrostered player at his position, each week, converted to a "
    + "win-probability shift at that week's spread of team scores.",
  ktc: "KeepTradeCut's dynasty superflex value, on this league's TE-premium ladder.",
  fc: "FantasyCalc's dynasty superflex value. A second market in its own currency, "
    + "never blended with the first.",
  ecr: "FantasyPros redraft expert consensus rank, where 1 is best — so a rookie "
    + "sits below his dynasty price by design.",
  gp: "Games played.",
  pts: "Fantasy points scored.",
  ppg: "Points per game. The one figure a short sample flatters — read it beside GP.",
  ws: "Win share, in wins. Every game a team wins hands out exactly 1.0 among the "
    + "nine who started it, half by each starter's Shapley win-probability "
    + "contribution and half by his points over positional replacement. The "
    + "league's shares sum to the games it actually won, so a total reads "
    + "literally: 3.2 of his team's 9 wins. WAR is what he was worth; this is how "
    + "much of the winning was his.",
  wls: "Won-lost as a STARTER — the weeks a manager put him in the lineup, and how "
    + "that lineup finished. Sorts by wins on the first press and by losses on the "
    + "second, both most-first.",
  wlr: "Won-lost as a ROSTERED player — every week he was owned, started or "
    + "benched. The gap between this and Started is how often he was owned and "
    + "left out.",
  snap_pct: USAGE_LABEL.snap_pct.def,
  fp_exp_pg: USAGE_LABEL.fp_exp_pg.def, fp_diff_pg: USAGE_LABEL.fp_diff_pg.def,
  att_pg: USAGE_LABEL.att_pg.def, car_pg: USAGE_LABEL.car_pg.def,
  epa_db: USAGE_LABEL.epa_db.def, cpoe: USAGE_LABEL.cpoe.def,
  tgt_pg: USAGE_LABEL.tgt_pg.def, tgt_share: USAGE_LABEL.tgt_share.def,
  ay_share: USAGE_LABEL.ay_share.def, adot: USAGE_LABEL.adot.def,
  car_share: USAGE_LABEL.car_share.def, rb_touch_share: USAGE_LABEL.rb_touch_share.def,
};

/** where the postseason means something different by the same name */
const DEF_POST: Partial<Record<Key, string>> = {
  war: "Playoff WAR. Points above the week's positional replacement, converted to "
    + "wins and credited win or lose — the one figure here that does not depend on "
    + "the result.",
  gp: "Elimination games started, plus a first-round bye where one was carried.",
  pts: "Fantasy points in those games. A bye week carries his own playoff average "
    + "rather than a real score — only the team total for it is on the site.",
  ws: "Win share, in wins. Each elimination game hands out exactly 1.0 among its "
    + "nine starters, half by Shapley win-probability contribution and half by "
    + "points over positional replacement, so a champion's lineup sums to 3.0. The "
    + "same figure, from the same code, as the regular-season column.",
  wls: "Won-lost as a STARTER in the bracket. A FIRST-ROUND BYE IS A WIN: the top "
    + "two seeds advance without playing, and a record that ignored that would rank "
    + "finishing first below finishing third.",
  wlr: "Won-lost as a ROSTERED player in the bracket, started or benched — byes "
    + "included.",
};

/** the seventeen weeks added together */
const DEF_BOTH: Partial<Record<Key, string>> = {
  gp: "Games played, regular season and bracket together.",
  pts: "Fantasy points across both. A playoff bye carries his own playoff average "
    + "rather than a real score.",
  ppg: "Points per game over both halves — recomputed from the totals, not the "
    + "average of two averages.",
  war: "Regular-season WAR plus playoff WAR. Both are in wins against that phase's "
    + "own replacement level, so they add.",
  ws: "Win share over the whole year, in wins. The regular season and the bracket "
    + "are computed by the same code under the same rule — each won game hands out "
    + "exactly 1.0 — which is what makes adding them legitimate rather than a "
    + "coincidence of units.",
  wls: "Won-lost as a STARTER across both, playoff byes counted as wins.",
  wlr: "Won-lost as a ROSTERED player across both, playoff byes counted as wins.",
};

/** a figure, or the em dash. NEVER a zero: a player the market has never priced
 *  and a player priced at nothing are different facts. */
const figOf = (id: Key, v: number | null): ReactNode => v == null ? NUL : FMT[id](v);

/**
 * The cell, for a key that may print as something other than its sort value.
 *
 * A won-lost record sorts on WINS — a count, biggest first, the way every other
 * column on the board behaves — and prints as "12-2". Sorting on win PERCENTAGE
 * instead would put a one-week 1-0 waiver stash above a 12-2 season, which is
 * the same mistake the games floor exists downstream to prevent.
 */
const cellOf = (r: Row, id: Key): ReactNode =>
  r.text?.[id] ?? figOf(id, r.f[id] ?? null);

/* ========================================================================
   ROWS
   ======================================================================== */

/**
 * One row, in whichever tense is in force.
 *
 * `f` holds every figure the columns and the strip read, keyed by column id, so
 * sorting, the lead figure and the micro line are one code path across both
 * tenses. `kind` narrows the rest — the drawer's contents are the one place the
 * two tenses genuinely differ in shape.
 */
interface RowBase {
  pid: string;
  name: string;
  pos: string;
  /** line 2 of the identity cell, before the position rank. WHO HE WAS WITH,
   *  in the scope the row is stating. Current: the franchise that holds him.
   *  History: the franchise he started for, or "2TM" (3TM, ...) when the
   *  scope has him with more than one (`affilOf`), falling back to the one that
   *  rostered him when he was never started, and to "FA" when nobody held him.
   *  The drawer's "Started for" is the narrower fact and keeps its own dash. */
  affil: string | null;
  f: Partial<Record<Key, number | null>>;
  /** what a key PRINTS, where that is not its sort value — the two records */
  text?: Partial<Record<Key, string>>;
  /** a key's SECOND sort value, for a column that sorts two ways. The record
   *  columns' `f` is their by-wins key and this is their by-losses one. */
  alt?: Partial<Record<Key, number | null>>;
  /** the honor marks this row's scope earned, in rarity order with counts. One
   *  season's marks in a season scope; the career's totals in all-time. */
  marks?: [HonorKey, number][];
}
interface CurRow extends RowBase {
  kind: "cur";
  nfl: string;
  owner: string | null;
  age: number | null;
  /** the ANALOG curve's three-year total. Null when the model found no cohort
   *  for him, in which case the analog curve IS the scalar curve and printing
   *  it would show agreement that was never measured. */
  analog: number | null;
}
/** one phase's contribution to a Both row, in the units the columns print */
interface Half {
  gp: number; pts: number;
  war: number | null; ws: number | null;
  start: WL; roster: WL;
}

/**
 * REGULAR SEASON AND PLAYOFFS, ADDED (Max, 2026-09-03).
 *
 * Every column on this board survives the addition, which is the only reason
 * the phase can exist: GP, points and the two records are counts; WAR is in
 * wins in both halves; and win share is in wins BY CONSTRUCTION — season_wpa.py
 * imports playoff_wpa's own allocation, so the seventeen weeks hand out one
 * unit per game won under one rule. PPG is the one figure that is not a sum and
 * is recomputed from the combined totals rather than averaged.
 *
 * A player who never reached the bracket keeps his regular season unchanged;
 * `post` is null for him rather than a row of zeroes, so the drawer can say
 * "no bracket game" instead of printing a 0-0 that reads like a swept series.
 */
interface BothRow extends RowBase {
  kind: "both";
  reg: Half;
  post: Half | null;
  /** seasons the regular-season half pooled, for the all-time scope */
  seasons: number;
  wl: { start: WL; roster: WL };
}
interface HistRow extends RowBase {
  kind: "hist";
  /** the season's two records, kept whole so the Both phase can add them */
  wl: { start: WL; roster: WL };
  /** weekly σ of fantasy points; absent in seasons pulled before the full-NFL
   *  stats feed existed, and absent is not zero */
  sdv: number | null;
  warG: number | null;
  /** rank within position by that season's POINTS — the finish, not this
   *  board's current ordering */
  finish: number;
  started: StartedFor | null;
}
/** the postseason, one year or pooled — the Playoffs phase's row */
interface PostRow extends RowBase {
  kind: "post";
  /** seasons that contributed, so a pooled row states its sample */
  seasons: number;
  /** first-round byes he was on the roster for, each of which is a win */
  byes: number;
  wl: { start: WL; roster: WL };
}
/** every settled season at once — the all-time scope's row */
interface AllRow extends RowBase {
  kind: "all";
  /** seasons with a scored game, which is the sample behind every total */
  seasons: number;
  /** the best single season by WAR, and which one it was */
  best: { season: string; war: number } | null;
  /** the best rank within position he ever finished, by that season's WAR */
  peak: number | null;
  /** the two records, kept whole for the drawer */
  wl: { start: WL; roster: WL };
}
type Row = CurRow | HistRow | AllRow | PostRow | BothRow;

/** the phase filter's three states — see BothRow for why the third can exist */
type Phase = "reg" | "post" | "both";
const PHASES: { id: Phase; label: string }[] = [
  { id: "reg", label: "Regular season" },
  { id: "post", label: "Playoffs" },
  { id: "both", label: "Both" },
];

/**
 * Which franchise STARTED a player, and how often, in a settled season.
 *
 * Ownership at season's end is a different fact and the easy one — teams.json
 * states it — but "who did he play for" is answered by the lineups, not by who
 * happened to be holding him in January. matchups.json carries each week's
 * starters, so this counts regular-season starts per roster.
 *
 * `team` / `starts` are the plurality franchise, and `all` is every franchise
 * that started him, in the order he first started for each. The plurality
 * alone used to be the row's sub-line, which left a player traded mid-season
 * under the team that had traded him away until the new one caught up on
 * starts (Max, 2026-11-14: Olave read as Baby Billys' after the deal). The
 * row now counts the franchises instead and prints "2TM" (`affilOf`).
 *
 * A player who was rostered all year and never started returns nothing, not a
 * franchise with zero starts. The DRAWER renders the em dash for him, because
 * "Started for" is exactly the fact this answers. The row's sub-line does not
 * (Max, 2026-09-15): a blank there read as a player nobody could place, when
 * the truth is that he sat on a named roster all year. It falls back to the
 * season's teams.json, and to "FA" when no roster held him.
 */
/**
 * One Both row from its two halves.
 *
 * A null half contributes nothing and, where BOTH halves are null on a figure,
 * the total is null rather than zero — a player the bracket never priced for
 * WAR and a player worth zero WAR are different facts, and this board's whole
 * grammar is that the em dash says so.
 */
function combine(
  pid: string, name: string, pos: string, affil: string | null,
  marks: [HonorKey, number][] | undefined,
  reg: Half, post: Half | null, seasons: number,
): BothRow {
  const gp = reg.gp + (post?.gp ?? 0);
  const pts = reg.pts + (post?.pts ?? 0);
  const add = (a: number | null, b: number | null | undefined) =>
    a == null && b == null ? null : (a ?? 0) + (b ?? 0);
  const start = wlSum([reg.start, post?.start]);
  const roster = wlSum([reg.roster, post?.roster]);
  return {
    kind: "both",
    pid, name, pos, affil, marks, seasons,
    reg, post,
    wl: { start, roster },
    f: {
      gp: gp || null,
      pts: gp ? pts : null,
      // RECOMPUTED, never averaged: the two halves have different game counts,
      // so the mean of two PPGs is not the PPG of the whole
      ppg: gp ? pts / gp : null,
      war: add(reg.war, post?.war),
      ws: add(reg.ws, post?.ws),
      wls: wlByWins(start),
      wlr: wlByWins(roster),
    },
    alt: { wls: wlByLosses(start), wlr: wlByLosses(roster) },
    text: {
      wls: wlText(start) ?? undefined,
      wlr: wlText(roster) ?? undefined,
    },
  };
}

export interface StartedFor {
  /** the plurality franchise and its starts */
  team: string; starts: number;
  /** every franchise that started him, in the order he first started for
   *  each. `withHolder` may append the franchise holding him now, at 0. */
  all: { team: string; starts: number }[];
}

export function startsBy(mw: Matchups, teams: Team[], span?: WeekSpan | null) {
  const ps = mw.playoff_start;
  const name = new Map<number, string>(teams.map(t => [t.roster_id, t.team]));
  // roster -> [starts, first week started]
  const per = new Map<string, Map<number, [number, number]>>();
  for (const [rid, list] of Object.entries(mw.teams)) {
    const r = Number(rid);
    for (const e of list) {
      if (e[0] >= ps) continue;                       // regular season only
      if (span && !inSpan(span, e[0])) continue;      // …and the week window
      for (const pid of e[4]) {
        // Sleeper writes "0" into a lineup slot nobody filled
        if (!pid || pid === "0") continue;
        const m = per.get(pid) ?? new Map<number, [number, number]>();
        const c = m.get(r);
        m.set(r, c ? [c[0] + 1, Math.min(c[1], e[0])] : [1, e[0]]);
        per.set(pid, m);
      }
    }
  }
  const out = new Map<string, StartedFor>();
  for (const [pid, m] of per) {
    let best = -1, n = 0;
    for (const [r, [c]] of m) if (c > n) { n = c; best = r; }
    if (best < 0) continue;
    const all = [...m]
      .sort((a, b) => a[1][1] - b[1][1] || b[1][0] - a[1][0])
      .map(([r, [c]]) => ({ team: name.get(r) ?? `#${r}`, starts: c }));
    out.set(pid, { team: name.get(best) ?? `#${best}`, starts: n, all });
  }
  return out;
}

/**
 * THE SEASON BEING PLAYED ALSO COUNTS WHO HOLDS HIM NOW. A player traded last
 * week has eight starts for his old franchise and none yet for his new one, so
 * the lineups alone still name the team that traded him away. The live roster
 * is the missing franchise; it joins the list at 0 starts. Free agency is not
 * a team: a player who was dropped keeps the one franchise he started for.
 */
export function withHolder(st: StartedFor | null, holder: string | null | undefined): StartedFor | null {
  if (!st || !holder || st.all.some(t => t.team === holder)) return st;
  return { ...st, all: [...st.all, { team: holder, starts: 0 }] };
}

/**
 * The sub-line's team for a season or a week window. One franchise is its
 * name. More than one is "2TM", "3TM", the Pro Football Reference convention
 * (Max, 2026-11-14), because any single name would be wrong for part of the
 * scope. Never started: whoever held him, then "FA".
 */
export function affilOf(st: StartedFor | null, held: string | null | undefined): string {
  if (!st) return held ?? "FA";
  return st.all.length > 1 ? `${st.all.length}TM` : st.all[0]?.team ?? st.team;
}

/* ========================================================================
   THE SCREEN
   ======================================================================== */

export default function Players() {
  const { meta, players, league } = useLeague();
  /* THE VALUE TENSE IS ONE LEAGUE'S FILES. Its population is dvi.json's —
     every player the model prices — so in a league the index runs skip there
     is no board at all, and the tense used to land on "The board didn't load",
     which is a claim about a fetch rather than about the pipeline. The Stats
     tense reads summary / matchups / teams, which every league on the board
     has, so that is where a league with no indices opens and the Value row in
     the View sheet says why it is disabled. */
  const caps = useLeagueCaps();
  const betaPath = useBetaPath();
  const rosterSeason = rosterSeasonOf(league);
  const latest = latestSeasonOf(meta);

  /**
   * EVERY SEASON, NEWEST FIRST — INCLUDING THE ONE BEING PLAYED (Max,
   * 2026-09-03).
   *
   * The roster season used to be withheld here, on the argument that an empty
   * column reads as a league that scored nothing. It does in the offseason and
   * it stops the moment week one is settled: the nightly build writes
   * summary.json, weekly.json and matchups.json for the current year as the
   * games happen, so the scope fills in behind the reader. Withholding it means
   * the board has nothing to say about the season everyone is actually
   * watching, all the way to January.
   *
   * `latest` still marks the newest SETTLED season and is what the sub-line and
   * the empty state read; the picker offers the whole list.
   */
  const played = useMemo(
    () => meta.seasons.slice().reverse(), [meta.seasons]);
  /* `allowAll` puts an All-time row at the top of the season picker without
     making it the default: the segment still opens on the newest settled
     season, which is what a reader almost always wants, and all-time is one tap
     further rather than a tense of its own. */
  /* THE BOARD OPENS ON STATS (Max, 2026-10-06): tapping Players lands on the
     newest season (the one being played), regular season, Maxalytics lens.
     Value is one tap away and is the tense a link has to name. */
  const [urlScope, setScope] = useScope(played, { allowAll: true, defaultHistory: true });
  /* Forced rather than redirected: the Value tense is the ABSENCE of the scope
     params (Scope.tsx — "a link to the site as it ships carries no setting that
     only means unchanged"), so a league with no price board opens on Stats
     without rewriting anyone's URL. */
  const scope: ScopeSel = caps.indices || urlScope.scope === "history"
    ? urlScope
    : { scope: "history", season: played[0] };
  const hist = scope.scope === "history";
  const season = hist ? scope.season : null;
  /** every settled season pooled into one row per player */
  const allTime = season === ALL_SEASONS;
  /** the single season a per-season query should read, or null in all-time */
  const oneSeason = hist && !allTime ? season : null;
  /* No champion/record note on the picker rows. It would be the right thing to
     show there and it costs a 217 KB franchises.json fetch this screen makes
     for nothing else; the League screen already holds that file and is where
     the note earns itself. */
  const seasons = useMemo(() => played.map(id => ({ id })), [played]);

  /* WHAT THIS SITTING REMEMBERS (Max, 2026-09-22): the position, the search,
     the phase, the lens, the three sort orders and the scroll position all
     survive a trip to a player page and back. See `useSticky` in ui.tsx for
     why this is the tab's storage and not the URL. Keyed by league so two
     leagues open in one tab do not trade settings. */
  const stick = (k: string) => `plx:${leagueSeg(league)}:${k}`;
  const [pos, setPos] = useSticky(stick("pos"), "ALL");
  const [q, setQ] = useSticky(stick("q"), "");

  /* ---- ADVANCED SEARCH (Max, 2026-09-16) --------------------------------
     Numeric criteria over facts the whole site knows — age, KTC, a best
     season's PPG — applied on top of the chips and the search box in either
     tense. In the URL like the scope (`?f=age<25,ktc>2500`), so a filtered
     board is a shareable one and Back undoes a criterion. */
  const loc = useLocation();
  const navF = useNavigate();
  /* ECR leaves the board after week 1 (useEcrShown): its column, its
     drawer figure, its filter, and any ECR criterion already in the URL */
  const ecrOn = useEcrShown();
  const filters = useMemo(
    () => parseFilters(new URLSearchParams(loc.search).get("f")).filter(f => ecrOn || f.field !== "ecr"),
    [loc.search, ecrOn]);
  /* PUSH, NOT REPLACE. `filters.ts` states the contract — "a board someone
     shows you should be the board they were looking at, and Back should undo a
     criterion" — and replacing the entry made the second half of that false:
     every criterion overwrote the last, so Back left the whole filtered board
     at once and, from the sheet, could not walk back through the criteria at
     all. This is the same call `Scope.tsx` makes for the tense, for the same
     reason: a change the reader made is a place they can back out of. */
  const setFilters = (fs: Filter[]) => {
    const qs = new URLSearchParams(loc.search);
    if (fs.length) qs.set("f", serializeFilters(fs)); else qs.delete("f");
    const str = qs.toString();
    /* A CRITERION IS A PLACE; A DIGIT IS NOT. The sheet's number field reports
       every keystroke, so typing "2500" pushed four entries and Back walked
       250, 25, 2 instead of undoing the criterion. When the criteria are the
       same ones (same fields, same operators, in the same order) and only a
       value moved, the entry is replaced; adding, removing or changing what a
       criterion asks still pushes. */
    const sameCriteria = fs.length === filters.length
      && fs.every((f, i) => f.field === filters[i].field && f.op === filters[i].op);
    navF({ pathname: loc.pathname, search: str ? `?${str}` : "" }, { replace: sameCriteria });
  };
  const [filterOpen, setFilterOpen] = useState(false);
  /* THE WEEK WINDOW (Max, 2026-09-28) — see weekSpan.ts. In the URL beside
     the criteria (`?wk=3-7`) and pushed the same way, so a narrowed board is a
     shareable one and Back widens it again. What the URL asks for is clamped
     to the weeks the season has settled further down, once matchups.json has
     said which those are. */
  const spanAsked = useMemo(
    () => parseSpan(new URLSearchParams(loc.search).get("wk")), [loc.search]);
  const setSpan = (sp: WeekSpan | null) => {
    const qs = new URLSearchParams(loc.search);
    if (sp) qs.set("wk", spanParam(sp)); else qs.delete("wk");
    const str = qs.toString();
    navF({ pathname: loc.pathname, search: str ? `?${str}` : "" });
  };
  const needs = filterNeeds(filters);
  /** the criteria this league's pipeline can actually answer. Offering "DVI ≥
   *  50" where no dvi.json is written is a control whose only outcome is an
   *  empty board reading "no match" — see `filterFieldsFor`. */
  const filterFields = useMemo(
    () => filterFieldsFor(caps).filter(k => ecrOn || k !== "ecr"), [caps, ecrOn]);
  const [open, setOpen] = useState<string | null>(null);

  /* WHICH HALF OF THE SEASON. A filter rather than a scope segment: the tense
     control already says WHICH YEARS, and stacking "when in the year" onto it
     would give one control two jobs and four segments. Regular season is the
     default because it is fourteen weeks against three and because it is the
     only phase in which the board's own WAR is defined league-wide. */
  const [phase, setPhase] = useSticky<Phase>(stick("phase"), "reg");
  /* WHICH MEASURES (Max, 2026-09-16): the box score, or usage and efficiency
     from nflverse. A lens over the same rows, not a filter — so it swaps the
     figure columns and leaves the population alone. The phase chips apply
     under it too: usage_stats.py sums the weekly table over the league's own
     regular season, bracket weeks and both, so the windows line up with the
     box score's. */
  const [measurePick, setMeasure] = useSticky<"box" | "usage">(stick("measure"), "usage");
  /* the lens in force, not the one remembered: the sticky default is "usage",
     and in a league without usage.json that left the disabled chip lit over a
     board showing the box score. */
  const measure = caps.usage ? measurePick : "box";
  /** the Maxalytics lens is on. Named "usage" in the code since the day it was
   *  built; the chip says Maxalytics (Max, 2026-09-17). It needs usage.json,
   *  which `usage_stats.py` writes for the home league only — without it every
   *  column on the lens is an em dash, so the lens is not offered. */
  const usage = hist && measure === "usage" && caps.usage;
  const [keyOpen, setKeyOpen] = useState(false);
  /* the search box, which is a row only while it is being used — and a
     remembered search is being used */
  const [findOpen, setFindOpen] = useState(q !== "");

  /* 900px, not style.css's 640px: the beta shell's own desktop breakpoint is
     where the nav bar becomes a rail and the tables gain their padding, and a
     board that grew columns at a different width than the shell changed shape
     would be two layouts crossing over in the middle. */
  const mobile = useMobile("(max-width: 899px)");

  /* One sort state per tense rather than one shared. The two column sets share
     only `war`, and a reader who ordered the price board by KTC has not said
     anything about how they want 2023 ordered — carrying it across would either
     drop to a default silently or apply a key the other tense does not have. */
  const cur = useSort<Key>("dvi", -1, stick("sort.value"));
  /* POINTS, not WAR (Max, 2026-09-17): WAR left this lens, and the box
     score's own headline is what he scored. */
  const hst = useSort<Key>("pts", -1, stick("sort.box"));
  const usg = useSort<Key>("war", -1, stick("sort.usage"));
  const s = usage ? usg : hist ? hst : cur;

  // The tense changing re-states every figure in the row, so an open drawer
  // would be answering the previous question. Sorting and filtering deliberately
  // do NOT close it: those re-order and narrow the same rows, and a drawer that
  // shut on every keystroke would make the search box unusable next to it.
  const tense = hist ? `h:${season}:${phase}:${measure}` : "c";
  useEffect(() => { setOpen(null); }, [tense]);

  /* ---- the three whole-league indexes the Stats board needs ---------------

     These are promise loaders rather than `useJson` hooks because each one
     reads EVERY season's files and folds them together — a shape `useJson`,
     which fetches one path, has no way to express. All three cache at module
     level, so a reader switching between 2023, 2025 and All-time pays for them
     once per page load.

     They are fetched only in the Stats tense. On the price board they would be
     four season-files of pure cost. */
  const [honors, setHonors] = useState<HonorIndex | null>(null);
  const [recs, setRecs] = useState<RecordIndex | null>(null);
  const [career, setCareer] = useState<Record<string, CareerSeason[]> | null>(null);
  /* THE ALL-TIME BOARD HAS NO `useJson` TO REPORT A DROPPED FETCH, so the
     loader's own rejection is the only signal that the population is never
     coming. Without this the screen says Loading… for the life of the page. The
     two indexes the season board also uses are NOT fatal: a season still has
     its summary.json, and a missing record index costs two columns, not a
     board. */
  const [careerErr, setCareerErr] = useState(false);
  const [post, setPost] = useState<PostSeasonIndex | null>(null);
  const [postErr, setPostErr] = useState(false);

  const [wins, setWins] = useState<WinShareIndex | null>(null);
  const [wkPts, setWkPts] = useState<WeekPointsIndex | null>(null);
  /* THE USAGE FILES, FOR THE SEASONS ON SCREEN. The comment here said these
     were "fetched the first time the lens is picked" and they were not: the
     effect fired on the Stats tense whatever the lens, over EVERY season,
     which is four files of ~165 KB each — and the box score reads exactly one
     figure out of them (snap share) for exactly one season. Scoped to the
     seasons in view: the loaders cache per (league, season list), so a narrower
     list is a smaller download and switching seasons costs one file. */
  const [usg_, setUsg] = useState<UsageIndex | null>(null);
  /* the load failed for a reason other than "no such file" (the loader turns
     that into an empty index). Without this the default lens waited on
     `usg_ != null` for the life of the page: "Loading…" with no way out. With
     it the board draws and the usage columns read the em dash. */
  const [usgErr, setUsgErr] = useState(false);
  const viewSeasons = useMemo(
    () => (allTime ? played : oneSeason ? [oneSeason] : []),
    [allTime, played, oneSeason]);
  useEffect(() => {
    if (!hist || !caps.usage || !viewSeasons.length) return;
    let live = true;
    setUsgErr(false);
    loadUsage(viewSeasons).then(u => { if (live) setUsg(u); })
      .catch(() => { if (live) setUsgErr(true); });
    return () => { live = false; };
  }, [hist, caps.usage, viewSeasons]);

  /* THE POOLED WEEK SCORES, ON DRAWER OPEN. Half a megabyte across four
     seasons, so it is not fetched with the board and not fetched at all in the
     single-season scope, which already pulls the one file it needs. `open`
     rather than the row id in the deps: the second drawer costs nothing. */
  useEffect(() => {
    if (!hist || !open || !viewSeasons.length) return;
    if (!allTime && phase !== "both") return;
    let live = true;
    loadWeekPoints(viewSeasons).then(w => { if (live) setWkPts(w); }).catch(() => {});
    return () => { live = false; };
  }, [hist, open, allTime, phase, viewSeasons]);

  useEffect(() => {
    if (!hist || !played.length) return;
    let live = true;
    /* HONORS STAY WHOLE-LEAGUE, and this is the one loader that must. The
       ELITE bar is a p98 of season WAR at each position POOLED OVER EVERY
       SEASON (lib/honors) — one twelve-team season is far too thin a
       population for a 98th percentile, and a bar recomputed per scope would
       move under a player's feet every time the reader changed year. So it is
       scoped to the league, not to the view, on purpose. The files it reads
       beyond the ones this board already holds are the other seasons'
       summaries and brackets. */
    loadHonors(played).then(h => { if (live) setHonors(h); }).catch(() => {});
    return () => { live = false; };
  }, [hist, played]);

  useEffect(() => {
    if (!hist || !viewSeasons.length) return;
    let live = true;
    /* THE SEASONS IN VIEW, NOT EVERY SEASON. Both of these are read back
       season by season — `recordsOf(recs, pid, [season])`, `winShareOf(wins,
       pid, [season])` — with no cross-season derivation anywhere in either, so
       a single-season board was pulling three extra matchups files (100-200 KB
       each) and three extra win-share files to look at one year. */
    loadRecords(viewSeasons).then(r => { if (live) setRecs(r); }).catch(() => {});
    /* NOT FATAL IF IT DROPS. winshare.json is newer than the seasons around it
       and a deploy can be missing one; the column reads the em dash for that
       season and the rest of the board stands. */
    loadWinShare(viewSeasons).then(w => { if (live) setWins(w); }).catch(() => {});
    return () => { live = false; };
  }, [hist, viewSeasons]);

  useEffect(() => {
    if (phase === "reg" || !hist || !viewSeasons.length) return;
    let live = true;
    setPostErr(false);
    // The index in hand belongs to the seasons it was built for. Left in
    // place while the next one loads, a move from 2025 to 2024 read "2024 has
    // no bracket yet" off 2025's index until the fetch landed, and for good
    // if it failed (the error arm needs the rows to be null).
    setPost(null);
    // same rule: `postseasonOf` is read per season, so the index only needs the
    // seasons the board is pooling
    loadPostseason(viewSeasons)
      .then(p => { if (live) setPost(p); })
      .catch(() => { if (live) setPostErr(true); });
    return () => { live = false; };
  }, [phase, hist, viewSeasons]);

  useEffect(() => {
    // the career index: all-time's population, and any season criterion's facts
    if ((!allTime && !needs.career) || !played.length) return;
    let live = true;
    setCareerErr(false);
    loadCareer(played)
      .then(c => { if (live) setCareer(c); })
      .catch(() => { if (live) setCareerErr(true); });
    return () => { live = false; };
  }, [allTime, played, needs.career]);

  /* ---- CURRENT: the price board's sources ------------------------------- */

  const dviQ = useDviQuery();
  const cviQ = useCviQuery();
  // YEAR-1 projected WAR, not the 3-year total: on a board beside PPG and
  // CVI, "Proj WAR" reads as next season (settled with Max, 2026-08-31).
  //
  // …and in week 4 of that season it reads as THIS season, which is four
  // settled weeks plus ten fourteenths of a projection, not fourteen. So the
  // cell carries `outlook` (lib/outlook) rather than the raw year-1 rate, the
  // header and the band say so, and the column sorts by what it prints. With
  // no `inseason` block in the matrix — the offseason, and all data built
  // before 2026-09-21 — `outlook` IS the full-season figure and nothing here
  // changes. Everything that PRICES a player keeps `useProjWar1`.
  const ol = useOutlook1();
  /* projections_matrix.json is already in flight for `ol`; reading it
     directly costs one more `.then` on the same cached promise and is what
     supplies age and the analog curve, neither of which the index files carry.
     The three model files are NOT gated on the tense the way the market files
     below are: useDvi/useCvi/useOutlook1 have no "don't fetch" form, and forking
     the projection-model logic into this screen to get one would put a second
     publisher on the number the masthead control drives. */
  /* …unless a filter asks: an age or KTC criterion on the Stats board needs
     the price board's files, and fetches only the ones it names */
  const mxQ = useJson<MatrixFile>(hist && !needs.matrix ? null : "projections_matrix.json");
  const valsQ = useJson<Values>(hist && !needs.market ? null : "data/values.json", "globalDaily");
  const ecrQ = useJson<EcrFile>(hist && !needs.ecr ? null : "data/ecr.json", "globalDaily");
  const rosQ = useJson<Team[]>(hist ? null : `${rosterSeason}/teams.json`);

  const curPop = useMemo<Row[] | null>(() => {
    const dvi = dviQ.data, cvi = cviQ.data;
    if (hist || !dvi || !cvi) return null;
    // the file can hold more than one format, so the slug is read rather than
    // hardcoded
    const slug = Object.keys(ecrQ.data?.formats ?? {})[0];
    const owners = rosQ.data ? ownerOf(rosQ.data) : {};
    const mx = new Map<string, MatrixRow>(
      (mxQ.data?.players ?? []).map(p => [p.pid, p]));
    // the population is the INDEX's, not the roster's: DVI prices every player
    // the model covers, and a board that only listed the rostered ones could
    // not answer "is there anything on waivers"
    return Object.entries(dvi.players).map(([pid, d]): Row => {
      const v = valsQ.data?.players?.[pid];
      const m = mx.get(pid);
      return {
        kind: "cur",
        pid, name: d.name, pos: d.pos,
        affil: owners[pid] ?? null,
        nfl: players[pid]?.[2] ?? "",
        owner: owners[pid] ?? null,
        age: m?.age ?? null,
        analog: m?.has_analog ? m.totals?.analog_composite ?? null : null,
        f: {
          dvi: d.dvi,
          cvi: cvi.players[pid]?.cvi ?? null,
          war: ol.rows[pid]?.outlook ?? null,
          // through ktcOf, never row.ktc: KTC publishes four ladders and this
          // league sits on one of them (meta.tep). Reading the base column
          // prices a TE-premium league's tight ends in the wrong market.
          ktc: ktcOf(v, meta.tep),
          fc: v?.fc ?? null,
          ecr: slug ? ecrQ.data?.players?.[pid]?.[slug]?.ecr ?? null : null,
        },
      };
    });
  }, [hist, dviQ.data, cviQ.data, ecrQ.data, valsQ.data, rosQ.data, mxQ.data,
    ol, players, meta.tep]);

  /* ---- STATS: one settled season ---------------------------------------- */

  const sumQ = useJson<SummaryRow[]>(oneSeason ? `${oneSeason}/summary.json` : null);
  const hTeamQ = useJson<Team[]>(oneSeason ? `${oneSeason}/teams.json` : null);
  const mwQ = useJson<Matchups>(oneSeason ? `${oneSeason}/matchups.json` : null);
  /** the regular-season weeks this season has settled — the window's options */
  const weeks = useMemo(() => playedWeeks(mwQ.data), [mwQ.data]);
  /** the window narrows ONE season's regular season: not a career and not the
   *  bracket. Both lenses — Maxalytics folds usage_weekly.json's raw weeks
   *  over it (lib/usage `usageOfWeeks`, Max 2026-09-28). */
  const weekable = hist && !!oneSeason && phase === "reg";
  const wspan = useMemo(
    () => (weekable ? effectiveSpan(spanAsked, weeks) : null),
    [weekable, spanAsked, weeks]);
  /* THE WEEKLY USAGE FILE, only while a window is set and only where usage
     is published. A missing file (a deploy from before the pipeline wrote it)
     leaves the usage figures as the em dash and says why on the band. */
  const [usgWk, setUsgWk] = useState<UsageWeeklyFile | null>(null);
  const [usgWkErr, setUsgWkErr] = useState(false);
  useEffect(() => {
    setUsgWk(null); setUsgWkErr(false);
    if (!wspan || !oneSeason || !caps.usage) return;
    let live = true;
    loadUsageWeekly(oneSeason)
      .then(f => { if (live) setUsgWk(f); })
      .catch(() => { if (live) setUsgWkErr(true); });
    return () => { live = false; };
  }, [!!wspan, oneSeason, caps.usage]);
  /* weekly.json is 140 KB and answers exactly one figure in the drawer, so it
     is fetched when a drawer is open and not before. Opening a second row keeps
     the same path, so the file is fetched once per season, not once per tap.
     A week window is the other reader: it IS the window's population. */
  const wkQ = useJson<Weekly>(oneSeason && (open || wspan) ? `${oneSeason}/weekly.json` : null);
  /* THE BYE FLAGS, on the same trigger. A few KB beside weekly.json's 140, and
     without it every bye in the season strip reads as a missing week — which is
     a different fact and the one thing that grid exists to keep apart. */
  const absQ = useJson<Absences>(oneSeason && open ? `${oneSeason}/absence.json` : null);

  const histPop = useMemo<Row[] | null>(() => {
    const sum = sumQ.data;
    // `oneSeason` in the guard, not just the files: on the tap that switches to
    // all-time the season queries still hold the previous season's data for a
    // render, and building rows against a null season would key the record and
    // honor lookups on nothing.
    if (!sum || !oneSeason || !hTeamQ.data || !mwQ.data) return null;
    if (wspan && !wkQ.data) return null;
    /* THE WINDOW'S ROWS, in summary.json's own shape, so everything below —
       the finish, the affiliation, the columns — reads one tuple whichever
       board this is. WAA (slot 5) and VoWP are not on the board and are left
       out rather than summed into something nobody reads. */
    const src: SummaryRow[] = wspan
      ? sum.flatMap((r): SummaryRow[] => {
        const l = spanLine(wkQ.data?.[r[0]], wspan);
        return l ? [[r[0], r[1], l.gp, l.pts, l.ppg, 0, l.war, l.sdv ?? undefined]] : [];
      })
      : sum;
    const spanWl = wspan ? spanRecords(mwQ.data, wspan) : null;
    /* POSITION FINISH — rank within position by that season's POINTS, over
       every row in the file. Computed before the games floor below, because a
       finish is a fact about the season and not about this board's inclusion
       rule, and by points rather than by the active sort, because "WR6" means
       the sixth-best scoring receiver to everyone who has ever played fantasy
       football. The badge on the row means the other thing, which is why the
       drawer labels this one. */
    const finish = new Map<string, number>();
    const seen: Record<string, number> = {};
    for (const r of src.slice().sort((a, b) => b[3] - a[3])) {
      seen[r[1]] = (seen[r[1]] ?? 0) + 1;
      finish.set(r[0], seen[r[1]]);
    }
    const started = startsBy(mwQ.data, hTeamQ.data, wspan);
    /* WHO HELD HIM, for the rows `started` has nothing for. End-of-season
       rosters in a settled year; the live ones in the year being played, which
       is the season this fallback was asked for. */
    const held = ownerOf(hTeamQ.data);
    // the season being played: teams.json there is the live rosters
    const liveSeason = String(oneSeason) === String(rosterSeason);
    // WAR is optional in the row tuple and a row missing it arithmetics into
    // NaN, which sorts unpredictably. Drop the row rather than zeroing it.
    const all = src.filter(r => typeof r[6] === "number").map((r): Row => {
      const [pid, p, gp, pts, ppg, , war, sdv] = r;
      const st = liveSeason
        ? withHolder(started.get(pid) ?? null, held[pid])
        : started.get(pid) ?? null;
      /* The two records for THIS season. `recs` is still null on the first
         render after a scope change, which is why both columns are nullable
         figures rather than a zeroed record: "not read yet" and "never won a
         week" must not print the same thing. */
      const wl = spanWl
        ? spanWl.get(pid) ?? { start: emptyWL(), roster: emptyWL() }
        : recordsOf(recs, pid, [oneSeason!]);
      return {
        kind: "hist",
        pid, name: pInfo(players, pid)[0], pos: p,
        // never started, still somebody's: the roster, then free agency. Only
        // the drawer's "Started for" is allowed to come up empty here.
        affil: affilOf(st, held[pid]),
        sdv: typeof sdv === "number" ? sdv : null,
        warG: gp ? war / gp : null,
        finish: finish.get(pid) ?? 0,
        started: st,
        wl,
        f: {
          gp, pts, ppg, war,
          ws: wspan
            ? spanWinShare(wins?.byPlayer[pid]?.[oneSeason]?.wk, wspan, wlGames(wl.start))
            : winShareOf(wins, pid, [oneSeason]),
          wls: wlByWins(wl.start),
          wlr: wlByWins(wl.roster),
        },
        alt: { wls: wlByLosses(wl.start), wlr: wlByLosses(wl.roster) },
        text: {
          wls: wlText(wl.start) ?? undefined,
          wlr: wlText(wl.roster) ?? undefined,
        },
        // a season's honors are a fact about the season, not about a window
        marks: !wspan && honors?.byPlayer[pid]?.[oneSeason!]?.length
          ? honorTotals([{ season: oneSeason!, keys: honors.byPlayer[pid][oneSeason!] }])
          : undefined,
      };
    });
    /* NO GAMES FLOOR (Max, 2026-09-03). The classic board drops anyone under
       45% of the season's maximum games, on the argument that a two-game cameo
       at 22 PPG outranks everyone who played a full year. That is true of PPG
       and of nothing else on this board — GP is a column, the records state
       their own sample, and WAR and win share are totals that a short season
       cannot inflate. Every player the season scored is listed; the reader can
       see the sample and decide. */
    return all;
  }, [sumQ.data, hTeamQ.data, mwQ.data, players, recs, honors, wins, oneSeason, rosterSeason,
    wspan, wkQ.data]);

  /* ---- STATS: every settled season at once ------------------------------
     One row per player, totals rather than a season. `loadCareer` has already
     folded every summary.json into per-player season rows with the position
     rank and the honors attached, so this is arithmetic over that rather than
     a second pass at the files. */

  const allPop = useMemo<Row[] | null>(() => {
    if (!allTime || !career) return null;
    /* NO GAMES FLOOR here either — same call as the season board above. GP is
       a column and the records carry their own samples, so a one-week career
       is visible as one rather than hidden. */
    const out: Row[] = [];
    for (const [pid, rows] of Object.entries(career)) {
      if (!rows.length) continue;
      const gp = rows.reduce((a, r) => a + r.gp, 0);
      const pts = rows.reduce((a, r) => a + r.pts, 0);
      const war = rows.reduce((a, r) => a + r.war, 0);
      const wl = recordsOf(recs, pid, played);
      /* THE MOST RECENT SEASON'S POSITION. `career` rows are newest first, and
         a player who moved (a tight end lined up at wide receiver, a Sleeper
         reclassification) is listed where the league last had him — the same
         answer the Current board gives. */
      const pos = rows[0].pos;
      const best = rows.reduce<{ season: string; war: number } | null>(
        (b, r) => (b == null || r.war > b.war ? { season: r.season, war: r.war } : b), null);
      const peak = rows.reduce<number | null>(
        (b, r) => (r.posRank != null && (b == null || r.posRank < b) ? r.posRank : b), null);
      const marks = honorTotals(playerHonors(honors, pid));
      out.push({
        kind: "all",
        pid, name: pInfo(players, pid)[0], pos,
        // A career has no one franchise, and naming the last one would read as
        // "his team". The seasons count goes here instead.
        affil: `${rows.length} season${rows.length === 1 ? "" : "s"}`,
        seasons: rows.length,
        best, peak, wl,
        f: {
          gp, pts, ppg: gp ? pts / gp : null, war,
          ws: winShareOf(wins, pid, played),
          wls: wlByWins(wl.start),
          wlr: wlByWins(wl.roster),
        },
        alt: { wls: wlByLosses(wl.start), wlr: wlByLosses(wl.roster) },
        text: {
          wls: wlText(wl.start) ?? undefined,
          wlr: wlText(wl.roster) ?? undefined,
        },
        marks: marks.length ? marks : undefined,
      });
    }
    return out;
  }, [allTime, career, recs, honors, wins, players, played]);

  /* ---- STATS · PLAYOFFS -------------------------------------------------
     One row per player who took the field in the winners bracket, over one
     season or every one. The population is far smaller than the regular
     season's by construction — six rosters, three weeks — so there is no games
     floor here: a one-game sample IS the postseason, and filtering it out
     would leave nothing. The reader's floor is the start filter instead. */

  /** the same list the indexes above are loaded over — the seasons on screen */
  const postSeasons = viewSeasons;

  const postPop = useMemo<Row[] | null>(() => {
    if (phase !== "post" || !hist || !post) return null;
    const out: Row[] = [];
    for (const pid of Object.keys(post.byPlayer)) {
      const p = postseasonOf(post, pid, postSeasons);
      if (!p) continue;
      const seasons = postSeasons.filter(s => post.byPlayer[pid]?.[s]).length;
      out.push({
        kind: "post",
        pid, name: pInfo(players, pid)[0],
        pos: dviQ.data?.players[pid]?.pos ?? players[pid]?.[1] ?? "?",
        // one season names the franchise he played it for; a pooled row cannot,
        // so it states how many postseasons it is summing
        affil: allTime
          ? `${seasons} postseason${seasons === 1 ? "" : "s"}`
          : p.team,
        seasons, byes: p.byes,
        wl: { start: p.start, roster: p.roster },
        f: {
          // a player who only ever sat a bye has a record and no game — never
          // a zero, which would read as "played and scored nothing"
          gp: p.gp || null,
          pts: p.gp ? p.pts : null,
          ppg: p.gp ? p.pts / p.gp : null,
          war: p.war,
          ws: p.ws,
          wls: wlByWins(p.start),
          wlr: wlByWins(p.roster),
        },
        alt: { wls: wlByLosses(p.start), wlr: wlByLosses(p.roster) },
        text: {
          wls: wlText(p.start) ?? undefined,
          wlr: wlText(p.roster) ?? undefined,
        },
        marks: allTime
          ? (honorTotals(playerHonors(honors, pid)).length
            ? honorTotals(playerHonors(honors, pid)) : undefined)
          : (oneSeason && honors?.byPlayer[pid]?.[oneSeason]?.length
            ? honorTotals([{ season: oneSeason, keys: honors.byPlayer[pid][oneSeason] }])
            : undefined),
      });
    }
    return out;
  }, [phase, hist, post, postSeasons, allTime, oneSeason, honors, players, dviQ.data]);

  /* ---- STATS · BOTH ------------------------------------------------------
     The regular-season board with the bracket added to it, row by row. Built
     ON TOP of whichever regular-season population is in force rather than as a
     third builder: the season and all-time halves already know how to pool
     summaries, honors and records, and a second copy of that would be a second
     place for the Both board to disagree with the Regular one. */

  const bothPop = useMemo<Row[] | null>(() => {
    if (phase !== "both" || !hist) return null;
    const base = allTime ? allPop : histPop;
    if (!base || !post) return null;

    const half = (gp: number, pts: number, war: number | null, ws: number | null,
      start: WL, roster: WL): Half => ({ gp, pts, war, ws, start, roster });

    const out: Row[] = [];
    const seen = new Set<string>();
    for (const b of base) {
      if (b.kind !== "hist" && b.kind !== "all") continue;
      seen.add(b.pid);
      const p = postseasonOf(post, b.pid, postSeasons);
      const reg = half(b.f.gp ?? 0, b.f.pts ?? 0, b.f.war ?? null, b.f.ws ?? null,
        b.wl.start, b.wl.roster);
      const ps = p ? half(p.gp, p.pts, p.war, p.ws, p.start, p.roster) : null;
      out.push(combine(b.pid, b.name, b.pos, b.affil, b.marks, reg, ps,
        b.kind === "all" ? b.seasons : 1));
    }
    /* A PLAYOFF-ONLY ROW. summary.json lists who SCORED in the regular season,
       so a body added in week 15 and started in the bracket is in the postseason
       index and nowhere in `base`. His regular half is genuinely empty, which is
       a different fact from zero and is what the null `reg` totals print. */
    for (const pid of Object.keys(post.byPlayer)) {
      if (seen.has(pid)) continue;
      const p = postseasonOf(post, pid, postSeasons);
      if (!p) continue;
      out.push(combine(pid, pInfo(players, pid)[0],
        dviQ.data?.players[pid]?.pos ?? players[pid]?.[1] ?? "?",
        allTime ? "0 seasons" : p.team,
        allTime
          ? (honorTotals(playerHonors(honors, pid)).length
            ? honorTotals(playerHonors(honors, pid)) : undefined)
          : undefined,
        half(0, 0, null, null, emptyWL(), emptyWL()),
        half(p.gp, p.pts, p.war, p.ws, p.start, p.roster), 0));
    }
    return out;
  }, [phase, hist, allTime, allPop, histPop, post, postSeasons, honors, players,
    dviQ.data]);

  /* ---- order, rank, filter --------------------------------------------- */

  const boxPop = hist
    ? (phase === "both" ? bothPop
      : phase === "post" ? postPop
        : allTime ? allPop : histPop)
    : curPop;
  /* THE USAGE LENS'S ROWS: every player the season scored, with the phase's
     usage figures merged onto `f` — one season's row as it stands, a
     games-weighted pool over all-time. The base is the regular-season
     population in every phase: the box score's Playoffs board lists bracket
     starters because that is who has a bracket line, but weeks 15-17 usage is
     a fact about every player who touched the ball in them. Merged here
     rather than in the three builders above so the lens is one place. */
  const usagePop = useMemo<Row[] | null>(() => {
    if (!usage) return null;
    const base = allTime ? allPop : histPop;
    if (!base) return null;
    /* WAR AND WS FOLLOW THE PHASE TOO (Max, 2026-10-07). The base is the
       regular-season population, so under Playoffs or Both these two used to
       stay regular-season figures beneath a "Playoff WAR" heading — Bijan 2025
       read 1.40 here against 0.46 on the box score's Playoffs board. They now
       come off that board's own rows (postPop / bothPop), so the two lenses
       quote one number; a player with no bracket line reads the em dash. */
    const phaseRows = phase === "post" ? postPop : phase === "both" ? bothPop : null;
    const phased = phase !== "reg" && !wspan;
    // wait for the bracket index; if it failed, the two read the em dash
    if (phased && !phaseRows && !postErr) return null;
    const phaseOf = new Map((phaseRows ?? []).map(r => [r.pid, r]));
    return base.map(r => {
      const u = wspan
        ? usageOfWeeks(usgWk, r.pid, wk => inSpan(wspan, wk))
        : usageOf(usg_, r.pid, viewSeasons, phase);
      // the row's own box-score figures stay: WAR and WS lead this lens too
      const f: Row["f"] = { ...r.f };
      if (phased) {
        const pr = phaseOf.get(r.pid);
        f.war = pr?.f.war ?? null;
        f.ws = pr?.f.ws ?? null;
      }
      for (const k of Object.keys(f)) if (k in USAGE_LABEL) delete f[k as UsageKey];
      if (u) for (const [k, v] of Object.entries(u)) if (k !== "g") f[k as UsageKey] = v as number;
      return { ...r, f };
    });
  }, [usage, allTime, allPop, histPop, usg_, viewSeasons, phase, wspan, usgWk, postPop, bothPop, postErr]);
  /* THE BOX SCORE BORROWS ONE FIGURE from the same file: snap share, merged
     onto the league rows under the phase in force. Until usage.json lands
     the column reads the em dash and nothing else waits on it. */
  const snapPop = useMemo<Row[] | null>(() => {
    if (!hist || usage || !boxPop) return boxPop;
    // under a week window, the window's own snap share off the weekly file
    if (wspan) {
      if (!usgWk) return boxPop;
      return boxPop.map(r => {
        const v = usageOfWeeks(usgWk, r.pid, wk => inSpan(wspan, wk))?.snap_pct;
        return v == null ? r : { ...r, f: { ...r.f, snap_pct: v } };
      });
    }
    if (!usg_) return boxPop;
    return boxPop.map(r => {
      const v = usageOf(usg_, r.pid, viewSeasons, phase)?.snap_pct;
      return v == null ? r : { ...r, f: { ...r.f, snap_pct: v } };
    });
  }, [hist, usage, boxPop, usg_, viewSeasons, phase, wspan, usgWk]);
  const population = usage ? usagePop : snapPop;
  /* The box score's snap-share column is one figure borrowed from usage.json,
     so it goes where that file does. A column that is an em dash in every row
     of every season is not a column. */
  const snapCol = caps.usage;
  const histCols = useMemo(
    () => (snapCol ? HIST_COLS : HIST_COLS.filter(c => c.id !== "snap_pct")),
    [snapCol]);
  const histGrps = useMemo(
    () => (snapCol ? HIST_GRPS : [{ label: "Production", span: 3 }, ...HIST_GRPS.slice(1)]),
    [snapCol]);
  /** THE HEADER FOLLOWS THE FIGURE. Mid-season the Current tense's WAR cell is
   *  an outlook, not a full-season projection, so the header stops claiming
   *  otherwise; `short` stays "WAR" because the phone strip has 66px a segment
   *  and the band above it already names the split. */
  const curCols = useMemo(
    () => (ol.inseason
      ? CUR_COLS.map(c => (c.id === "war" ? { ...c, label: "WAR pace" } : c))
      : CUR_COLS).filter(c => ecrOn || c.id !== "ecr"),
    [ol.inseason, ecrOn]);
  const curGrps = useMemo(
    () => (ecrOn ? CUR_GRPS : CUR_GRPS.filter(g => g.label !== "Redraft")), [ecrOn]);
  const cols = usage ? maxaCols(pos) : hist ? histCols : curCols;
  const grps = usage ? maxaGrps(pos) : hist ? histGrps : curGrps;
  /** the micro line's preferred keys; the strip itself carries every column */
  const strip = usage ? maxaStrip(pos) : hist ? HIST_STRIP : CUR_STRIP;
  const stripAll: Key[] = cols.map(c => c.id);
  /* the lit segment scrolls into view when the key changes — a sort picked
     from the desktop header, or a lens change, must not leave the strip
     showing four keys and lighting none of them */
  const stripRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    stripRef.current?.querySelector<HTMLElement>(".v3-lens button.on")
      ?.scrollIntoView({ inline: "nearest", block: "nearest" });
  }, [s.sort, usage, pos, mobile]);

  /* Sort the whole population, assign rank within position off that order, THEN
     filter — so RB4 is still RB4 inside the RB-only view. The ranks live in a
     map rather than on the row objects: a memo that mutates its input is a memo
     whose output depends on how many times it ran. */
  /* A RECORD COLUMN'S SECOND CLICK CHANGES THE KEY, NOT THE DIRECTION. `useSort`
     only knows about a direction, so this is where the flag on it is read as
     "the other quantity": both record keys are read descending, and `dir === 1`
     picks the by-losses one out of `alt`. Every other column keeps the ordinary
     flip. */
  const byLosses = RECORD_KEYS.has(s.sort) && s.dir === 1;
  /* A POSITION CHANGE CAN ORPHAN THE USAGE SORT: carry share is an RB column
     and nothing else's. Sorting by a key the board no longer shows would order
     the rows invisibly, so the sort falls back to the common key. */
  useEffect(() => {
    if (usage && !cols.some(c => c.id === s.sort)) s.onSort("war");
    // a remembered ECR sort, once ECR has left the board
    else if (!usage && !hist && !cols.some(c => c.id === s.sort)) s.onSort("dvi");
  }, [usage, hist, cols, s]);

  const ordered = useMemo(() => {
    if (!population) return null;
    const sorted = byLosses
      ? sortBy(population, r => r.alt?.[s.sort] ?? null, -1)
      : sortBy(population, r => r.f[s.sort] ?? null, s.dir);
    const seen: Record<string, number> = {};
    const posRank = new Map<string, number>();
    for (const r of sorted) {
      seen[r.pos] = (seen[r.pos] ?? 0) + 1;
      posRank.set(r.pid, seen[r.pos]);
    }
    return { sorted, posRank };
  }, [population, s.sort, s.dir, byLosses]);

  /* NO MINIMUM-STARTS FILTER (Max, 2026-09-03). The question one would have
     answered — who starts a lot and still loses — is the record columns' second
     sort key: click Started twice and the board orders by losses, most first,
     so 21-16 leads 30-15 and nobody has to pick a threshold. A filter would
     have needed a scope-aware set of steps and a rule for resetting them, to do
     worse. */
  /* THE FACTS INDEX: one row per player, every field a criterion can ask
     about, from whichever files are in hand. Built only while a filter is
     set; a board with no criteria never pays for it. */
  const facts = useMemo<FactsIndex | null>(() => {
    if (!filters.length) return null;
    const out: FactsIndex = {};
    const at = (pid: string) => (out[pid] ??= {});
    const slug = Object.keys(ecrQ.data?.formats ?? {})[0];
    for (const [pid, d] of Object.entries(dviQ.data?.players ?? {})) at(pid).dvi = d.dvi;
    for (const [pid, c] of Object.entries(cviQ.data?.players ?? {})) at(pid).cvi = c.cvi;
    for (const m of mxQ.data?.players ?? []) if (m.age != null) at(m.pid).age = m.age;
    // the DISPLAYED figure, so "Proj WAR ≥ 0.5" cuts on the number in the cell
    for (const [pid, r] of Object.entries(ol.rows)) at(pid).pwar = r.outlook;
    for (const [pid, v] of Object.entries(valsQ.data?.players ?? {})) {
      const k = ktcOf(v, meta.tep);
      if (k != null) at(pid).ktc = k;
      if (v.fc != null) at(pid).fc = v.fc;
    }
    if (slug) for (const [pid, e] of Object.entries(ecrQ.data?.players ?? {})) {
      const r = e?.[slug]?.ecr;
      if (r != null) at(pid).ecr = r;
    }
    for (const [pid, rows] of Object.entries(career ?? {})) Object.assign(at(pid), seasonFacts(rows));
    return out;
  }, [filters.length, dviQ.data, cviQ.data, mxQ.data, ol, valsQ.data, ecrQ.data, career, meta.tep]);
  /* a criterion whose file has not landed yet must not empty the board for a
     frame and call it "no match" */
  const factsReady = !filters.length || (
    (!needs.matrix || !!mxQ.data) && (!needs.market || !!valsQ.data)
    && (!needs.ecr || !!ecrQ.data) && (!needs.career || !!career));

  const rows = useMemo(() => {
    if (!ordered) return null;
    const needle = q.trim().toLowerCase();
    return ordered.sorted.filter(r =>
      (pos === "ALL" || r.pos === pos) &&
      (!needle || r.name.toLowerCase().includes(needle)) &&
      (!filters.length || passes(facts?.[r.pid], filters)));
  }, [ordered, pos, q, filters, facts]);

  /* ---- the phone row's demoted keys ------------------------------------ */

  /* The strip keys the reader did NOT pick, CAPPED AT TWO (Max, 2026-09-03).
     Three of them — "WS 5.20 PPG 23.52 W-L S 25-27" — ran to half the row's
     width, and everything that line takes comes out of the name beside it. Two
     pairs leave the identity cell enough to render a full name, which is the
     thing a reader is actually looking for; the third value is one tap away in
     the drawer and is a column on the desktop board.

     GP fills the last slot when there is one — it is the sample size behind
     every other figure on the Stats row and is never a phone sort key, so it
     can never compete with the picked one. */
  /* GP AND PPG, ALWAYS, IN THE STATS TENSE (Max, 2026-09-17). The line used
     to carry whichever strip keys the sort had displaced, so two rows stated
     different facts depending only on how the board happened to be ordered —
     and ordering by a record put "W-L S 12-2" under the lead figure, where a
     record reads as a statistic it is not. These two are the sample and the
     rate behind whatever is leading, and neither is ever the lead itself, so
     they never compete with the picked key. */
  const micro = useMemo<Key[]>(
    () => (hist
      ? (["gp", "ppg"] as Key[]).filter(k => k !== s.sort)
      : strip.filter(k => k !== s.sort).slice(0, 2)),
    [strip, s.sort, hist]);

  const ready = factsReady && (hist
    ? rows != null && (!usage || usg_ != null || usgErr)
      && (!usage || !wspan || usgWk != null || usgWkErr)
    : rows != null && ![dviQ, cviQ, mxQ, valsQ, ecrQ, rosQ].some(x => x.loading));

  /* THE SCROLL POSITION, saved when the screen is left and put back when Back
     brings the reader here. Saved in the unmount cleanup, which runs before
     the shell's own scroll-to-top for the incoming page; restored only on a
     POP (Back, Forward) and only once the rows are on the page, since a
     scroll into an empty board lands at the top regardless. A fresh visit by
     tab or link starts at the top like any other screen. */
  const navType = useNavigationType();
  useEffect(() => () => { writeSticky(stick("y"), window.scrollY); },
    []);
  const restoredY = useRef(navType !== "POP");
  useEffect(() => {
    if (restoredY.current || !ready) return;
    restoredY.current = true;
    const y = readSticky<number>(stick("y"));
    if (typeof y === "number" && y > 0) window.scrollTo(0, y);
  }, [ready]);

  /* A FAILED FETCH IS NOT A SLOW ONE. Without this the board says Loading…
     for the life of the page whenever one of its files drops.

     Stated as "everything settled and there is still no population" rather than
     as "some query errored", because an error is not always fatal here:
     `useDviQuery` reports the missing index_models.json that sent it to the
     dvi.json fallback, and that fallback usually lands. The population is the
     honest test of whether the board can be drawn. */
  /* The Both board reads the season files too — its regular half is the same
     population — so only the Playoffs board is free of them. */
  /* ...unless the lens is usage, whose base is the regular-season population
     in EVERY phase (`usagePop`): there a dropped summary.json under Playoffs
     left `rows` null with nothing in this list to report it, and the board
     said "Loading…" for good. */
  const queries = hist
    ? (allTime || (phase === "post" && !usage) ? [] : [sumQ, hTeamQ, mwQ, ...(wspan ? [wkQ] : [])])
    : [dviQ, cviQ, mxQ, valsQ, ecrQ, rosQ];
  const failed = rows == null
    && ((phase !== "reg" && postErr)
      || (allTime && phase !== "post" && careerErr)
      || (!queries.some(x => x.loading) && queries.some(x => x.error)));

  /* Two identity columns plus the figure columns on desktop; spine, identity
     and the one figure cell on a phone. The drawer spans whatever that is. */
  const span = mobile ? 3 : 2 + cols.length;
  const colOf = (id: Key) => cols.find(c => c.id === id)!;
  /* The micro line names GP and PPG whether or not the lens in force carries
     them as columns — under Maxalytics it does not — so its label cannot be
     read out of `cols` the way a column's is. */
  const MICRO_LABEL: Partial<Record<Key, string>> = { gp: "GP", ppg: "PPG" };
  const microLabel = (id: Key) => {
    const c = cols.find(x => x.id === id);
    return (MICRO_LABEL[id] ?? c?.short ?? c?.label ?? String(id)).toUpperCase();
  };

  const scopeCtl = (
    <ScopeControl value={scope} onChange={setScope} seasons={seasons}
      currentLabel="Value" historyLabel="Stats" allTime pickOnReturn
      sheetTitle="Season and phase"
      suffix={PHASES.find(p => p.id === phase)!.label}
      extra={close => (
        <>
          <div className="plx-vgrp">Phase</div>
          {PHASES.map(p => (
            <SheetRow key={p.id} name={p.label} on={phase === p.id}
              mark={phase === p.id ? "Here" : undefined}
              onClick={() => { setPhase(p.id); close(); }} />
          ))}
        </>
      )} />
  );
  const findFilter = (
    <>
      {/* TEXT, NOT ICONS. The board has none anywhere else, and two glyphs
          here would be the first — a magnifier and a funnel are exactly the
          decoration this shell has spent three months not having. */}
      <button type="button" className={`plx-txtbtn${q ? " on" : ""}`}
        aria-expanded={findOpen} onClick={() => setFindOpen(v => !v)}>
        {q ? `Find · ${q}` : "Find"}
      </button>
      <button type="button" className={`plx-txtbtn${filters.length ? " on" : ""}`}
        onClick={() => setFilterOpen(true)}>
        {filters.length ? `Filter · ${filters.length}` : "Filter"}
      </button>
    </>
  );

  return (
    <>
      {/* THE MARK SPRITE, mounted once. Every <HonorMark> on the board is a
          <use> against these symbols, so the shapes exist a single time on the
          page however many rows carry them. */}
      <HonorSprite />

      <div className="v3-head">
        <h1>Players</h1>
        <span className="sub">
          {hist
            ? (allTime ? "what they did, every season"
              : wspan ? `what they did in ${season}, ${spanText(wspan).toLowerCase()}`
                : `what they did in ${season}`)
            : "what they're worth now"}
          {rows ? ` · ${rows.length} shown` : ""}
        </span>
      </div>

      {/* THE CONTROLS ARE ON THE BOARD, NOT BEHIND IT (Max, 2026-09-22).

          For five days the tense, the season, the phase and the lens lived in
          a sheet behind the band label, and every switch cost a tap to open
          it, a tap to pick and the sheet closing. The reader who flips between
          the box score and Maxalytics a dozen times a session hated it. So the
          two switches a reader reaches for are back in view, one tap each:
          the Value / Stats segment on top and the Show row under it.

          The season and the phase stay together in the segment's picker: the
          sheet that already chose the year now also chooses which part of it,
          which keeps the phase off the board — a control changed once a
          session does not need a permanent row — and puts it where a reader
          already goes to say WHEN. The segment always says both on its face —
          "2026 · Regular season" — so the phase is never a hidden setting
          (Max, 2026-09-22).

          Below them, the row that narrows WHICH PLAYERS: the position chips,
          Find and Filter. Two families, two shapes. */}
      {scopeCtl}

      {/* THE SHOW ROW: which figures the board carries. Its own row with a
          key in front, because "Box score" and "Maxalytics" are not a closed
          vocabulary the way QB/RB/WR/TE is — without a word in front of them
          they read as two more things to filter by rather than the two states
          of one switch. The lens that is not published for this league is
          shown and disabled rather than hidden: absent is what makes a reader
          assume the board cannot do it at all. */}
      {hist && (
        <div className="v3-filters plx-filters plx-filters2">
          <span className="plx-fk">Show</span>
          <button type="button" className={`chip${measure === "box" ? " on" : ""}`}
            onClick={() => setMeasure("box")}>Box score</button>
          <button type="button" className={`chip${measure === "usage" ? " on" : ""}`}
            disabled={!caps.usage}
            title={caps.usage ? undefined : `not published for ${league.name} — the nflverse usage run is the home league's`}
            onClick={() => setMeasure("usage")}>Maxalytics</button>
        </div>
      )}

      {/* THE WEEKS ROW (Max, 2026-09-28): one season's regular season, narrowed
          to a run of its weeks. Two presets for the question a reader asks
          most — who is hot right now — and a from/to pair for everything else.
          Shown only where a window means something (one season, regular
          phase), under both lenses. */}
      {weekable && weeks.length > 1 && (() => {
        const lo = weeks[0], hi = weeks[weeks.length - 1];
        const cur = wspan ?? { from: lo, to: hi };
        const last = (n: number): WeekSpan => ({ from: Math.max(lo, hi - n + 1), to: hi });
        const isLast = (n: number) => !!wspan && wspan.to === hi && wspan.from === Math.max(lo, hi - n + 1);
        return (
          <div className="v3-filters plx-filters plx-filters2 plx-wkrow">
            <span className="plx-fk">Weeks</span>
            <button type="button" className={`chip${!wspan ? " on" : ""}`}
              onClick={() => setSpan(null)}>All</button>
            {[3, 5].filter(n => n < weeks.length).map(n => (
              <button key={n} type="button" className={`chip${isLast(n) ? " on" : ""}`}
               
                onClick={() => setSpan(last(n))}>Last {n}</button>
            ))}
            <span className="plx-wkrange">
              <select className="plx-wkpick" aria-label="From week" value={cur.from}
               
                onChange={e => {
                  const f = Number(e.target.value);
                  setSpan({ from: f, to: Math.max(f, cur.to) });
                }}>
                {weeks.map(w => <option key={w} value={w}>W{w}</option>)}
              </select>
              <span className="plx-wkto">to</span>
              <select className="plx-wkpick" aria-label="To week" value={cur.to}
               
                onChange={e => {
                  const t = Number(e.target.value);
                  setSpan({ from: Math.min(cur.from, t), to: t });
                }}>
                {weeks.map(w => <option key={w} value={w}>W{w}</option>)}
              </select>
            </span>
          </div>
        );
      })()}

      <div className="v3-filters plx-filters plx-row1">
        {POS_CHIPS.map(p => (
          <button key={p} type="button" className={`chip${pos === p ? " on" : ""}`}
            onClick={() => setPos(p)}>{p}</button>
        ))}
        <span className="plx-spacer" />
        {findFilter}
      </div>
      {/* the search field is a row only while it is open. It is the rarest
          thing anyone does to a leaderboard and it was costing a permanent
          full-width row — and the masthead already carries a search. */}
      {findOpen && (
        <div className="v3-filters plx-filters plx-find">
          <input type="search" value={q} placeholder="Search players" aria-label="Search players" autoFocus
            onChange={e => setQ(e.target.value)} />
          <button type="button" className="plx-txtbtn"
            onClick={() => { setQ(""); setFindOpen(false); }}>Clear</button>
        </div>
      )}
      {/* THE ACTIVE CRITERIA, as chips a reader can drop one at a time — and
          no row at all when there are none, which is almost always. The
          "Filter" control that used to live at the head of this row is on the
          row above with Find, where the other narrowing controls are. */}
      {filters.length > 0 && (
        <div className="v3-filters plx-filters plx-filters3">
          {filters.map((f, i) => (
            <button key={i} type="button" className="chip on plx-fchip"
              aria-label={`Remove ${filterLabel(f)}`}
              onClick={() => setFilters(filters.filter((_, j) => j !== i))}>
              {filterLabel(f)} <span className="x">×</span>
            </button>
          ))}
        </div>
      )}
      {filterOpen && (
        <FilterSheet filters={filters} fields={filterFields}
          onChange={setFilters} onClose={() => setFilterOpen(false)}
          count={ready && rows ? rows.length : null} />
      )}

      {/* NO "SORT" LABEL (Max, 2026-09-03). The strip is the header row on a
          phone and a header row does not introduce itself — the lit segment and
          the figure it puts in every row say what it is. Dropping the word buys
          ~55px, which is the difference between four segments and five, and the
          fifth is Rostered: without it the phone board could not be ordered by
          the one record a reader is most likely to want. */}
      {mobile && (
        <div className="plx-sort" ref={stripRef}>
          {/* THE DIRECTION, as its own control (Max, 2026-09-16). A phone has
              no header to click twice, so until now nothing on it could flip a
              column; this flips the current key and nothing else. Re-tapping
              the lit segment stays a no-op: a mis-tap that reversed the board
              silently was the reason it never did. */}
          <button type="button" className="plx-dir" aria-label={s.dir === -1 ? "Most first" : "Least first"}
            title={s.dir === -1 ? "Most first — tap for least first" : "Least first — tap for most first"}
            onClick={() => s.onSort(s.sort)}>
            {s.dir === -1 ? "▾" : "▴"}
          </button>
          {/* Picking a key sets the direction from the column's own default
              (descending, except a rank) rather than toggling: the strip is a
              key picker, and a mis-tap on the segment that is already lit
              silently reversing the whole board is not a control anyone can
              read. Re-tapping the lit segment is a no-op. */}
          <LensStrip label="Sort" value={s.sort}
            onChange={k => {
              if (k !== s.sort) s.onSort(k, colOf(k).asc);
              /* THE ONE RE-TAP THAT DOES SOMETHING. Re-tapping the lit segment
                 is a no-op everywhere else on this strip, deliberately — a
                 mis-tap silently reversing the whole board is not a control
                 anyone can read. A record column is the exception because its
                 second key has no other way in on a phone: there is no header
                 row here to click twice. */
              else if (RECORD_KEYS.has(k)) s.onSort(k);
            }}
            options={stripAll.map(k => {
              const c = colOf(k);
              const lbl = c.short ?? c.label;
              return {
                id: k,
                label: k === s.sort && byLosses ? `${lbl} · L` : lbl,
              };
            })} />
        </div>
      )}

      <Band
        /* the state line: what the picker and the Show row have set. The
           season and the lens are already visible in the controls above;
           the phase is in the picker, so this is the one place it is always
           written out. */
        label={hist
          ? `${allTime ? "All-time" : season} · ${
            wspan ? spanText(wspan) : PHASES.find(p => p.id === phase)!.label} · ${
            usage ? "Maxalytics" : "Box score"}`
          : `Value · ${rosterSeason} rosters`}
        right={
          /* THE BAND CARRIES BOTH, and the note comes first: it is the thing a
             reader needs without asking, and the Key is the thing they go
             looking for. `Band` renders `right` INSTEAD of `note`, so the note
             is composed in here rather than passed alongside — the prop above
             is left in place because it is what the band means, and this is
             only how it is laid out next to a control. */
          /* NO METHODOLOGY BLURB ON THE STATS BAND (Max, 2026-09-03). Three
             of them lived here — what WAR is measured against, what a career
             total pools, what the bracket counts — and every one is now a
             definition in the Key, where it has room to be a sentence instead
             of a clause and where a reader goes when they want it. A band note
             that repeats the Key is a second copy to keep in step. The price
             board's "never blended" line went the same way (Max, 2026-09-08). */
          <span className="plx-bandr">
            {/* the one thing the old band label said that the state line does
                not, kept where a note belongs and dropped on a phone */}
            {usage && pos === "ALL" && (
              <span className="band-note plx-hint">pick a position for its own columns</span>
            )}
            {usage && wspan && usgWkErr && (
              <span className="band-note">weekly usage isn't published for {oneSeason} yet</span>
            )}
            {/* the one thing the Value tense's columns cannot say for
                themselves: how much of the season the WAR column is already
                reporting rather than projecting. Not `.plx-hint` — that hides
                below 900px, and a phone reader needs this more, not less. */}
            {!hist && ol.inseason && (
              <span className="band-note" title={outlookNote(ol.inseason)}>
                {outlookLabel(ol.inseason)}
              </span>
            )}
            <button type="button" className={`plx-keybtn${keyOpen ? " on" : ""}`}
              aria-expanded={keyOpen} onClick={() => setKeyOpen(v => !v)}>
              {keyOpen ? "Close" : "Key"}
            </button>
          </span>
        } />
      {/* EVERY COLUMN, DEFINED — in the order the columns appear, so a reader
          who is looking at one can count across to it. The phase changes what
          some of them mean, so the list is built from the tense in force
          rather than written out twice. */}
      {keyOpen && (
        <dl className="plx-keylist">
          {cols.map(c => (
            <Fragment key={c.id}>
              <dt>{c.label}{c.short ? ` · ${c.short}` : ""}</dt>
              <dd>{!hist && c.id === "war" && ol.inseason
                ? `${DEF.war} Mid-season this column is an OUTLOOK rather than a `
                  + `projection: ${outlookNote(ol.inseason)}. Every price on the site — `
                  + `DVI, CVI, the market bridge, the trade machine — stays on the `
                  + `full-season rate, because banked WAR has no trade value.`
                : (hist && phase === "post" ? DEF_POST[c.id]
                  : hist && phase === "both" ? DEF_BOTH[c.id] : undefined) ?? DEF[c.id]}</dd>
            </Fragment>
          ))}
        </dl>
      )}

      {failed ? <DataError what="The board didn't load" />
        : !ready || !rows ? <div className="empty">Loading…</div>
        /* A SEASON WITH NOTHING IN IT YET is not a broken board. The picker now
           offers the season being played, so an empty scope is the normal state
           of it until week one settles — and it has to say which of the two
           things it is, because "no rows" also happens when the chips and the
           search box have narrowed the list to nothing. */
        : rows.length === 0 ? (
          /* THREE REASONS A BOARD IS EMPTY, and they are three different
             facts. The second branch used to be unreachable — both arms tested
             `oneSeason > latest`, so the first always won and "Stats · 2026 ·
             Playoffs" in September read "Nothing matches those filters" over a
             season whose bracket simply has not been played. The postseason
             test comes FIRST now and asks the right question: a bracket exists
             once the postseason index has a row for the season, and the
             regular season being under way says nothing about it. */
          <div className="empty">
            {hist && phase === "post" && oneSeason && !post?.seasons.includes(oneSeason)
              ? `${oneSeason} has no bracket yet — the postseason fills in once it is played.`
              : hist && oneSeason && oneSeason >= latest && !filters.length && !q && pos === "ALL"
                ? `No scored games in ${oneSeason} yet — this fills in as the season is played.`
                : "Nothing matches those filters."}
          </div>
        ) : (
        <table className={`v3tbl plx-tbl ${hist ? "plx-hist" : "plx-cur"}${hist && !usage && !snapCol ? " plx-nosnap" : ""}`}>
          {!mobile && (
            <thead>
              <tr className="plx-grp">
                <th className="sp" />
                <th className="t" />
                {grps.map(g => (
                  <th key={g.label} className="plx-edge" colSpan={g.span}>{g.label}</th>
                ))}
              </tr>
              <tr className="plx-cols">
                <th className="c sp">#</th>
                <th className="t">Player</th>
                {/* NO MARKER ON THE SECOND KEY (Max, 2026-09-03). A record
                    header could carry a "by L" to say which of its two
                    orderings is in force, and it did briefly; the board is
                    legible without it, because the reader who clicked twice can
                    see what the column did. A qualifier every reader has to
                    parse to serve the one who forgot is the wrong trade. */}
                {cols.map(c => (
                  <Th key={c.id} id={c.id} label={c.label} align="n" width={c.width}
                    asc={c.asc} sort={s.sort} dir={s.dir} onSort={s.onSort} />
                ))}
              </tr>
            </thead>
          )}
          <tbody>
            {rows.slice(0, 300).map((r, i) => (
              /* KEYED BY PID, and the drawer keyed with it. Sorting reorders
                 these nodes in place rather than remounting the list, which is
                 what keeps the reader's scroll position where they left it. */
              <Fragment key={r.pid}>
                <TapRow className={`${i % 2 ? "zebra" : ""}${open === r.pid ? " plx-on" : ""}`}
                  onTap={() => setOpen(open === r.pid ? null : r.pid)}>
                  {/* Position color on the spine, never on the name: a
                      colored name is a link affordance everywhere else on this
                      board. No accent on the leaders' ordinals either — "top 3
                      by whatever you last sorted by" is not a threshold, and
                      this screen spends its accent on the sort. */}
                  <Spine rank={i + 1} color={POS_COLOR[r.pos]} />
                  {/* THE NAME IS THE LINK, THE ROW IS THE DRAWER (Max,
                      2026-09-02) — the classic board's split, restored. The
                      name goes straight to the player page; anywhere else on
                      the row opens the drawer in place. IdCell stops the
                      click at the anchor so a name tap never also toggles the
                      drawer. The earlier "no second exit under the thumb"
                      rule lost to a reader who knows which he wants. */}
                  {/* THE HONOR MARKS ARE A DESKTOP AFFORDANCE (Max,
                      2026-09-03). They sat beside the name until a phone showed
                      what that costs — four tiers and three ×N counts rendered
                      Christian McCaffrey as "C." — then moved to the sub-line,
                      capped at two, which was better and still bought a
                      decoration with width the affiliation wanted.

                      On a phone they are in the DRAWER instead, whole and
                      labeled. A tap is already how a reader asks a row for
                      more, the drawer has room for all five tiers with their
                      counts, and the row gets its identity cell back. On
                      desktop they stay on the sub-line, where the column is
                      wide enough that they cost nothing.

                      Never on the price board in either place: an honor is a
                      settled fact about a played season and has nothing to say
                      about a price.

                      `--pos-mark` tints the crown and the gem to the player's
                      position — the same variable the classic player rail sets,
                      set per row because a table has no per-position container
                      to hang it on. */}
                  <IdCell name={r.name} to={betaPath(`/player/${r.pid}`)}
                    sub={<>
                      {[r.affil, `${r.pos}${ordered!.posRank.get(r.pid)}`]
                        .filter(Boolean).join(" · ")}
                      {!mobile && r.marks?.length ? (
                        <span className="plx-marks"
                          style={{ "--pos-mark": POS_COLOR[r.pos] } as CSSProperties}>
                          <HonorMarks marks={r.marks} size={12} showCounts={allTime} />
                        </span>
                      ) : null}
                    </>} />
                  {mobile ? (
                    <td className={`n plx-lead plx-k-${s.sort}`}>
                      {/* THE PICKED KEY IS THE LEAD FIGURE. No meter beside it
                          (Max, 2026-09-02): the WAR bar read as a gauge, not a
                          statistic, and the headline weight already says which
                          column the board is sorted by. */}
                      <span className="f hd">{cellOf(r, s.sort)}</span>
                      {micro.length > 0 && (
                        <div className="plx-micro">
                          {micro.map(k => (
                            <span key={k} className={`o plx-k-${k}`}>
                              {microLabel(k)}
                              <b>{cellOf(r, k)}</b>
                            </span>
                          ))}
                        </div>
                      )}
                    </td>
                  ) : cols.map(c => (
                    <td key={c.id} className={`n plx-k-${c.id}${c.edge ? " plx-edge" : ""}`}>
                      <span className={`f${c.id === s.sort ? " hd" : ""}`}>
                        {cellOf(r, c.id)}
                      </span>
                    </td>
                  ))}
                </TapRow>
                {open === r.pid && (
                  <tr className="plx-drawrow">
                    <td colSpan={span}>
                      {r.kind === "cur"
                        ? <CurDrawer r={r} season={rosterSeason} to={betaPath(`/player/${r.pid}`)} ecr={ecrOn} />
                        : r.kind === "both"
                        ? <BothDrawer r={r} season={allTime ? null : oneSeason}
                          to={betaPath(`/player/${r.pid}`)}
                          scores={weekPointsOf(wkPts, r.pid, postSeasons,
                            { reg: true, post: true })}
                          loading={wkPts == null} />
                        : r.kind === "post"
                        ? <PostDrawer r={r} season={allTime ? null : oneSeason}
                          to={betaPath(`/player/${r.pid}`)} />
                        : r.kind === "all"
                          ? <AllDrawer r={r} to={betaPath(`/player/${r.pid}`)}
                            scores={weekPointsOf(wkPts, r.pid, played)}
                            loading={wkPts == null} />
                          : <HistDrawer r={r} season={oneSeason!} to={betaPath(`/player/${r.pid}`)}
                            weekly={wkQ.data?.[r.pid] ?? null}
                            loading={wkQ.loading || mwQ.loading}
                            absent={absQ.data?.[r.pid]}
                            playoffStart={mwQ.data?.playoff_start ?? null} wspan={wspan} />}
                    </td>
                  </tr>
                )}
              </Fragment>
            ))}
          </tbody>
        </table>
      )}

      {rows && rows.length > 300 && (
        <div className="tnote screen">
          Showing the top 300 of {rows.length}. Narrow with the position chips or the search
          box — this is a phone, and a 900-row table is a scroll, not a ranking.
        </div>
      )}

      <div className="tnote screen">
        {hist && phase === "post" ? (
          <>
            The winners bracket, elimination games only — the championship counts, the
            third- and fifth-place games do not, and the consolation bracket does not at all.
            Playoff WAR is points above the week's positional replacement converted to wins,
            credited win or lose. Win share divides each won game's 1.0 among its nine
            starters, half by Shapley win-probability contribution and half by points over
            replacement, so a champion's lineup sums to 3.0 and a total reads as "he
            accounted for 1.4 of his team's 3 playoff wins". A FIRST-ROUND BYE IS A WIN: the top two seeds advance
            without playing, and a record that ignored that would rank finishing first below
            finishing third. The bye's points are the player's own playoff average rather
            than a real score — the lineup did score that week, but only the team total for
            it is on the site, so the week is carried at his average, which moves games and
            points and leaves PPG where it was. A player with no elimination game has no
            average to carry and takes the win alone. Everything else on this board is
            measured.
          </>
        ) : hist ? (
          <>
            {/* NO COUNTS IN THIS SENTENCE (2026-09-21). It read "the league's 108
                startable slots" and "the 84 games it actually won" — one week of one
                twelve-team season, printed under every scope there is: under All-time,
                under a season one week old, and under a league of another size whose
                figures are neither. Both are derived facts and neither is worth a
                derivation here, because the claim the sentence is making is about the
                RULE, not the count. */}
            WAR and win share are this board's own measures rather than the league's, so
            they sit under Maxalytics and not on the box score. WAR is wins over the best
            player left out of the league's startable slots that week, regular season only;
            win share divides each won game's 1.0 among the nine who started it, half by
            Shapley win-probability contribution and half by points over replacement, so the
            league's shares sum to the games it actually won and a total reads as "he
            accounted for 3.2 of his team's 9 wins". WAR is what he was worth; win share is
            how much of the winning was his. The two records are the
            weeks he was there, not what he did:
            STARTED counts the weeks a manager put him in the lineup and how that lineup
            finished; ROSTERED counts every week he was owned, started or benched. Both are
            partly a fact about the roster around him — a back on the best team in the league
            wins games he had nothing to do with — which is why they sit beside WAR rather
            than instead of it. A record column sorts twice: the first click orders it by
            WINS, the second by LOSSES — both most-first. Two keys rather than two
            directions, because reversing "most wins" is
            "fewest wins", which floats a player who barely started above the one who
            started all year and lost. The marks beside a name are that
            {allTime ? " career's" : " season's"} honors.{" "}
            {allTime
              ? "Career totals over every settled season."
              : "Volatility is the weekly σ of fantasy points, so lower is steadier. The franchise on each row is who STARTED him most that season, which is not always who was holding him in January."}
            {" "}There is no games floor: every player the scope scored is listed, GP is a
            column and each record states its own sample, so a short season is visible as a
            short season rather than hidden. Only PPG rewards a tiny one — read it next to GP.
            {" "}Nothing on this board is a price: what a player is worth today is under Current.
          </>
        ) : (
          <>
            DVI prices the dynasty horizon and CVI the coming season, both 0–100.{" "}
            {ol.inseason
              ? `WAR pace is what ${ol.inseason.season} is tracking to finish at — the WAR `
                + `he has banked so far plus the rest of the full-season projection, prorated `
                + `to the weeks still to be played. The indices beside it, and every price on `
                + `the site, stay on the full-season rate: banked WAR has no trade value.`
              : "Proj WAR is the model's projection for the coming season."}
            {" "}KTC and FantasyCalc are dynasty market prices in their own
            currencies{ecrOn
              ? "; ECR is the FantasyPros redraft consensus, where 1 is best, so a rookie sits below his dynasty price by design"
              : ""}. None of them are blended. The position
            badge carries rank within position for the active sort. What a player actually did
            — in a given year or across every season — is under Stats.
          </>
        )}
      </div>
    </>
  );
}

/* ========================================================================
   THE DRAWERS

   Below the row, inside the table flow, with the accent top rule — never a
   modal and never appended after the table, which on a phone would open the
   detail 260 rows below the row that was tapped.

   Each carries six figures and exactly one control, and that control is the
   only thing on this screen that leaves it. The drawer answers "is there
   anything else about him", not "everything about him": the full reference
   table, the week grid and the ownership history are the player page's, and
   duplicating them here would make the page the thing you never need to open.
   ======================================================================== */

function Fig({ k, v, sub, word }: {
  k: string; v: ReactNode; sub?: ReactNode;
  /** a club or a franchise — a word in a figure slot, not a numeral */
  word?: boolean;
}) {
  return (
    <div>
      <div className="k">{k}</div>
      <div className={word ? "v w" : "v"}>{v}</div>
      {sub != null && <div className="s">{sub}</div>}
    </div>
  );
}

/**
 * THE HONORS BLOCK — every mark the row's scope earned, with its counts.
 *
 * On a phone this is the ONLY place they appear: the row's identity cell has
 * no width to spare and the drawer is already where a reader goes for the rest
 * of a row. On desktop it repeats what the sub-line shows, deliberately — the
 * sub-line's glyphs are unlabelled, and this is where the reader finds out that
 * the crown means positional king.
 *
 * Renders nothing when there are none: an empty honors block on 600 of 684
 * rows would say "this player has no honors" in a space the drawer needs for
 * figures, and the absence already says it.
 */
function Honors({ marks, pos }: { marks?: [HonorKey, number][]; pos: string }) {
  if (!marks?.length) return null;
  return (
    <div className="plx-honors" style={{ "--pos-mark": POS_COLOR[pos] } as CSSProperties}>
      <span className="k">Honors</span>
      <HonorMarks marks={marks} size={17} />
      <span className="lb">
        {marks.map(([k, n]) => `${HONOR_LABEL[k]}${n > 1 ? ` ×${n}` : ""}`).join(" · ")}
      </span>
    </div>
  );
}

/**
 * THE SEASON'S SPREAD — a box and whisker over his weekly scores.
 *
 * The five figures beside it say what a season TOTALLED; this says what its
 * weeks LOOKED LIKE, which no total can. Two players at 18.2 PPG are the same
 * row until you see that one of them lived between 14 and 22 and the other
 * alternated 4 and 33 — and the second is the one who lost you a week you were
 * favored in.
 *
 * `boxStats` is the classic board's, imported: the five-number summary is
 * arithmetic and there should be exactly one of it. The MARKS are drawn here
 * rather than reusing `BoxMarks`, which once hardcoded a blue box (the WR
 * position color, and position color is the badge and the spine and nothing
 * else). Achromatic box, accent median, which is the one figure on it worth
 * pointing at.
 *
 * Under four scored weeks there is no distribution to draw and it renders
 * nothing — quartiles of three numbers are three numbers with a box round them.
 */
function Spread({ values, note }: { values: number[]; note: string }) {
  if (values.length < 4) return null;
  const s = boxStats(values);
  const L = 26, R = 304, y = 16, h = 16;
  const span = (s.mx - s.mn) || 1;
  const x = (t: number) => L + (t - s.mn) / span * (R - L);
  const lab = (t: number, py: number, cls: string) => (
    <text className={cls} x={x(t)} y={py} textAnchor="middle">{fmt(t, 1)}</text>
  );
  return (
    <div className="plx-spread">
      <div className="k">Weekly points · {note}</div>
      <svg viewBox="0 0 330 54" role="img"
        aria-label={`Weekly points: median ${fmt(s.md, 1)}, middle half ${fmt(s.q1, 1)} to ${fmt(s.q3, 1)}, range ${fmt(s.mn, 1)} to ${fmt(s.mx, 1)}`}>
        <line className="wh" x1={x(s.mn)} x2={x(s.q1)} y1={y + h / 2} y2={y + h / 2} />
        <line className="wh" x1={x(s.q3)} x2={x(s.mx)} y1={y + h / 2} y2={y + h / 2} />
        <line className="wh" x1={x(s.mn)} x2={x(s.mn)} y1={y + 3} y2={y + h - 3} />
        <line className="wh" x1={x(s.mx)} x2={x(s.mx)} y1={y + 3} y2={y + h - 3} />
        <rect className="iqr" x={x(s.q1)} y={y}
          width={Math.max(1, x(s.q3) - x(s.q1))} height={h} />
        <line className="md" x1={x(s.md)} x2={x(s.md)} y1={y - 3} y2={y + h + 3} />
        {lab(s.md, y - 6, "v acc")}
        {lab(s.q1, y + h + 13, "v")}
        {lab(s.q3, y + h + 13, "v")}
        {lab(s.mn, y + h + 25, "v dim")}
        {lab(s.mx, y + h + 25, "v dim")}
      </svg>
    </div>
  );
}

function DrawerGo({ to }: { to: string }) {
  const nav = useNavigate();
  return (
    <a className="plx-go" href={`#${to}`}
      onClick={e => {
        e.stopPropagation();
        if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
        e.preventDefault(); nav(to);
      }}>Player page</a>
  );
}

function CurDrawer({ r, season, to, ecr }: { r: CurRow; season: string; to: string; ecr: boolean }) {
  return (
    <div className="plx-draw">
      <div className="hd">
        <span className="nm">{r.name}</span>
        <span className="mt">{r.pos}{r.nfl ? ` · ${r.nfl}` : ""} · {season} price</span>
      </div>
      <div className="plx-figs">
        <Fig k="Age" v={r.age == null ? NUL : r.age} sub={`at ${season} kickoff`} />
        <Fig k="NFL" v={r.nfl || NUL} word sub={r.nfl ? "club" : "no club listed"} />
        {/* The Analog figure that stood here is gone (Max, 2026-10-07): the
            scalar and analog arms are only shown when the reader picks one on
            More › Projection model; the board itself speaks the site curve. */}
        <Fig k="FantasyCalc" v={figOf("fc", r.f.fc ?? null)} sub="dynasty market" />
        {ecr && <Fig k="ECR" v={figOf("ecr", r.f.ecr ?? null)} sub="redraft, 1 is best" />}
        {/* OWNERSHIP is a fact, and "free agent" is a fact too — not a missing
            figure, so it is a word rather than the null glyph. */}
        <Fig k="Roster" v={r.owner ?? "Free agent"} word sub={`${season} rosters`} />
      </div>
      {/* The Analog note that stood here is gone (Max, 2026-09-03) — a
          definition under one drawer, repeated under every row, when the Key
          above the table is where definitions live now. */}
      <DrawerGo to={to} />
    </div>
  );
}

/**
 * THE CAREER DRAWER.
 *
 * Six cells like the other two, and every one of them answers something a row
 * of totals cannot: totals reward longevity, so the questions worth asking of
 * them are how long, how high, and how good at his best.
 *
 * No week grid and no volatility. A fourteen-cell grid is a fact about one
 * season; across four it would need a season axis, which is the player page.
 */
/**
 * THE POSTSEASON DRAWER.
 *
 * The one drawer whose job is to qualify its own row: three weeks is a sample
 * small enough that every figure above it needs its denominator said out loud,
 * and the bye — the one figure on this board that is imputed rather than
 * measured — has to be visible from the row that carries it.
 */
/**
 * THE BOTH DRAWER — where each total came from.
 *
 * Six cells, three quantities, twice: the row states one number per column and
 * the only question it leaves is which half of the year it came from. A 2-12
 * regular season with a 3-0 bracket run is a different player from 5-9 and
 * 0-1, and the row they share cannot say so.
 *
 * The playoff half reads the em dash for a player who never got there — not a
 * zero, which would look like a swept series.
 */
function BothDrawer({ r, season, to, scores, loading }: {
  r: BothRow; season: string | null; to: string; scores: number[]; loading: boolean;
}) {
  const p = r.post;
  const gp = (n: number) => `${n} game${n === 1 ? "" : "s"}`;
  return (
    <div className="plx-draw">
      <div className="hd">
        <span className="nm">{r.name}</span>
        <span className="mt">
          {r.pos} · {season ? `${season}, both halves` : "career, both halves"}
        </span>
      </div>
      <div className="plx-figs">
        <Fig k="Regular W-L" v={wlText(r.reg.start) ?? NUL} sub={gp(r.reg.gp)} />
        <Fig k="Regular WAR" v={r.reg.war == null ? NUL : fmtWar(r.reg.war)}
          sub="vs replacement" />
        <Fig k="Regular WS" v={r.reg.ws == null ? NUL : fmt(r.reg.ws, 2)}
          sub="of his team's wins" />
        <Fig k="Playoff W-L" v={p ? wlText(p.start) ?? NUL : NUL}
          sub={p ? gp(p.gp) : "no bracket game"} />
        <Fig k="Playoff WAR" v={p?.war == null ? NUL : fmtWar(p.war)}
          sub={p ? "vs replacement" : "no bracket game"} />
        <Fig k="Playoff WS" v={p?.ws == null ? NUL : fmt(p.ws, 2)}
          sub={p ? "of his team's wins" : "no bracket game"} />
      </div>
      {/* BOTH ARMS IN ONE DISTRIBUTION, which is what this phase is for. The
          bye week is not in it: the postseason index carries it at his own
          average so the totals count the week, and an imputed number has no
          business inside a picture of how his weeks actually landed. */}
      <Spread values={scores}
        note={loading ? "reading the week scores"
          : `${scores.length} scored week${scores.length === 1 ? "" : "s"}, both halves`} />
      <Honors marks={r.marks} pos={r.pos} />
      <DrawerGo to={to} />
    </div>
  );
}

function PostDrawer({ r, season, to }: { r: PostRow; season: string | null; to: string }) {
  const gp = r.f.gp ?? 0;
  return (
    <div className="plx-draw">
      <div className="hd">
        <span className="nm">{r.name}</span>
        <span className="mt">
          {r.pos} · {season ? `${season} playoffs` : "playoffs, all-time"}
        </span>
      </div>
      <div className="plx-figs">
        <Fig k="Games" v={gp || NUL}
          sub={gp ? "elimination games started" : "never started one"} />
        <Fig k="Started" v={wlText(r.wl.start) ?? NUL}
          sub={`${wlGames(r.wl.start)} week${wlGames(r.wl.start) === 1 ? "" : "s"} in a lineup`} />
        <Fig k="Rostered" v={wlText(r.wl.roster) ?? NUL}
          sub={`${wlGames(r.wl.roster)} week${wlGames(r.wl.roster) === 1 ? "" : "s"} owned`} />
        {/* THE IMPUTED WEEK, NAMED. Every other figure on this board is
            measured; this is the one that is carried, and a reader is entitled
            to know how much of the row it is. */}
        <Fig k="Byes" v={r.byes || NUL}
          sub={r.byes ? "counted as wins, at his own average" : "no first-round bye"} />
        <Fig k="Points" v={r.f.pts == null ? NUL : fmt(r.f.pts, 1)}
          sub={gp ? `over ${gp} game${gp === 1 ? "" : "s"}` : "no scored game"} />
        <Fig k="Postseasons" v={r.seasons} sub={season ? "this one" : "with a bracket game"} />
      </div>
      <Honors marks={r.marks} pos={r.pos} />
      <div className="plx-note">
        Winners bracket, elimination games only — the championship counts, the third- and
        fifth-place games do not, and neither does the consolation bracket. That is the same
        scope the playoff WAR column is built on, so the two never count different games.
      </div>
      <DrawerGo to={to} />
    </div>
  );
}

function AllDrawer({ r, to, scores, loading }: {
  r: AllRow; to: string; scores: number[]; loading: boolean;
}) {
  const gp = r.f.gp ?? 0;
  return (
    <div className="plx-draw">
      <div className="hd">
        <span className="nm">{r.name}</span>
        <span className="mt">{r.pos} · career, regular season</span>
      </div>
      <div className="plx-figs">
        <Fig k="Seasons" v={r.seasons} sub={`${gp} game${gp === 1 ? "" : "s"}`} />
        {/* The best year, which is what a career total hides: four steady
            seasons and one enormous one add to the same number. */}
        <Fig k="Best season" v={r.best?.season ?? NUL} word
          sub={r.best ? `${fmtWar(r.best.war)} WAR` : "no scored season"} />
        <Fig k="Peak finish" v={r.peak == null ? NUL : `${r.pos}${r.peak}`}
          sub="best rank at the position, by WAR" />
        <Fig k="WAR per season" v={r.seasons ? fmtWar((r.f.war ?? 0) / r.seasons) : NUL}
          sub="the total, spread evenly" />
        {/* The two records again, whole — the columns print them, and this is
            where the sample behind each one is stated. */}
        <Fig k="Started" v={wlText(r.wl.start) ?? NUL}
          sub={`${wlGames(r.wl.start)} week${wlGames(r.wl.start) === 1 ? "" : "s"} in a lineup`} />
        <Fig k="Rostered" v={wlText(r.wl.roster) ?? NUL}
          sub={`${wlGames(r.wl.roster)} week${wlGames(r.wl.roster) === 1 ? "" : "s"} owned`} />
      </div>
      {/* THE CAREER'S SHAPE. Every regular-season week he ever scored, pooled —
          which is the one thing a column of career totals cannot show, because
          longevity and dominance add to the same number. */}
      <Spread values={scores}
        note={loading ? "reading the week scores"
          : `${scores.length} scored week${scores.length === 1 ? "" : "s"}, all seasons`} />
      <Honors marks={r.marks} pos={r.pos} />
      {/* NO NOTE HERE (Max, 2026-09-03). It read "a record is the roster's, not
          the player's" — a definition, and definitions are the Key's job now.
          A drawer is opened to see MORE OF THIS ROW; a paragraph that says the
          same thing under every row is not more of the row, and at this width
          it was the largest thing in the drawer. */}
      <DrawerGo to={to} />
    </div>
  );
}

/** What the season drawer reads off a row. Narrower than `HistRow` so the Team
 *  screen's roster rows can open the same drawer (Max, 2026-11-12) without
 *  building the leaderboard's whole row. */
export type SeasonDrawerRow = Pick<HistRow, "name" | "pos" | "sdv" | "warG" | "finish" | "started" | "marks">
  & { f: { gp?: number | null } };

export function HistDrawer({ r, season, to, weekly, loading, absent, playoffStart, wspan }: {
  r: SeasonDrawerRow; season: string; to: string;
  weekly: WeeklyRow[] | null;
  loading: boolean;
  /** week -> "BYE" / "DNP" for this player, from the season's absence.json */
  absent?: Record<string, string>;
  /** null until the season's matchups.json has landed — nothing is in the
   *  regular season until the file that says where it ends has */
  playoffStart: number | null;
  /** the board's week window, when one is set: the figures are the window's,
   *  the fourteen-cell strip stays the whole season so the window has context */
  wspan?: WeekSpan | null;
}) {
  const inWin = (wk: number) =>
    playoffStart != null && wk < playoffStart && (!wspan || inSpan(wspan, wk));
  // best REGULAR-SEASON week: the board's whole tense is the regular season, and
  // a playoff explosion under a "regular season" band would be the wrong week.
  const best = useMemo(() => {
    if (!weekly) return null;
    let bw = 0, bp = -Infinity;
    for (const w of weekly) {
      if (!inWin(w[0])) continue;
      if (w[1] > bp) { bp = w[1]; bw = w[0]; }
    }
    return bw ? { week: bw, pts: bp } : null;
  }, [weekly, playoffStart, wspan]);

  /* The same weeks the best-week figure reads, kept whole for the spread. One
     fetch, two answers: weekly.json is already in flight for this drawer. */
  const scores = useMemo(
    () => (weekly ?? []).filter(w => inWin(w[0])).map(w => w[1]),
    [weekly, playoffStart, wspan]);

  return (
    <div className="plx-draw">
      <div className="hd">
        <span className="nm">{r.name}</span>
        <span className="mt">{r.pos} · {season} {wspan ? spanText(wspan).toLowerCase() : "regular season"}</span>
      </div>
      <div className="plx-figs">
        <Fig k="GP" v={figOf("gp", r.f.gp ?? null)} sub={wspan ? spanText(wspan).toLowerCase() : "regular season"} />
        <Fig k="Volatility" v={r.sdv == null ? NUL : fmt(r.sdv, 1)}
          sub={r.sdv == null ? "not published for this season" : "weekly σ, lower is steadier"} />
        <Fig k="WAR/G" v={r.warG == null ? NUL : fmtWar(r.warG)} sub="per game played" />
        {/* The badge on the row ranks him by whatever the board is sorted by;
            this is the finish, which is by points and does not move. Two
            numbers of the same shape, so this one names its ruler. */}
        <Fig k="Pos finish" v={r.finish ? `${r.pos}${r.finish}` : NUL}
          sub={wspan ? "by points in the window" : "by points"} />
        {/* the week scores arrive on their own file, opened with the drawer —
            so "still reading" and "he never scored" are different sub-labels,
            and neither of them is a zero */}
        <Fig k="Best week"
          v={loading ? <span className="nul">…</span> : best == null ? NUL : fmt(best.pts, 1)}
          sub={loading ? "reading the week scores"
            : best == null ? "no scored week" : `week ${best.week}`} />
        {/* THE SAME FACT the row's sub-line carries, from the same derivation:
            regular-season starts, not end-of-season ownership. A 2TM player
            lists each franchise with its starts, so the tag has an answer
            behind it. */}
        {r.started && r.started.all.length > 1
          ? <Fig k="Started for" v={`${r.started.all.length}TM`} word
              sub={r.started.all.map(t => `${t.team} ${t.starts}`).join(" · ")} />
          : <Fig k="Started for" v={r.started?.team ?? NUL} word
              sub={r.started ? `${r.started.starts} start${r.started.starts === 1 ? "" : "s"}` : "never started"} />}
      </div>
      {/* THE SEASON, WEEK BY WEEK — the fourteen-cell strip (SKILL §5), back in
          the drawer (Max, 2026-09-03). It was left to the player page on the
          argument that a drawer answers "is there anything else about him"
          rather than "everything"; but when a season was good and WHEN it
          happened is the first thing anyone asks of a settled year, and a
          six-figure grid cannot say it. Fourteen fixed cells, so any two
          players' seasons compare cell for cell.

          The classic board's own component, not a copy: a bye reads BYE at 75%
          and a genuinely missing week reads an em dash at 40%, and those two
          must not drift apart between the shells. */}
      {weekly?.length && playoffStart != null ? (
        <div className="plx-weeks">
          <div className="k">Week by week</div>
          <WeekGrid weeks={weekly.filter(w => w[0] < playoffStart)} absent={absent} />
        </div>
      ) : null}
      {/* THE SHAPE OF THOSE WEEKS, under the strip that lists them: the grid
          says when, the box says how far apart. Same weekly.json, one fetch. */}
      <Spread values={scores}
        note={loading ? "reading the week scores"
          : `${scores.length} scored week${scores.length === 1 ? "" : "s"}`} />
      <Honors marks={r.marks} pos={r.pos} />
      {/* No market price in here, in any tense. What he cost in 2026 says
          nothing about what he returned in this season, and a row that carried
          both would leave the reader unable to say which one it was ordered by. */}
      <DrawerGo to={to} />
    </div>
  );
}
