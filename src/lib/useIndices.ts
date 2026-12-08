import { useMemo } from "react";
import type { CviFile, DviFile, IndexModelsFile, MatrixFile } from "./types";
import type { InSeason } from "./outlook";
import { isInSeason, outlookY1 } from "./outlook";
import type { Json } from "./useJson";
import { useJson } from "./useJson";
import { useLeagueCaps } from "./caps";
import { useModel } from "./model";

/**
 * DVI and CVI for the curve the site is currently being read under.
 *
 * These are DROP-IN replacements for `useJson<DviFile>("dvi.json")`: they hand
 * back the same shape, so the twelve screens that read these figures each
 * changed by one line rather than being rewritten around a new data model.
 *
 * WHY ONE FILE INSTEAD OF SIX. index_models.json is ~181 KB and holds all six
 * curves; dvi.json and cvi.json are ~37 KB each. So the first screen that needs
 * an index pays about 107 KB more than before and every model flip after that
 * is free — no fetch, no spinner, no chance of a screen showing one curve while
 * its neighbour shows another. Fetching per curve would have inverted all three.
 *
 * NO FALLBACK TO dvi.json / cvi.json. There was one, for data built before
 * index_models.json existed; every build writes the file now, so the branch
 * could only fire on a failed request — and then it printed the DEFAULT curve's
 * figures under whichever curve the reader had picked, with nothing to say so.
 * A failed fetch is now `error`, and the figures are absent rather than wrong.
 * (The pipeline still writes dvi.json: validate_data checks this file against
 * it.)
 */
function useIndexModels(): Json<IndexModelsFile> {
  const caps = useLeagueCaps();
  const q = useJson<IndexModelsFile>(caps.indices ? "index_models.json" : null, "leagueDaily");
  // a league with no indices settles on what the 404 settled on, minus the 404s
  return caps.indices ? q : NO_INDICES;
}
const NO_INDICES: Json<never> = { data: null, error: true, loading: false };

/** one implementation behind both `useDvi` and `useDviQuery` */
function useDviJson(): Json<DviFile> {
  const { curve } = useModel();
  const mx = useIndexModels();
  const data = useMemo(() => {
    if (!mx.data) return null;
    const players: DviFile["players"] = {};
    for (const [pid, r] of Object.entries(mx.data.players)) {
      const t = r.dvi[curve];
      if (t) players[pid] = { name: r.name, pos: r.pos, dvi: t[0], rank: t[1], pos_rank: t[2] };
    }
    return { generated: mx.data.generated, players };
  }, [mx.data, curve]);
  return { data, error: mx.error, loading: mx.loading };
}

function useCviJson(): Json<CviFile> {
  const { curve } = useModel();
  const mx = useIndexModels();
  const data = useMemo(() => {
    if (!mx.data) return null;
    const players: CviFile["players"] = {};
    for (const [pid, r] of Object.entries(mx.data.players)) {
      const t = r.cvi[curve];
      if (t) players[pid] = { name: r.name, pos: r.pos, cvi: t[0], rank: t[1], pos_rank: t[2], ecr: r.ecr };
    }
    return { generated: mx.data.generated, format: mx.data.format, players };
  }, [mx.data, curve]);
  return { data, error: mx.error, loading: mx.loading };
}

export function useDvi(): DviFile | null { return useDviJson().data; }
export function useCvi(): CviFile | null { return useCviJson().data; }

/**
 * The `Json<T>`-shaped form, for call sites that hold query objects rather than
 * data — Value.tsx gates its whole board on `.loading` across six fetches, so
 * handing it bare data would have made the index the one source that couldn't
 * say whether it had arrived.
 */
export function useDviQuery(): Json<DviFile> { return useDviJson(); }
export function useCviQuery(): Json<CviFile> { return useCviJson(); }

/**
 * Projected 3-year WAR for the curve the site is being read under.
 *
 * The third currency. Without this the masthead control would reprice DVI and
 * CVI while the WAR column sat still on the scalar composite, which reads as a
 * broken selector rather than as a deliberate exemption.
 *
 * Reads `totals` from projections_matrix.json — the three-year sum, not the
 * year-1 figure the two indices clamp on. That difference is real and predates
 * this: DVI and CVI have always been year-1 signals while the trade machine's
 * WAR column has always been the 3-year total. The model control does not
 * introduce it, but it does make it visible, since one selector now drives
 * figures over two horizons.
 */
export function useProjWar(): Record<string, number> | null {
  const { curve } = useModel();
  const mx = useJson<MatrixFile>(useLeagueCaps().projections ? "projections_matrix.json" : null);
  // null while the matrix is in flight AND when it failed: there is no second
  // source to print under the picked curve's name (see the note at the top)
  return useMemo(() => {
    if (!mx.data) return null;
    const out: Record<string, number> = {};
    for (const r of mx.data.players) out[r.pid] = r.totals[curve];
    return out;
  }, [mx.data, curve]);
}

/**
 * Projected YEAR-1 WAR for the curve the site is being read under — the
 * next-season figure, not useProjWar's 3-year total.
 *
 * The beta price board shows this one: a board column labeled "Proj WAR" next
 * to single-season figures (PPG, CVI) reads as next year, and the 3-year
 * total quietly tripling it made projections look inflated. The trade
 * machine's WAR column deliberately stays on the 3-year total — a traded
 * asset is bought for its stream, not its next season.
 */
export function useProjWar1(): Record<string, number> | null {
  const { curve } = useModel();
  const mx = useJson<MatrixFile>(useLeagueCaps().projections ? "projections_matrix.json" : null);
  return useMemo(() => {
    if (!mx.data) return null;
    const out: Record<string, number> = {};
    for (const r of mx.data.players) out[r.pid] = r[curve][0];
    return out;
  }, [mx.data, curve]);
}

/** one player's year-1 figures, both ends of the split (see lib/outlook) */
export interface OutlookRow {
  /** the FULL-SEASON year-1 projection on the picked curve — the model input,
   *  and what every screen that is not showing a season figure keeps using */
  y1: number;
  /** realized regular-season WAR so far. Null OUT of season, where there is no
   *  such thing; 0 in season for a player the summary has no row for. */
  banked: number | null;
  /** banked + y1 × remaining_frac — what to SHOW for the season being played.
   *  Identical to `y1` whenever there is no in-season block. */
  outlook: number;
}
export interface Outlook1 {
  /** pid -> his three year-1 figures */
  rows: Record<string, OutlookRow>;
  /** the matrix's `meta.inseason`, or null out of season / in data that
   *  predates the field. Null is the signal to label and render nothing
   *  differently at all. */
  inseason: InSeason | null;
}
const NO_OUTLOOK: Outlook1 = { rows: {}, inseason: null };

/**
 * `useProjWar1`'s sibling: the same year-1 WAR, plus what a reader should be
 * shown for a season already four weeks old.
 *
 * Max, 2026-09-21: "In week 4, we should have 4 weeks of actual data + the
 * proj war for a final projected war outlook." The projection's year 1 is a
 * FULL-SEASON figure and stays one — DVI, CVI, the trade machine, the power
 * rankings and every optimiser keep reading `useProjWar1`, because banked WAR
 * has no trade value and an index that shrank to it by week 14 would price
 * every asset at nothing in December. This hook exists for the other job: a
 * cell that says "his 2026 WAR", which in week 4 is four settled weeks plus
 * ten tenths of the projection, not fourteen.
 *
 * NO SECOND FETCH. It reads the same projections_matrix.json `useProjWar1`
 * does — one cached promise, one download. With no `inseason` block in the
 * data there is no banked figure and the outlook is the projection, so a
 * caller can swap one hook for the other and render byte-identically.
 */
export function useOutlook1(): Outlook1 {
  const { curve } = useModel();
  const mx = useJson<MatrixFile>(useLeagueCaps().projections ? "projections_matrix.json" : null);
  return useMemo(() => {
    if (!mx.data) return NO_OUTLOOK;
    // a malformed or out-of-range block reads as no block at all, rather
    // than as a reason to publish a prorated number nobody can defend
    const blk = isInSeason(mx.data.meta.inseason) ? mx.data.meta.inseason : null;
    const rows: Record<string, OutlookRow> = {};
    for (const r of mx.data.players) {
      const y1 = r[curve][0];
      // no row in the season summary is a REAL zero here — he has not
      // dressed for anybody — which is what outlookY1 assumes too
      const banked = blk ? (typeof r.banked === "number" ? r.banked : 0) : null;
      rows[r.pid] = { y1, banked, outlook: outlookY1(y1, banked, blk) ?? y1 };
    }
    return { rows, inseason: blk };
  }, [mx.data, curve]);
}

/**
 * WAR PACE, pid -> figure (Max, 2026-10-07): what every screen that shows a
 * player's CURRENT-season WAR prints — the outlook in season (banked + the rest
 * of the season on the picked curve) and the full-season year 1 out of season,
 * where the two are the same number. One map so the Team roster, the Team
 * strip, the Teams board, the Players board and the player page's WAR pace
 * cannot quote three different figures for one man, which they did.
 *
 * Null until the matrix lands, like useProjWar1, so a caller can tell loading
 * from "not published". No extra fetch: both hooks read the same cached file.
 * Model inputs (indices, pick tiers, power rankings) keep useProjWar1.
 */
export function usePaceWar1(): Record<string, number> | null {
  const y1 = useProjWar1();
  const o = useOutlook1();
  return useMemo(() => {
    if (!y1) return null;
    if (!o.inseason) return y1;
    const out: Record<string, number> = { ...y1 };
    for (const [pid, r] of Object.entries(o.rows)) out[pid] = r.outlook;
    return out;
  }, [y1, o]);
}

/**
 * `useIndexFallbacks(pid)` lived here and had no callers — it read
 * `has_analog` / `has_sleeper` off index_models.json for a player, which the
 * player page gets from its own shard's matrix row instead. Removed 2026-09-01.
 * The claim it existed to protect still stands and belongs to whoever writes
 * that copy next: those flags say a second opinion was never MEASURED for him,
 * not that his index figure is model-independent. Both indices clamp on
 * percentiles of the whole field, so changing the model reprices everyone and
 * moves him too — of the 65 players with no analog cohort, all 65 had identical
 * WAR across curves and only 4 an identical DVI.
 */

export { useIndexModels };
