import { Fragment, useEffect, useMemo, useState, type ReactNode } from "react";
import { useNavigate } from "react-router-dom";
import type { MatrixFile, Team, Values } from "../../lib/types";
import { useJson } from "../../lib/useJson";
import { useLeagueCaps } from "../../lib/caps";
import { useLeague } from "../../lib/context";
import { useCviQuery, useDviQuery, useOutlook1, usePaceWar1 } from "../../lib/useIndices";
import { ktcOf } from "../../lib/values";
import { latestSeasonOf, lineupOf, pInfo, POS_CHIPS, rosterSeasonOf } from "../../lib/league";
import { fmt } from "../../lib/stats";
import ScopeControl, { useScope, type ScopeSel } from "../Scope";
import TeamsStats, { PHASES, type Phase } from "./TeamsStats";
import { starterSet } from "../model";
import { useMobile } from "../../lib/useWidth";
import {
  Band, DataError, fmtWar, IdCell, LensStrip, NUL, SheetRow, Spine, sortBy, TapRow, Th,
  useBetaPath, useEvenRows, useSort, useSticky,
} from "../ui";
import { leagueSeg } from "../../lib/context";
import "./players.css";
import "./teams.css";

/**
 * TEAMS — the Players board, one row per franchise.
 *
 * Deliberately the SAME OBJECT as screens/Players, not a franchise page with a
 * table on it: same five currencies, same sortable headers, same phone sort
 * strip, same row drawer, same type ramp. That is why this file imports
 * `players.css` rather than restating it — a second stylesheet describing the
 * same board is how the two would drift into looking like two kinds of thing.
 * `teams.css` holds only what this screen has and that one does not, which is
 * the second chip group.
 *
 * WHAT A ROW IS. A franchise's figures are SUMS over a slice of its roster —
 * not averages. An average would say "how good is the typical player here",
 * which is a question about a roster's shape; this board answers "how much is
 * on this roster", and depth is part of that answer. It is also the only
 * reading under which KTC on this screen matches KTC on the Team screen.
 *
 * EACH CURRENCY PRICES ITS OWN BEST LEGAL LINEUP (2026-09-21) — `model.ts`'s
 * `starterSet`, the one definition, which the Team screen's figure strip also
 * reads and which the classic Value board has always used.
 *
 * This board used to choose the set ONCE, by projected WAR, and sum the other
 * four currencies over it, on the argument that five different sets under one
 * label is five things called "Starters". The argument is real and it loses to
 * a worse one: the Team screen's own DVI figure is the DVI-optimal lineup, so
 * roster 9 read 661 there and 611 here, four franchises swapped rank between
 * the two screens, and the comment that used to sit here said the two "have to
 * agree". They do now. The best dynasty nine and the best win-now nine are
 * different nine players — that is the fact the Team screen, the classic board
 * and this one now all state, and the band note says so.
 *
 * NO ECR COLUMN, unlike Players. ECR is a rank, and ranks do not add: the sum
 * of twelve consensus ranks is not a franchise's consensus rank, it is a number
 * that rewards holding nobody. The other five are quantities and do.
 *
 * NO PICKS. Every figure here comes from a player's row in an index or a market
 * file, and a pick has neither a DVI nor a CVI (More's glossary: "a pick has a
 * price and a WAR stream, never an index of its own"). Three columns of five
 * could count picks and two could not, so none do, and the note says so. The
 * League screen's Market column is the figure that includes them.
 */

/* ========================================================================
   COLUMNS
   ======================================================================== */

type Key = "dvi" | "cvi" | "war" | "ktc" | "fc" | "age";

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
  /** smallest first on the first press */
  asc?: boolean;
}

/* The same left-to-right reading as the Players board: our own model first,
   then what the dynasty market pays. Where they disagree is the point, so they
   are never blended and never totalled together. */
const COLS: Col[] = [
  { id: "dvi", label: "DVI", width: "11%", edge: true },
  { id: "cvi", label: "CVI", width: "11%" },
  { id: "war", label: "Proj WAR", short: "WAR", width: "15%" },
  { id: "ktc", label: "KTC", width: "12%", edge: true },
  { id: "fc", label: "FantasyCalc", short: "FC", width: "13%" },
  /* AGE, back from the classic board (Max, 2026-09-28): the mean age of the
     slice — under Starters, of DVI's own best lineup, which is the classic
     board's reading. Not a currency and never summed: it is the one column
     here that is an average, and the one that sorts youngest first. */
  { id: "age", label: "Age", width: "8%", edge: true, asc: true },
];

/** which group a currency belongs to, and therefore which capability decides
 *  whether this league has a column for it at all */
const GROUP_OF: Record<Key, "model" | "market" | "roster"> = {
  dvi: "model", cvi: "model", war: "model", ktc: "market", fc: "market", age: "roster",
};
const GROUP_LABEL = { model: "Our model", market: "Dynasty market", roster: "Roster" } as const;

/** four is the ceiling at 390px — see players.css. FantasyCalc stays on the
 *  desktop header and in the drawer, where there is room to sort by it. */
const STRIP: Key[] = ["dvi", "cvi", "war", "ktc", "age"];

/**
 * A TEAM TOTAL IS AN INTEGER in every currency but WAR.
 *
 * The per-player board carries DVI and CVI to one decimal because the figure
 * is 0–100 and the tenth separates two players. Summed over nine starters the
 * figure is in the hundreds and the tenth is noise a mono column pays width
 * for — the Team screen already rounds it ("523 index pts, starters"), and the
 * two screens have to agree or the same roster reads as two numbers.
 */
const FMT: Record<Key, (v: number) => string> = {
  dvi: v => Math.round(v).toLocaleString(),
  cvi: v => Math.round(v).toLocaleString(),
  war: fmtWar,
  ktc: v => Math.round(v).toLocaleString(),
  fc: v => Math.round(v).toLocaleString(),
  age: v => fmt(v, 1),
};

/** what a figure is measured in, under the drawer's cells */
const UNIT: Record<Key, string> = {
  dvi: "index pts", cvi: "index pts", war: "wins, year 1",
  ktc: "market pts", fc: "market pts", age: "years, mean",
};

const figOf = (id: Key, v: number | null): ReactNode => v == null ? NUL : FMT[id](v);

/* ---- the roster slice ---------------------------------------------------- */

type Slice = "all" | "start" | "bench";

const SLICES: { id: Slice; label: string }[] = [
  { id: "all", label: "Roster" },
  { id: "start", label: "Starters" },
  { id: "bench", label: "Bench" },
];

const SLICE_NOTE: Record<Slice, string> = {
  all: "Every rostered player, taxi and IR included — draft picks are not priced here",
  start: "Each column prices its own best legal lineup, not the lineup as set · WAR seats active players only",
  bench: "Everyone that column's own best legal lineup leaves out, taxi and IR included",
};

/* ========================================================================
   ROWS
   ======================================================================== */

/** one player, priced in all five currencies at once */
interface Asset {
  pid: string;
  name: string;
  pos: string;
  f: Record<Key, number | null>;
}

interface Row {
  rid: number;
  team: string;
  manager: string;
  /** how many players the current slice holds — the sample behind every figure
   *  on the row, and the reason a Bench row is not comparable to a Starters one */
  n: number;
  f: Record<Key, number | null>;
  /** the slice's totals split by position, for the drawer. Always all four,
   *  regardless of the position chip — the chip isolates one, this states the
   *  shape the chip is picking from. */
  byPos: Record<string, number | null>;
  /** the largest single holding in the sorted currency */
  top: { name: string; v: number } | null;
}

const ZERO = (): Record<Key, number | null> =>
  ({ dvi: null, cvi: null, war: null, ktc: null, fc: null, age: null });

/** the currencies — every key but age, which rides on DVI's lineup */
const CURRENCIES: Key[] = ["dvi", "cvi", "war", "ktc", "fc"];

/** Sum a currency over a set of assets. A player the source never priced is
 *  ABSENT, not zero — and a set in which nobody was priced returns null, so an
 *  unpriced bench reads as the em dash rather than as a bench worth nothing. */
function total(assets: Asset[], k: Key): number | null {
  let sum = 0, seen = 0;
  for (const a of assets) {
    const v = a.f[k];
    if (v == null) continue;
    sum += v; seen++;
  }
  // age is the one figure that is a mean, not a sum
  return seen ? (k === "age" ? sum / seen : sum) : null;
}

/* ========================================================================
   THE SCREEN
   ======================================================================== */

/**
 * TEAMS IS TWO TENSES, LIKE PLAYERS (Max, 2026-09-28): Value — what the
 * rosters are worth, the board below — and Stats — what the franchises did,
 * in one season or all-time (TeamsStats.tsx). The same control, the same
 * words, the same URL (`?scope=history&season=2025`), so the two boards read
 * as one site; the classic board's Standings and All-time tables live on the
 * right-hand segment now.
 */
export default function Teams() {
  const { meta, league } = useLeague();
  const caps = useLeagueCaps();
  const latest = latestSeasonOf(meta);
  const rosterSeason = rosterSeasonOf(league);
  /* every season with games, newest first, the one being played included */
  const played = useMemo(
    () => meta.seasons.filter(s => s <= (rosterSeason > latest ? rosterSeason : latest))
      .slice().reverse(),
    [meta.seasons, latest, rosterSeason]);
  const [urlScope, setScope] = useScope(played, { allowAll: true });
  /* a league with no price board opens on Stats, as Players does */
  const hasValue = caps.indices || caps.market;
  const scope: ScopeSel = hasValue || urlScope.scope === "history"
    ? urlScope : { scope: "history", season: played[0] };
  const hist = scope.scope === "history";
  const seasons = useMemo(() => played.map(id => ({ id })), [played]);
  /* WHICH PART OF THE SEASON (Max, 2026-09-28) — Players' phase, in the same
     place: the Stats segment's sheet, and written on the segment's face */
  const [phase, setPhase] = useSticky<Phase>(`tmx:${leagueSeg(league)}:phase`, "reg");
  return (
    <>
      <div className="v3-head">
        <h1>Teams</h1>
        <span className="sub">
          {hist
            ? (scope.season === "all" ? "what they did, every season" : `what they did in ${scope.season}`)
            : "what the twelve rosters are worth"}
        </span>
      </div>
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
      {hist ? <TeamsStats season={scope.season} played={played} phase={phase} /> : <ValueBoard />}
    </>
  );
}

function ValueBoard() {
  const { meta, players, league } = useLeague();
  /* Every column on this board is a figure one league's pipeline computes:
     three from the nightly index and projection runs, two from the dynasty
     market. A league with neither has no board here, and it says so rather
     than spinning on "Loading…" over files that are never coming. */
  const caps = useLeagueCaps();
  // names wrap on this board, so its rows are measured to one height
  const evenRows = useEvenRows();
  const betaPath = useBetaPath();
  const rosterSeason = rosterSeasonOf(league);

  const [slice, setSlice] = useState<Slice>("start");
  const [pos, setPos] = useState("ALL");
  const [open, setOpen] = useState<number | null>(null);

  /* 900px, not style.css's 640px: the beta shell's own desktop breakpoint is
     where the nav bar becomes a rail and the tables gain their padding. */
  const mobile = useMobile("(max-width: 899px)");

  /** in season the WAR column is the pace figure, and says so */
  const inseason = useOutlook1().inseason;
  /** the columns this league HAS. Each is one pipeline's output, and a column
   *  of em dashes twelve rows deep is not a column. */
  const cols = useMemo(
    () => COLS.filter(c => GROUP_OF[c.id] === "model" ? caps.indices
      : GROUP_OF[c.id] === "market" ? caps.market : caps.projections && caps.indices)
      .map(c => c.id === "war" && inseason ? { ...c, label: "WAR pace", short: "Pace" } : c),
    [caps.indices, caps.market, caps.projections, inseason]);
  const groups = useMemo(() => (["model", "market", "roster"] as const)
    .map(g => ({ label: GROUP_LABEL[g], span: cols.filter(c => GROUP_OF[c.id] === g).length }))
    .filter(g => g.span > 0), [cols]);
  const strip = useMemo(
    () => STRIP.filter(k => cols.some(c => c.id === k)), [cols]);

  const s = useSort<Key>("dvi");
  // a sort key this league has no column for orders the board invisibly
  useEffect(() => {
    if (cols.length && !cols.some(c => c.id === s.sort)) s.onSort(cols[0].id);
  }, [cols, s]);

  const dviQ = useDviQuery();
  const cviQ = useCviQuery();
  // WAR PACE (Max, 2026-10-07): the same per-player figure the Players board,
  // the Team screen and the player page print — banked + the rest of the
  // season in season, the full-season year 1 out of it. The League screen's
  // power rankings keep the full-season figure; they rank strength, not pace.
  const projWar = usePaceWar1();
  const valsQ = useJson<Values>(
    caps.market ? "data/values.json" : null, "globalDaily");
  const teamsQ = useJson<Team[]>(`${rosterSeason}/teams.json`);
  /* ages, off the projection matrix — the file the outlook already fetches */
  const mxQ = useJson<MatrixFile>(caps.projections ? "projections_matrix.json" : null);

  /* ---- every roster, priced ---------------------------------------------- */

  /** THE STARTERS ARE COMPUTED ONCE PER ROSTER PER CURRENCY, not per render of
   *  a row: `starterSet` runs over the whole roster in each currency, and both
   *  slices fall out of that currency's own set, so Starters and Bench are
   *  provably complementary in every column. */
  const priced = useMemo(() => {
    const dvi = dviQ.data, cvi = cviQ.data, teams = teamsQ.data;
    if (!teams) return null;
    if (caps.indices && (!dvi || !cvi || !projWar)) return null;
    if (caps.market && !valsQ.data) return null;
    const lineup = lineupOf(meta);
    const ageOf = new Map((mxQ.data?.players ?? []).map(m => [m.pid, m.age ?? null]));
    return teams.map(t => {
      const assets: Asset[] = t.players.map(pid => {
        const d = dvi?.players[pid];
        const v = caps.market ? valsQ.data?.players?.[pid] : undefined;
        return {
          pid,
          name: pInfo(players, pid)[0],
          // the INDEX's position where it has one: it is the position the
          // figure was computed for, so a pool built from it cannot seat a
          // player in a slot his price was never measured in
          pos: d?.pos ?? players[pid]?.[1] ?? "?",
          f: {
            dvi: d?.dvi ?? null,
            cvi: cvi?.players[pid]?.cvi ?? null,
            war: projWar?.[pid] ?? null,
            // through ktcOf, never row.ktc: KTC publishes four ladders and this
            // league sits on one of them (meta.tep). Reading the base column
            // prices a TE-premium league's tight ends in the wrong market.
            ktc: ktcOf(v, meta.tep),
            fc: v?.fc ?? null,
            age: ageOf.get(pid) ?? null,
          },
        };
      });
      /* ONE `starterSet` PER CURRENCY. A player that currency never priced is
         out of its pool rather than seated at zero, which is why a column can
         seat eight where another seats nine, and why the drawer states the
         count it is summing over. */
      const seatable = assets.map(a => ({ id: a.pid, pos: a.pos, f: a.f }));
      /* WAR SEATS ACTIVE PLAYERS ONLY (Max, 2026-10-07): a taxi or IR body
         cannot be started, so the WAR lineup leaves them out — the Team
         screen's lineup band and its Proj WAR strip always have. The indices
         and the market price an asset, so they keep the whole roster, which
         is also what the Team strip's DVI/CVI starters read. */
      const inactive = new Set([...(t.taxi ?? []), ...(t.reserve ?? [])]);
      const startersBy = {} as Record<Key, Set<string>>;
      for (const k of CURRENCIES)
        startersBy[k] = starterSet(
          k === "war" ? seatable.filter(a => !inactive.has(a.id)) : seatable,
          a => a.f[k], lineup);
      // age has no lineup of its own: the classic board's, DVI's best nine
      startersBy.age = startersBy.dvi;
      return {
        rid: t.roster_id, team: t.team, manager: t.manager,
        all: assets, startersBy,
      };
    });
  }, [dviQ.data, cviQ.data, teamsQ.data, valsQ.data, projWar, players, meta, caps, mxQ.data]);

  const rows = useMemo<Row[] | null>(() => {
    if (!priced) return null;
    return priced.map(p => {
      /** the slice IN ONE CURRENCY — "starters" is that currency's own best
       *  legal lineup, and "bench" is exactly what it left out */
      const sliceOf = (k: Key) => slice === "all" ? p.all
        : slice === "start" ? p.all.filter(a => p.startersBy[k].has(a.pid))
          : p.all.filter(a => !p.startersBy[k].has(a.pid));
      const f = ZERO();
      for (const k of Object.keys(f) as Key[]) {
        const in_ = sliceOf(k);
        f[k] = total(pos === "ALL" ? in_ : in_.filter(a => a.pos === pos), k);
      }
      // the drawer reads the SORTED currency, so its sample is that one's
      const lead = sliceOf(s.sort);
      const kept = pos === "ALL" ? lead : lead.filter(a => a.pos === pos);
      const byPos: Record<string, number | null> = {};
      for (const q of ["QB", "RB", "WR", "TE"])
        byPos[q] = total(lead.filter(a => a.pos === q), s.sort);
      let top: Row["top"] = null;
      for (const a of kept) {
        const v = a.f[s.sort];
        if (v != null && (top == null || v > top.v)) top = { name: a.name, v };
      }
      return {
        rid: p.rid, team: p.team, manager: p.manager,
        n: kept.length, f, byPos, top,
      };
    });
  }, [priced, slice, pos, s.sort]);

  const ordered = useMemo(
    () => rows ? sortBy(rows, r => r.f[s.sort], s.dir) : null,
    [rows, s.sort, s.dir]);

  // Changing the slice restates every figure on the board, so an open drawer
  // would be answering the previous question. Sorting and the position chips
  // deliberately do NOT close it: those re-order and narrow the same twelve
  // rows, and the drawer re-reads the sorted currency as it goes.
  useEffect(() => { setOpen(null); }, [slice]);

  /* ---- the phone row's demoted keys ------------------------------------- */

  const micro = useMemo(
    () => strip.filter(k => k !== s.sort).slice(0, 3), [strip, s.sort]);

  /* The queries this league actually issues. `useJson(null)` never loads and
     never errors, so a league with no market feed does not wait on one. */
  /* mxQ is in the list because the board waits on it: `priced` holds for
     `usePaceWar1`, which is null for good when projections_matrix.json fails,
     and with the matrix missing from this list that was a permanent
     "Loading…" instead of the error panel. */
  const queries = [...(caps.indices ? [dviQ, cviQ, mxQ] : []), valsQ, teamsQ];
  const ready = ordered != null && !queries.some(x => x.loading);
  /* A FAILED FETCH IS NOT A SLOW ONE. Stated as "everything settled and there
     is still no board" rather than as "something errored": useDviQuery reports
     the missing index_models.json that sent it to the dvi.json fallback, and
     that fallback usually lands. */
  const failed = ordered == null
    && !queries.some(x => x.loading) && queries.some(x => x.error);

  const colOf = (id: Key) => cols.find(c => c.id === id) ?? COLS.find(c => c.id === id)!;
  /* Two identity columns plus the figure columns on desktop; spine, identity
     and the one figure cell on a phone. The drawer spans whatever that is. */
  const span = mobile ? 3 : 2 + cols.length;

  return (
    <>

      {/* TWO CHIP GROUPS, ONE ROW, and neither of them is gold. Both FILTER —
          they change which players a row is built from, not how the rows are
          ordered — so they take the `--sel` fill the beta shell already uses
          for "this subset is selected", and the accent stays on the sort. That
          is the same call players.css makes about its position chips, which is
          why this screen reuses that override rather than writing a second. */}
      <div className="v3-filters plx-filters tmx-filters">
        {SLICES.map(x => (
          <button key={x.id} type="button" className={`chip${slice === x.id ? " on" : ""}`}
            onClick={() => setSlice(x.id)}>{x.label}</button>
        ))}
        <span className="tmx-sep" aria-hidden="true" />
        {POS_CHIPS.map(p => (
          <button key={p} type="button" className={`chip${pos === p ? " on" : ""}`}
            onClick={() => setPos(p)}>{p}</button>
        ))}
      </div>

      {mobile && (
        <div className="plx-sort">
          {/* THE DIRECTION, as its own control — the Players board's, so a
              phone can flip a column here too (Max, 2026-09-28) */}
          <button type="button" className="plx-dir" aria-label={s.dir === -1 ? "Most first" : "Least first"}
            onClick={() => s.onSort(s.sort)}>{s.dir === -1 ? "▾" : "▴"}</button>
          {/* A key picker, not a toggle: a mis-tap on the segment that is
              already lit silently reversing the whole board is not a control
              anyone can read. Re-tapping the lit segment is a no-op. */}
          <LensStrip label="Sort" value={s.sort}
            onChange={k => { if (k !== s.sort) s.onSort(k, colOf(k).asc); }}
            options={strip.map(k => {
              const c = colOf(k);
              return { id: k, label: c.short ?? c.label };
            })} />
        </div>
      )}

      <Band label={`${SLICES.find(x => x.id === slice)!.label} · ${rosterSeason}`}
        note={SLICE_NOTE[slice]} />

      {/* NOT A DROPPED FETCH — A LEAGUE THE FIGURES ARE NOT COMPUTED FOR. Every
          column here comes from the nightly index, projection or market runs,
          and all three cover the home league only. */}
      {!cols.length ? (
        <div className="tnote screen">
          Not published for {league.name}. Every column on this board is a dynasty figure —
          DVI, CVI and projected WAR from the nightly model runs, KeepTradeCut and
          FantasyCalc from the dynasty market — and the model runs cover the home league
          while the market prices a format this league does not play. What each franchise
          has actually done is on League, and its roster is on its own page.
        </div>
      ) : failed ? <DataError what="The board didn't load" />
        : !ready || !ordered ? <div className="empty">Loading…</div> : (
        <table ref={evenRows} className="v3tbl plx-tbl plx-cur tmx-wrap">
          {!mobile && (
            <thead>
              <tr className="plx-grp">
                <th className="sp" />
                <th className="t" />
                {groups.map(g => (
                  <th key={g.label} className="plx-edge" colSpan={g.span}>{g.label}</th>
                ))}
              </tr>
              <tr className="plx-cols">
                <th className="c sp">#</th>
                <th className="t">Franchise</th>
                {cols.map(c => (
                  <Th key={c.id} id={c.id} label={c.label} align="n" width={c.width}
                    asc={c.asc} sort={s.sort} dir={s.dir} onSort={s.onSort} />
                ))}
              </tr>
            </thead>
          )}
          <tbody>
            {ordered.map((r, i) => (
              /* KEYED BY RID, and the drawer keyed with it. Sorting reorders
                 these nodes in place rather than remounting the list, which is
                 what keeps the reader's scroll position where they left it. */
              <Fragment key={r.rid}>
                <TapRow className={`${i % 2 ? "zebra" : ""}${open === r.rid ? " plx-on" : ""}`}
                  onTap={() => setOpen(open === r.rid ? null : r.rid)}>
                  {/* No accent on the leader's ordinal. "Top by whatever you
                      last sorted by" is not a threshold, and this screen spends
                      its accent on the sort. No position color either — a
                      franchise has no position. */}
                  <Spine rank={i + 1} />
                  {/* THE NAME IS THE LINK, THE ROW IS THE DRAWER — the Players
                      board's split. The name goes straight to the team page;
                      anywhere else on the row opens the drawer in place. */}
                  <IdCell name={r.team} to={betaPath(`/team/${r.rid}`)}
                    sub={`${r.manager} · ${r.n} player${r.n === 1 ? "" : "s"}`} />
                  {mobile ? (
                    <td className="n plx-lead">
                      <span className="f hd">{figOf(s.sort, r.f[s.sort])}</span>
                      {micro.length > 0 && (
                        <div className="plx-micro">
                          {micro.map(k => (
                            <span key={k} className="o">
                              {(colOf(k).short ?? colOf(k).label).toUpperCase()}
                              <b>{figOf(k, r.f[k])}</b>
                            </span>
                          ))}
                        </div>
                      )}
                    </td>
                  ) : cols.map((c, ci) => (
                    <td key={c.id} className={`n${ci === 0 || GROUP_OF[c.id] !== GROUP_OF[cols[ci - 1].id] ? " plx-edge" : ""}`}>
                      <span className={`f${c.id === s.sort ? " hd" : ""}`}>
                        {figOf(c.id, r.f[c.id])}
                      </span>
                    </td>
                  ))}
                </TapRow>
                {open === r.rid && (
                  <tr className="plx-drawrow">
                    <td colSpan={span}>
                      <Drawer r={r} k={s.sort} label={colOf(s.sort).label} slice={slice}
                        to={betaPath(`/team/${r.rid}`)} />
                    </td>
                  </tr>
                )}
              </Fragment>
            ))}
          </tbody>
        </table>
      )}

      <div className="tnote screen">
        Every figure is a SUM over the slice above — depth counts, so a Roster figure and
        a Starters figure are different questions and not two readings of one. Under
        Starters each column prices ITS OWN best legal lineup: the best dynasty nine and
        the best win-now nine are not the same nine players, so DVI sums the lineup DVI
        would field and KTC sums the one KTC would, which is the same rule the Team screen's
        figure strip and the classic Value board state. Bench is exactly what that column's
        own lineup left out. A player a currency never priced is out of its lineup rather
        than seated at zero, so two columns can seat different numbers of people — the
        drawer states the count behind the figure you sorted by. DVI and CVI are index
        points, not value, and the two markets are in their own currencies — none of the
        five are blended. Draft picks are not counted anywhere on this board: a pick has a
        price and a WAR stream but no index of its own, so three columns could carry it and
        two could not. What each player is worth on his own is under Players.
      </div>
    </>
  );
}

/* ========================================================================
   THE DRAWER

   Below the row, inside the table flow, with the accent top rule — never a
   modal and never appended after the table, which on a phone would open the
   detail eleven rows below the row that was tapped.

   Six cells, the same grid the Players drawers use, and every one of them is
   in the SORTED currency: the row above states one number per currency, so the
   question a drawer answers is "where does that number come from", not "what
   are the other four".
   ======================================================================== */

function Fig({ k, v, sub, word }: {
  k: string; v: ReactNode; sub?: ReactNode;
  /** a name — a word in a figure slot, not a numeral */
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

function Drawer({ r, k, label, slice, to }: {
  r: Row; k: Key; label: string; slice: Slice; to: string;
}) {
  const nav = useNavigate();
  const sliceLabel = SLICES.find(x => x.id === slice)!.label.toLowerCase();
  return (
    <div className="plx-draw">
      <div className="hd">
        <span className="nm">{r.team}</span>
        <span className="mt">{r.manager} · {label} by position</span>
      </div>
      <div className="plx-figs">
        {["QB", "RB", "WR", "TE"].map(q => (
          <Fig key={q} k={q} v={r.byPos[q] == null ? NUL : FMT[k](r.byPos[q]!)}
            sub={r.byPos[q] == null ? "nobody priced" : UNIT[k]} />
        ))}
        {/* THE SLICE'S SIZE, because every figure above it is a sum and a sum
            without its sample is not comparable across rows. */}
        <Fig k="Players" v={r.n} sub={`in the ${sliceLabel}`} />
        {/* The largest single holding, which is what a sum hides: two rosters
            can total the same and one of them is one player. */}
        <Fig k={k === "age" ? "Oldest" : "Biggest"} v={r.top?.name ?? NUL} word
          sub={r.top ? `${FMT[k](r.top.v)} ${UNIT[k]}` : "nobody priced"} />
      </div>
      <div className="plx-note">
        The four position totals cover the whole {sliceLabel}, not the position chip's
        selection — the chip isolates one of these, and the split is what it is picking
        from. Every cell is in {label}; change the sort to re-read the drawer in another
        currency.
      </div>
      <a className="plx-go" href={`#${to}`}
        onClick={e => {
          e.stopPropagation();
          if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
          e.preventDefault(); nav(to);
        }}>Team page</a>
    </div>
  );
}
