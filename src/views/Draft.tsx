import { useMemo, useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import type { DraftPick, Drafts, Franchises, PickBucket, PickValues } from "../lib/types";
import { useJson } from "../lib/useJson";
import { fmtWar, sgn, sgnWar2 as sgnWar, warInk } from "../lib/stats";
import { LEAGUE_TEAMS, rosterSeasonOf } from "../lib/league";
import { useLeague, useShellPath } from "../lib/context";
import { useLeagueCaps } from "../lib/caps";
import { useDraftOrder } from "../lib/useDraftOrder";
import { buildHistory, type History } from "../lib/draftHistory";
import DraftBoardGrid from "../components/DraftBoardGrid";
import PickTable from "../components/PickTable";
import TScroll from "../components/TScroll";
import { useMobile } from "../lib/useWidth";
import { boxStats } from "../components/BoxMarks";
import { lum, mix } from "../lib/color";
const ROUNDS = [1, 2, 3, 4];
const SLOTS = ROUNDS.flatMap(rd =>
  Array.from({ length: LEAGUE_TEAMS }, (_, i) => `${rd}.${String(i + 1).padStart(2, "0")}`));

/**
 * A finite [lo, hi] plot domain from whatever observations exist.
 *
 * Empty gives the default WAR window rather than Infinity/−Infinity; a
 * degenerate one (a single slot, or every whisker landing on the same value) is
 * widened, because lo === hi divides by zero in every position calc downstream.
 */
function axisDomain(vals: number[], fallback: [number, number] = [-1, 2]): { lo: number; hi: number } {
  if (!vals.length) return { lo: fallback[0], hi: fallback[1] };
  const lo = Math.min(...vals), hi = Math.max(...vals);
  if (!Number.isFinite(lo) || !Number.isFinite(hi)) return { lo: fallback[0], hi: fallback[1] };
  return hi - lo < 0.5 ? { lo: lo - 0.5, hi: hi + 0.5 } : { lo, hi };
}

/** median of the values present; null when there are none */
function med(a: (number | null)[]): number | null {
  const s = a.filter((v): v is number => v != null).sort((x, y) => x - y);
  if (!s.length) return null;
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

/** a rookie pick from THIS league, deduped, with the franchise that drafted it */
interface Pick extends DraftPick { drafter: string; per: number }

/** one row of the returns table at any of its three depths */
interface TreeNode {
  key: string;
  /** 0 = round, 1 = Early/Mid/Late tier, 2 = exact slot */
  depth: 0 | 1 | 2;
  label: string;
  /** the tier's slot range, printed under its label */
  sub?: string;
  cells: { v: number | null; pending: boolean }[];
  med: number | null;
  hit: number | null;
  hitN: number;
  fran: number | null;
  franN: number;
  /** share of deepest-year observations that are out-of-league zeros */
  out: number | null;
  children: TreeNode[];
}

/**
 * Two sources, deliberately separated:
 *
 *  - "What is a pick at this slot worth?" (box plots, heat map, returns
 *    table) reads `pick_values.json` — the crawled rookie-draft corpus:
 *    thousands of 12-team superflex leagues distilled to a fixed budget of
 *    weighted reps per slot, every observation calibrated to this league's
 *    WAR scale. meta carries three counts (see pick_value.py); the page
 *    headlines picks_analyzed — the coverage number, by Max's explicit call:
 *    the scale of the crawl is the point. It is always labeled "analyzed"
 *    (never bare "picks"), and the footer names picks_distinct, the honest
 *    evidence count, beside it. The five hand-curated leagues are only the
 *    fallback when the corpus is missing.
 *
 *  - "What did WE do with our picks?" (best / worst value over slot) reads
 *    `drafts.json`, because that table names our players and our franchises.
 */
export default function Draft() {
  const nav = useNavigate();
  const lp = useShellPath();
  /** "returns" (the corpus analytics) or "history" (the draft boards: the
   *  next draft as it stands, then every draft held). The chip reads "Draft
   *  boards" since 2026-12-01; the route keeps its name so links still land. */
  const scope = useParams().sub === "history" ? "history" : "returns";
  // one nested table now: keys are "1" (round), "1E" (tier), "1.01" (slot)
  const [open, setOpen] = useState<Record<string, boolean>>({ "1": true });
  /* THE RETURNS TABLE ON A PHONE (Max, 2026-10-06): eleven figure columns at
     375px ran into each other ("+0.29+0.41+0.42") and pushed the three summary
     columns off the right edge. Below 640px the table takes a lens instead:
     Summary (median, hit %, franchise %) fits the screen with no scroll, and
     By season shows the year columns at a width that cannot collide, scrolling
     sideways with the round/tier/pick column pinned. Desktop shows both. */
  const narrow = useMobile();
  const [dlens, setDlens] = useState<"sum" | "yrs">("sum");

  const draftsFile = useJson<Drafts>("drafts.json");
  const drafts = draftsFile.data;
  const err = draftsFile.error;
  const fr = useJson<Franchises>("franchises.json").data;
  const pv = useJson<PickValues>("pick_values.json", "leagueDaily").data;

  /** slot-value blocks, from the multi-league corpus */
  const corpus = useMemo(() => {
    // `dist` and `years_published` are required by the type but this file is
    // built by a crawl that can publish a partial payload — a bucket without a
    // dist, or a meta without years, threw straight out of render. Absent means
    // "no observations", which every reader below already handles.
    if (!pv?.picks?.length || !pv.meta?.years_published?.length) return null;
    const years = pv.meta.years_published.map(String);
    const bySlot = new Map(pv.picks.map(b => [b.bucket, b]));
    /** a bucket's observations for one career year — [] when either is missing */
    const distOf = (b: PickBucket | undefined, y: string): number[] => b?.dist?.[y] ?? [];
    /** every per-season observation for a slot, pooled across career years */
    const pool = (slot: string): number[] => {
      const b = bySlot.get(slot);
      return b ? years.flatMap(y => distOf(b, y)) : [];
    };
    const slotMed: Record<string, number | null> = {};
    for (const s of SLOTS) slotMed[s] = med(pool(s));

    const byRound = ROUNDS.map(rd => {
      const d = SLOTS.filter(s => s.startsWith(`${rd}.`)).flatMap(pool);
      // p5/p95 whiskers, not min/max: this is a pooled corpus, so a single
      // outlier season recurs across every slot a player was ever taken at
      // and min/max read the same in three of the four rounds. See boxStats.
      return { round: rd, n: d.length, s: d.length >= 2 ? boxStats(d, "p5p95") : null };
    });

    const ages = years.map(Number);
    const pendingAges = [Math.max(...ages) + 1];

    // ---- the nested table: round -> Early/Mid/Late -> exact pick ----------
    // EVERY level is the median of ITS OWN pooled observations. A parent is
    // therefore NOT the median of the rows beneath it — round 1's 168 year-3
    // picks have a median of +0.38 while its three tiers read +0.61 / +0.26 /
    // +0.19, and the pooled figure is the true one. This is exactly what the
    // old split career-year / tier tables disagreed about: the career-year
    // round row pooled, the tier round row took the median of three summaries
    // (which, with three tiers, just reprinted the middle one). Same picks,
    // two answers. Pooling at every level is the rule now; the footnote says so.
    const hitOf = (b?: PickBucket) => ({ hit: b?.hit_rate ?? null, hitN: b?.hit_n ?? 0 });
    const franOf = (b?: PickBucket) => ({ fran: b?.fran_rate ?? null, franN: b?.fran_n ?? 0 });
    /** pooled the same way as hit: matured picks summed, never a mean of rates */
    const poolFran = (bs: PickBucket[]) => {
      const franN = bs.reduce((a, b) => a + (b.fran_n ?? 0), 0);
      return { franN, fran: franN ? bs.reduce((a, b) => a + (b.fran_rate ?? 0) * (b.fran_n ?? 0), 0) / franN : null };
    };
    /** pooled hit rate — matured picks summed, never an average of percentages */
    const poolHit = (bs: PickBucket[]) => {
      const hitN = bs.reduce((a, b) => a + (b.hit_n ?? 0), 0);
      return { hitN, hit: hitN ? bs.reduce((a, b) => a + (b.hit_rate ?? 0) * (b.hit_n ?? 0), 0) / hitN : null };
    };
    // Out-of-league share at the deepest year the pipeline publishes it for.
    // out_rate carries a stricter maturity gate than the WAR columns (deeper
    // years are class-thin survivor noise), so this is NOT years[-1]: read
    // what actually arrived and let the column deepen as classes mature.
    const outYears = years.filter(y => (pv.bands ?? []).some(b => b.out_rate?.[y] != null));
    const lastY = outYears[outYears.length - 1] ?? "";
    const outOf = (b?: PickBucket): number | null => b?.out_rate?.[lastY] ?? null;
    /** pooled like poolHit: observations summed, never an average of rates */
    const poolOut = (bs: PickBucket[]): number | null => {
      const N = bs.reduce((a, b) => a + (b.n?.[lastY] ?? 0), 0);
      return N ? bs.reduce((a, b) => a + (b.out_rate?.[lastY] ?? 0) * (b.n?.[lastY] ?? 0), 0) / N : null;
    };
    const mkNode = (
      key: string, depth: 0 | 1 | 2, label: string, sub: string | undefined,
      distFor: (y: string) => number[], hit: { hit: number | null; hitN: number },
      fran: { fran: number | null; franN: number }, out: number | null,
      children: TreeNode[],
    ): TreeNode => {
      const cells = [
        ...years.map(y => ({ v: med(distFor(y)), pending: false })),
        ...pendingAges.map(() => ({ v: null, pending: true })),
      ];
      return {
        key, depth, label, sub, children, ...hit, ...fran, out, cells,
        med: med(cells.filter(c => !c.pending).map(c => c.v)),
      };
    };
    /** a band names its slot range for display ("1.01–1.04"); parse it back so
     *  the tier's children are the real slots, with an E/M/L fallback */
    const bandSlots = (b: PickBucket): string[] => {
      const m = /(\d)\.(\d{2})\D+(\d)\.(\d{2})/.exec(b.slots ?? "");
      const rd = m ? +m[1] : +b.bucket[0];
      const a = m ? +m[2] : ({ E: 1, M: 5, L: 9 }[b.bucket[1]] ?? 1);
      const z = m ? +m[4] : a + 3;
      return Array.from({ length: z - a + 1 }, (_, i) => `${rd}.${String(a + i).padStart(2, "0")}`);
    };
    const tree: TreeNode[] = ROUNDS.map(rd => {
      const rdSlots = SLOTS.filter(s => s.startsWith(`${rd}.`));
      const bands = (pv.bands ?? []).filter(b => +b.bucket[0] === rd);
      const tierNodes = bands.map(b => mkNode(
        b.bucket, 1, b.label ?? b.bucket, b.slots,
        y => distOf(b, y), hitOf(b), franOf(b), outOf(b),
        bandSlots(b).map(s => mkNode(
          s, 2, s, undefined,
          y => distOf(bySlot.get(s), y), hitOf(bySlot.get(s)), franOf(bySlot.get(s)),
          outOf(bySlot.get(s)), [],
        )),
      ));
      const rdBuckets = bands.length ? bands
        : rdSlots.map(s => bySlot.get(s)).filter((b): b is PickBucket => !!b);
      return mkNode(
        String(rd), 0, `RD ${rd}`, undefined,
        y => rdSlots.flatMap(s => distOf(bySlot.get(s), y)),
        poolHit(rdBuckets), poolFran(rdBuckets), poolOut(rdBuckets),
        tierNodes,
      );
    });

    const ns = SLOTS.map(s => pool(s).length).filter(n => n > 0);
    const spans = byRound.flatMap(b => b.s ? [b.s.mn, b.s.mx] : []);
    return {
      tree, hitThreshold: pv.meta.hit_threshold_war,
      lastAge: outYears.length ? Number(lastY) : null,
      slotMed, byRound, ages, pendingAges,
      // The axis spans what is actually DRAWN, not what was observed. Since
      // the whiskers stop at p5/p95 the corpus extremes (−1.49 / +2.42) are
      // off-plot, and keeping them as the domain left a full unit of empty
      // gutter past the longest whisker.
      //
      // A sparse pick_values.json can leave every round below the two
      // observations boxStats needs, and Math.min/max over nothing is
      // ±Infinity: the domain inverts, every tick position goes NaN and the
      // whole box-plot panel draws blank. Fall back to a plain WAR domain and
      // let the empty rows say there is nothing to plot.
      ...axisDomain(spans),
      cellN: ns.length ? (Math.min(...ns) === Math.max(...ns)
        ? `n=${ns[0]} per cell` : `n=${Math.min(...ns)}–${Math.max(...ns)} per cell`) : "",
      // Max's call (2026-08-04): headline the COVERAGE number — the scale of
      // the crawl is the point of the page. It always renders labeled
      // "picks analyzed", never bare "picks", and the footer carries
      // picks_distinct (the evidence count) alongside it.
      picks: pv.meta.picks_analyzed ?? pv.meta.picks_used,
      distinct: pv.meta.picks_distinct ?? null,
      classes: pv.meta.classes,
    };
  }, [pv]);

  /** every draft, pick by pick, for the history boards — startup included */
  const history = useMemo(
    () => (drafts ? buildHistory(drafts, fr) : null), [drafts, fr]);

  /** our own draft record, for the two tables that name names */
  const league = useMemo(() => {
    if (!drafts) return null;
    const nameOf = (rid: string): string => {
      const f = fr?.[rid];
      return f?.seasons.length ? f.seasons[f.seasons.length - 1].name : `Roster ${rid}`;
    };
    // drafts.json lists a traded pick under BOTH franchises — dedupe on
    // season|slot|pid and keep the `traded: false` entry, whose key is the
    // franchise that actually made the selection.
    const uniq = new Map<string, { p: DraftPick; rid: string }>();
    for (const [rid, picks] of Object.entries(drafts))
      for (const p of picks) {
        if (p.kind !== "rookie") continue;
        const k = `${p.season}|${p.slot}|${p.pid}`;
        const cur = uniq.get(k);
        if (!cur || (cur.p.traded && !p.traded)) uniq.set(k, { p, rid });
      }
    const all: Pick[] = [...uniq.values()].map(({ p, rid }) => ({
      ...p, drafter: nameOf(rid), per: p.years > 0 ? p.war / p.years : 0,
    }));
    const graded = all.filter(p => p.years > 0);
    const classes = [...new Set(all.map(p => p.season))].sort();
    const gradedClasses = [...new Set(graded.map(p => p.season))].sort();
    const pendingClasses = classes.filter(s => !gradedClasses.includes(s));

    // ranked by war − expected, NOT raw WAR
    const withDiff = graded.filter(p => p.expected != null && p.diff != null)
      .sort((a, b) => (b.diff ?? 0) - (a.diff ?? 0));
    return {
      n: graded.length, gradedClasses, pendingClasses,
      best: withDiff.slice(0, 8), worst: withDiff.slice(-8).reverse(),
    };
  }, [drafts, fr]);

  if (err) return <div className="empty">No draft data yet.</div>;
  if (!league) return <div className="empty">Loading draft data…</div>;

  // ---- (a) geometry: WAR per season ----
  // The axis ends ON the outermost ticks: each end is the observed extreme
  // rounded outward to the next 0.5. Padding to an arbitrary offset left the
  // plot running past its own last tick, which reads as a broken scale.
  // Returns are lopsided (best season well past +2, worst around −1.5), so the
  // axis is not symmetric about zero — zero keeps its emphasized gridline.
  const W = 800;
  const step = ((corpus?.hi ?? 0) - (corpus?.lo ?? 0)) <= 6 ? 0.5 : 1;
  const LO = +(Math.floor((corpus?.lo ?? 0) / step) * step).toFixed(2);
  const HI = +(Math.ceil((corpus?.hi ?? 0) / step) * step).toFixed(2);
  const sx = (v: number) => Math.max(0, Math.min(W, ((v - LO) / (HI - LO)) * W));
  /** axis position 0-100 — NOT the shared rate/meterWidth helpers */
  const axisPct = (v: number) => (v - LO) / (HI - LO) * 100;
  const pctX = (v: number) => axisPct(v).toFixed(2) + "%";
  const TICKS: number[] = [];
  for (let t = LO; t <= HI + 1e-9; t += step) TICKS.push(+t.toFixed(2));

  // ---- (b) diverging ramp: green for gains, rose for losses ----
  const medAll = Object.values(corpus?.slotMed ?? {}).filter((v): v is number => v != null);
  const hiPos = Math.max(0.01, ...medAll.filter(v => v > 0));
  const hiNeg = Math.max(0.01, ...medAll.filter(v => v < 0).map(Math.abs));
  /* The ramp is data encoding and keeps its literal stops (each cell inks
     itself off its own luminance, so it reads on any board). The two cells
     that carry no value, empty and dead-even, are surfaces rather than data:
     they take the board's tokens so a light theme draws no dark slabs. */
  const heatBg = (m: number | null) => m == null ? "var(--zebra)" : Math.abs(m) < 0.005 ? "var(--band)"
    : m > 0 ? mix("#2e8f56", "#43d783", Math.sqrt(m / hiPos))
      : mix("#241419", "#a8474f", Math.sqrt(Math.abs(m) / hiNeg));
  // Ink comes from the cell's own computed luminance, not from the value:
  // dark on the light greens, cream on the dark roses. The switch at 0.173 is
  // where each option stops clearing 4.5:1, so no cell lands in the band where
  // neither reads. A single flat ink can't cover a ramp this wide.
  const heatFg = (m: number | null) => m == null ? "var(--dim3)" : Math.abs(m) < 0.005 ? "var(--dim)"
    : lum(heatBg(m)) > 0.173 ? "#08170e" : "#fdeee0";
  // The ramp's endpoints, and ONLY that — they label the two ends of the
  // color legend. They used to also ring the matching cells in the grid,
  // which marked 1.01 and 4.12 every time: the first and last pick of the
  // draft, already the darkest green and the darkest rose.
  const worstSlot = medAll.length ? Math.min(...medAll) : 0;
  const bestSlot = medAll.length ? Math.max(...medAll) : 0;
  const legend = [-1, -0.66, -0.33, -0.08, 0, 0.12, 0.3, 0.5, 0.72, 0.88, 1]
    .map(u => heatBg(u * (u < 0 ? hiNeg : hiPos)));

  const roundMed = (rd: number) => corpus?.byRound.find(b => b.round === rd)?.s?.md ?? null;

  const yearCols = corpus ? [...corpus.ages.map(a => ({ label: `Yr ${a}`, pending: false })),
    ...corpus.pendingAges.map(a => ({ label: `Yr ${a}*`, pending: true }))] : [];
  const showYears = !narrow || dlens === "yrs";
  const showSum = !narrow || dlens === "sum";
  /* Widths per layout. A year figure ("+0.29", "−0.53") needs ~58px in the
     mono face, so the full table's minimum width grows with the year count
     rather than sitting at a fixed 640px that let figures overrun their cells. */
  const YR_PX = 62, LBL_PX = narrow ? 112 : 170;
  const minW = narrow
    ? (showYears ? LBL_PX + yearCols.length * YR_PX : 0)
    : Math.max(640, LBL_PX + yearCols.length * YR_PX + 280);
  const W_FIRST = narrow ? (showYears ? +(LBL_PX / minW * 100).toFixed(2) : 37) : 19;
  const W_MED = narrow ? 23 : 13, W_HIT = narrow ? 18 : 10, W_OUT = narrow ? 22 : 11;
  const W_YEAR = ((100 - W_FIRST - (showSum ? W_MED + W_HIT + W_OUT : 0))
    / Math.max(1, yearCols.length)).toFixed(2) + "%";

  // The table is a tree flattened to rows: a node is visible when every
  // ancestor is open, which is exactly "push, then recurse if open".
  const treeRows: TreeNode[] = [];
  if (corpus) {
    const walk = (n: TreeNode) => {
      treeRows.push(n);
      if (open[n.key]) n.children.forEach(walk);
    };
    corpus.tree.forEach(walk);
  }
  const allKeys = corpus
    ? corpus.tree.flatMap(r => [r.key, ...r.children.map(t => t.key)])   // leaves have nothing to open
    : [];
  const allOpen = allKeys.length > 0 && allKeys.every(k => open[k]);
  const toggleAll = () =>
    setOpen(allOpen ? {} : Object.fromEntries(allKeys.map(k => [k, true])));

  const chip = (label: string, to: string, on: boolean) => (
    <button key={to} type="button" className={`chip ${on ? "on" : ""}`}
      onClick={() => nav(lp(to))}>{label}</button>
  );

  return (
    /* `.draft-screen` is the hook beta.css uses to set this page's figures in
       the shell's mono face; the classic board ignores it */
    <div className="draft-screen">
      <div className="screen-head">
        <span className="screen-title">Draft</span>
        {chip("Returns", "/draft", scope === "returns")}
        {chip("Draft boards", "/draft/history", scope === "history")}
        {scope === "returns" && (
          <span className="screen-note">
            {corpus && <><b>{corpus.picks.toLocaleString()}</b> picks analyzed, {corpus.classes} · </>}
            <b>{league.n}</b> of ours graded
            {league.pendingClasses.length ? ` · ${league.pendingClasses.join(", ")} not yet scored` : ""}
          </span>
        )}
      </div>

      {scope === "history" && (history
        ? <DraftBoards history={history} />
        : <div className="empty">Loading draft boards…</div>)}

      {scope === "returns" && corpus && <>
        {/* (a) WAR per season by round */}
        <div style={{ padding: "0 var(--pad) 20px" }}>
          <div className="panel" style={{ margin: 0 }}>
            <div className="chart-label">
              WAR per season since drafted — box is the middle 50%, whiskers the 5th–95th percentile, <span style={{ color: "var(--acc)" }}>line is the median</span>
            </div>
            <div className="box-rows">
              {corpus.byRound.map(b => (
                <div key={b.round} className="box-row">
                  <div className="lbl">
                    <span>RD {b.round}</span>
                    {b.s && <span className="n">n={b.n}</span>}
                  </div>
                  <div className="plot">
                    <svg viewBox="0 0 800 46" preserveAspectRatio="none">
                      {TICKS.map(t => (
                        <line key={t} x1={sx(t)} y1={16} x2={sx(t)} y2={46}
                          stroke={t === 0 ? "var(--dim3)" : "var(--rule)"} strokeWidth={1} />
                      ))}
                      {b.s && <>
                        <line x1={sx(b.s.mn)} y1={31} x2={sx(b.s.mx)} y2={31} stroke="var(--dim3)" strokeWidth={1.5} />
                        {/* whisker end caps */}
                        <line x1={sx(b.s.mn)} y1={23} x2={sx(b.s.mn)} y2={39} stroke="var(--dim3)" strokeWidth={1.5} />
                        <line x1={sx(b.s.mx)} y1={23} x2={sx(b.s.mx)} y2={39} stroke="var(--dim3)" strokeWidth={1.5} />
                        <rect x={sx(b.s.q1)} y={19} width={Math.max(1, sx(b.s.q3) - sx(b.s.q1))} height={24}
                          fill="var(--sel)" stroke="var(--dim3)" strokeWidth={1.5} />
                        <line x1={sx(b.s.md)} y1={17} x2={sx(b.s.md)} y2={45} stroke="var(--acc)" strokeWidth={3} />
                      </>}
                    </svg>
                    {b.s && <>
                      <Lab cls="end" pct={axisPct(b.s.mn)} text={sgnWar(b.s.mn)} />
                      <Lab cls="med" pct={axisPct(b.s.md)} text={sgnWar(b.s.md)} />
                      <Lab cls="end" pct={axisPct(b.s.mx)} text={sgnWar(b.s.mx)} />
                    </>}
                  </div>
                </div>
              ))}
            </div>
            <div className="axis">
              <div className="pad" />
              <div className="scale">
                {/* every tick label centers on its tick, including the two on
                    the plot edges — they overhang into the panel's padding,
                    which is why .panel keeps 20px of it */}
                {/* axis ticks are a scale, not figures — they stay at one place so the
                    labels don't collide; WAR_DP governs the figures themselves */}
                {TICKS.map(t => <span key={t} style={{ left: pctX(t) }}>{sgn(t, 1)}</span>)}
              </div>
            </div>
          </div>
        </div>

        {/* (b) heat map — a full-bleed band names it, like every other section
            on the site; this was a bare .chart-label floating in a flex row.
            The color legend stays with the chart rather than going in the
            band: a band is label-left/note-right and does not wrap, so a 280px
            legend in it drags the page sideways on a phone. */}
        <div className="band">
          <span className="band-label">Median WAR by exact slot</span>
          <span className="band-note">{corpus.cellN}</span>
        </div>
        <div className="heat-legend" style={{ justifyContent: "flex-end", padding: "10px var(--pad) 9px" }}>
          <span>{sgnWar(worstSlot)}</span>
          <div className="sw">{legend.map((c, i) => <i key={i} style={{ background: c }} />)}</div>
          <span>{sgnWar(bestSlot)}</span>
        </div>
        {/* twelve 40px cells plus a label is wider than a phone: the grid
            scrolls in its own box, like the draft board and the bracket */}
        <TScroll box="dscroll" hint="The heat map scrolls sideways — twelve picks per round.">
          <div className="heat-head" style={{ padding: "0 var(--pad)" }}>
            <div className="pad" />
            {Array.from({ length: LEAGUE_TEAMS }, (_, j) => <span key={j}>{String(j + 1).padStart(2, "0")}</span>)}
          </div>
          <div className="heat2">
            {ROUNDS.map(rd => (
              <div key={rd} className="heat-row">
                <div className="lbl">RD {rd}</div>
                {Array.from({ length: LEAGUE_TEAMS }, (_, j) => {
                  const slot = `${rd}.${String(j + 1).padStart(2, "0")}`;
                  const m = corpus.slotMed[slot];
                  /* No ring on the extremes. It marked max and min of the slot
                     medians, which are 1.01 (+0.69) and 4.12 (-0.32) — the
                     first and last pick of the draft, every time. The ramp
                     already renders them as the darkest green and the darkest
                     rose, so a second encoding of the same fact told a reader
                     nothing they could not see, and spent two accents doing
                     it. */
                  return (
                    <div key={slot} className="cell"
                      style={{ background: heatBg(m), color: heatFg(m) }}>
                      {m == null ? "—" : sgnWar(m)}
                    </div>
                  );
                })}
              </div>
            ))}
          </div>
        </TScroll>
        <div className="heat-note">
          <span>Rows are draft rounds, columns are the pick within the round — so column 01 is every team's first-up selection.</span>
        </div>

      </>}

      {/* (c) returns by round -> tier -> pick */}
      {scope === "returns" && corpus && (
        <>
          <div className="band" style={{ marginTop: 22 }}>
            <span className="band-label">Returns by round, tier and pick</span>
            <span className="band-note">
              Every row is the median of its own picks, so a round is not the middle of the
              three tiers under it
            </span>
            <button type="button" className="dexpand" aria-expanded={allOpen} onClick={toggleAll}>
              {allOpen ? "Collapse all" : "Expand all"}
            </button>
          </div>
          <div className="dwrap">
          {narrow && (
            <div className="dlens" role="group" aria-label="Columns">
              <button type="button" className={`chip ${dlens === "sum" ? "on" : ""}`}
                aria-pressed={dlens === "sum"} onClick={() => setDlens("sum")}>Summary</button>
              <button type="button" className={`chip ${dlens === "yrs" ? "on" : ""}`}
                aria-pressed={dlens === "yrs"} onClick={() => setDlens("yrs")}>By season</button>
            </div>
          )}
          <TScroll box="dscroll" hint={narrow && showYears ? "Seasons scroll sideways." : undefined}>
            <table className={`dtbl${narrow ? " narrow" : ""}`} style={minW ? { minWidth: minW } : undefined}>
              <thead>
                <tr>
                  <th scope="col" className="t pin" style={{ width: `${W_FIRST}%` }}>
                    {narrow ? "Pick" : "Round · Tier · Pick"}</th>
                  {showYears && yearCols.map(c => (
                    <th scope="col" key={c.label} className="n"
                      style={{ width: W_YEAR, color: c.pending ? "var(--dim3)" : undefined }}>{c.label}</th>
                  ))}
                  {showSum && <>
                    <th scope="col" className="n med" style={{ width: `${W_MED}%` }}>Median</th>
                    <th scope="col" className="n" style={{ width: `${W_HIT}%` }}>Hit %</th>
                    <th scope="col" className="n" style={{ width: `${W_OUT}%` }}>{narrow ? "Fran %" : "Franchise %"}</th>
                  </>}
                </tr>
              </thead>
              <tbody>
                {treeRows.map(n => {
                  const kids = n.children.length > 0;
                  const isOpen = !!open[n.key];
                  return (
                    // a branch row expands the tree, so it is a control and
                    // takes the keyboard contract every other row on the site
                    // now has; a leaf toggles nothing and stays out of the tab
                    // order
                    <tr key={n.key} className={`lvl${n.depth}${kids ? " tap" : ""}`}
                      tabIndex={kids ? 0 : undefined}
                      aria-expanded={kids ? isOpen : undefined}
                      onClick={kids ? () => setOpen(s => ({ ...s, [n.key]: !s[n.key] })) : undefined}
                      onKeyDown={kids ? e => {
                        if (e.target !== e.currentTarget) return;
                        if (e.key === "Enter" || e.key === " ") {
                          e.preventDefault();
                          setOpen(s => ({ ...s, [n.key]: !s[n.key] }));
                        }
                      } : undefined}>
                      <td className="lbl pin">
                        <span className="caret" style={{ color: !kids ? "transparent" : isOpen ? "var(--acc)" : "var(--dim)" }}>
                          {kids ? (isOpen ? "▾" : "▸") : "·"}
                        </span>
                        {n.label}
                        {n.sub && <div className="who">{n.sub}</div>}
                      </td>
                      {showYears && n.cells.map((c, i) => (
                        <td key={i} className="n">
                          <span className="v" style={{ color: c.pending || c.v == null ? "var(--dim3)" : warInk(c.v) }}>
                            {c.v == null ? "—" : sgnWar(c.v)}
                          </span>
                        </td>
                      ))}
                      {showSum && <>
                      <td className="n med">
                        <span className="v" style={{ color: n.med == null ? "var(--dim3)" : warInk(n.med) }}>
                          {n.med == null ? "—" : sgnWar(n.med)}
                        </span>
                      </td>
                      <td className="n">
                        <span className="v hit">{n.hit == null ? "—" : `${Math.round(n.hit * 100)}%`}</span>
                      </td>
                      <td className="n">
                        <span className="v" title={n.franN ? `n = ${n.franN.toLocaleString("en-US")}` : undefined}
                          style={{ color: n.fran == null ? "var(--dim3)" : n.fran >= 0.2 ? "var(--acc)" : "var(--txt2)" }}>
                          {n.fran == null ? "—" : `${Math.round(n.fran * 100)}%`}
                        </span>
                      </td>
                      </>}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </TScroll>
          <div className="tnote">
            Median WAR a pick returned in each season since it was drafted — * marks a year the corpus has
            not scored yet. Hit % is the share of picks returning at
            least {fmtWar(corpus.hitThreshold)} WAR across their first three seasons.
            Franchise % is the share that became a franchise player at their own position —
            three seasons clearing that position's bar (QB 1.00, RB 0.70, WR 0.85, TE 0.50 WAR).
            The bars differ by position on purpose: one flat threshold measures the shape of the
            positions rather than the players in them. Both rates count only classes with three
            finished seasons, so a recent class reads as "not yet", never as a miss.
          </div>
          </div>
        </>
      )}

      {/* (d) best / worst value over slot — our picks */}
      {scope === "returns" && <>
      {/* This table pools every rookie class, so its lead columns are the raw
          slot label off drafts.json plus the year that tells two 1.01s apart.
          A single draft's page reads pickLabel instead — it may be the snaking
          startup, where the file's slot is the column, not the pick. */}
      <div className="pick-tables">
        {([["Best value over slot", "best", league.best], ["Worst value over slot", "worst", league.worst]] as const).map(([title, tone, rows]) => (
          <PickTable key={tone} title={title} tone={tone} rows={rows}
            rowKey={r => `${r.season}|${r.slot}|${r.pid}`}
            lead={[{ label: "Slot", w: 10, of: r => r.slot },
              { label: "Yr", w: 10, of: r => r.season }]}
            w={{ player: 36, exp: 13, war: 13, vs: 18 }}
            expLabel="Exp" vsLabel="Vs exp" />
        ))}
      </div>

      {/* prose, so .tnote — `.footnote` is all-caps condensed and reserved for
          a ONE-LINE methodology note (SKILL §6); at paragraph length it is
          unreadable, which is what this was */}
      <div className="tnote screen">
        {corpus && <>
          Slot value — the box plots, the heat map and the returns table — draws on {corpus.picks.toLocaleString()} drafting
          decisions analyzed across crawled 12-team superflex leagues ({corpus.classes}), weighted by how often real leagues
          made each pick{corpus.distinct ? ` — ${corpus.distinct.toLocaleString()} distinct slot-player observations behind the weights` : ""}, every
          season calibrated to this league's WAR scale · a first-round pick has returned a median {roundMed(1) != null ? sgnWar(roundMed(1) as number) : "—"} WAR
          per season, a third-rounder {roundMed(3) != null ? sgnWar(roundMed(3) as number) : "—"} · every row of the
          returns table is the median of its own picks, so a round is not the middle of the three tiers under it ·{" "}
        </>}
        The value tables are our own {league.gradedClasses.join("–")} picks only · every pick is divided
        by the seasons it has actually had, and the value tables rank by WAR over the slot's expectation, not raw WAR (Bridge A)
      </div>
      </>}
    </div>
  );
}

/* -------------------------- the draft boards: one collapsible grid per draft */

/**
 * THE BOARD FOR THE DRAFT THAT HAS NOT HAPPENED (Max, 2026-12-01).
 *
 * The same grid as the boards below it, a row per round and a column per
 * slot, but there are no players to put in it yet: the columns are the draft
 * order as the season stands (lib/playoffPicture.draftOrder, the same order
 * the League screen lists) and a cell says who holds that pick.
 *
 * It speaks the boards' own grammar. The header names the column's manager,
 * the one whose finish sets the slot, and a cell only speaks up when SOMEBODY
 * ELSE holds the pick, in the same amber line a history board uses for a pick
 * another franchise made. An own pick is its label and nothing more, so the
 * traded ones are what the eye finds.
 *
 * Renders nothing when there is no order to show: a league without future
 * picks, or the stretch after a draft when the next one hangs on a season
 * with no games in it.
 */
function UpcomingBoard() {
  const { league } = useLeague();
  const caps = useLeagueCaps();
  const { season, order, holders, names } = useDraftOrder(rosterSeasonOf(league), caps.picks);
  const [open, setOpen] = useState(true);
  if (!order || season == null) return null;
  const held = [...holders.keys()].sort((a, b) => a - b);
  const rounds = held.length ? held : ROUNDS;
  const mgr = (rid: number) =>
    names.get(rid)?.manager?.trim() || names.get(rid)?.team || `Roster ${rid}`;
  const team = (rid: number) => names.get(rid)?.team ?? `Roster ${rid}`;
  const moved = rounds.reduce((n, rd) =>
    n + order.slots.filter(s => (holders.get(rd)?.get(s.rid) ?? s.rid) !== s.rid).length, 0);
  return (
    <div>
      <button type="button" className="band dband" aria-expanded={open}
        onClick={() => setOpen(o => !o)}>
        <span className="band-label">
          <span className="caret" style={{ color: open ? "var(--acc)" : "var(--dim)" }}>
            {open ? "▾" : "▸"}
          </span>
          {season} rookie draft
        </span>
        <span className="band-note">
          {order.phase === "final" ? "Final order"
            : order.phase === "playoffs" ? "Picks 1 to 6 set, the rest by playoff finish"
            : "Order as the standings sit"}
          {" · "}{moved} of {rounds.length * order.slots.length} picks traded
        </span>
      </button>
      {open && <>
        <TScroll box="dscroll" hint="The board scrolls sideways — twelve draft slots, one column each.">
          <div className="dboard">
            {order.slots.map(s => (
              <div key={`o${s.slot}`} className="ownlbl" title={team(s.rid)}>{mgr(s.rid)}</div>
            ))}
            {rounds.map(rd => order.slots.map(s => {
              const holder = holders.get(rd)?.get(s.rid) ?? s.rid;
              const traded = holder !== s.rid;
              const label = `${rd}.${String(s.slot).padStart(2, "0")}`;
              return (
                <div key={label} className={`dcell dnext${traded ? " moved" : ""}`}
                  title={traded ? `${label}: ${team(holder)}, from ${team(s.rid)}` : `${label}: ${team(s.rid)}`}>
                  <div className="pk"><span>{label}</span></div>
                  {/* always a line, so a traded cell and an own one are the same height */}
                  <div className="via">{traded ? mgr(holder) : "\u00a0"}</div>
                </div>
              );
            }))}
          </div>
        </TScroll>
        <div className="tnote screen">
          Columns run in draft order: the six teams out of the playoffs by max PF, lowest
          first, then the playoff teams by the round they lose in, max PF splitting two that
          go out together. A name in a cell is the manager who holds that pick now. An empty
          cell is still the column's own.
        </div>
      </>}
    </div>
  );
}

/**
 * The history scope: every draft as a collapsible Sleeper-style board (the
 * grid itself lives in components/DraftBoardGrid). Each band links to the
 * draft's own page for returns by year, its pick trades and value tables.
 * The next draft's board leads it (UpcomingBoard).
 */
function DraftBoards({ history }: { history: History }) {
  const lp = useShellPath();
  // newest draft open, the rest collapsed - the startup is 28 rounds tall
  const [openS, setOpenS] = useState<Record<string, boolean>>(
    () => ({ [history.seasons[0]]: true }));

  return (
    <div style={{ paddingTop: 26 }}>
      <UpcomingBoard />
      {history.seasons.map(season => {
        const rows = history.rowsBy[season];
        const rookie = history.kindOf[season] === "rookie";
        const isOpen = !!openS[season];
        const nRounds = new Set(rows.map(r => r.round)).size;
        return (
          <div key={season}>
            <button type="button" className="band dband" aria-expanded={isOpen}
              onClick={() => setOpenS(s => ({ ...s, [season]: !s[season] }))}>
              <span className="band-label">
                <span className="caret" style={{ color: isOpen ? "var(--acc)" : "var(--dim)" }}>
                  {isOpen ? "▾" : "▸"}
                </span>
                {season} {rookie ? "rookie draft" : "startup draft"}
              </span>
              <span className="band-note">{rows.length} picks · {nRounds} rounds</span>
            </button>
            {/* A LINK BESIDE THE FOLD, NOT INSIDE IT. "Open draft page" was a
                span with a click handler inside the band's own button: no tab
                stop, no link role, and a thumb a few pixels off folded the
                board instead of opening the page. A button cannot hold a
                link, so it is the band's sibling, on its own line. */}
            <Link className="tlink dband-go" to={lp(`/draft/history/${season}`)}>Open draft page →</Link>
            {isOpen && <DraftBoardGrid rows={rows} season={season} />}
          </div>
        );
      })}
      <div className="tnote screen">
        Every draft this league has held, newest first — a row per round, cells
        colored by position and labeled with their slot. The small line names the
        franchise that made the selection; an amber "via" line marks a pick acquired
        by trade and names the franchise that originally held it. Open a draft’s
        page for returns by year, the trades in its picks and its value tables.
      </div>
    </div>
  );
}

/**
 * A figure sitting above the box plot, positioned as a percentage of the plot
 * width so it stays registered to the chart at any size. Centered on its mark,
 * except within a whisker's width of either end, where it tucks in rather than
 * overflowing the panel.
 */
function Lab({ cls, pct, text }: { cls: string; pct: number; text: string }) {
  const shift = pct < 2 ? "translateX(0)" : pct > 98 ? "translateX(-100%)" : "translateX(-50%)";
  return <span className={`lab ${cls}`} style={{ left: `${pct}%`, transform: shift }}>{text}</span>;
}

