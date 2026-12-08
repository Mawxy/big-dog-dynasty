import { useMemo, type ReactNode } from "react";
import type { TradesFile } from "../../lib/types";
import { useJson } from "../../lib/useJson";
import { useLeague } from "../../lib/context";
import { useLeagueCaps } from "../../lib/caps";
import TScroll from "../../components/TScroll";
import { Band, NUL, Strip } from "../ui";
import "./tradevol.css";

/**
 * Insights > Trade — how much dynasty leagues trade, with this league beside
 * them (Max, 2026-12-08).
 *
 * Reads data/trade_volume.json, which scripts/trade_volume_scrape.py writes
 * from a one-time scrape: a sample of the signals crawl's leagues, each
 * followed back to its founding season, completed trades counted per
 * league-season. Every figure on the screen is a number in that file. The
 * league's own counts are NOT in it — they come from this league's trades.json
 * and are ranked here against the file's histograms, so the two can never be
 * copied out of step. For the open season the league's trades stop at the
 * file's `asof_ms`, because the field's stopped there too.
 *
 * A league with no trades.json (anything but the default league) gets the
 * study without the comparison rather than a column of dashes.
 */

interface Box { n: number; mean: number; median: number; p25: number; p75: number }
interface TvSeason extends Box {
  season: number; open: boolean;
  /** share of league-seasons under 10 trades / at 50 or more */
  u10: number; ge50: number;
  /** league-seasons at each trade count; the last bin is `meta.cap` or more */
  hist: number[];
  /** median trades through leg 12 — one cut-off for every year */
  t12_median: number;
  /** mean trades in leg 1 (the offseason and week 1), and in legs 2 to 12 */
  leg1_mean: number; ins_mean: number;
}
interface TvCell extends Box { founded: number; season: number; year: number; hist: number[] }
export interface TradeVolumeFile {
  meta: {
    generated: string; asof_ms: number; listed: number; sample: number;
    leagues: number; league_seasons: number; trades: number;
    open_season: number | null; cap: number;
  };
  overall: Box & {
    per_team: number; off_share: number; zero: number; ge50: number; ge100: number;
    max: number; max_season: number;
  };
  seasons: TvSeason[];
  /** `index` is the median of trades over that season's median, so a busy
   *  calendar year does not read as an age effect. Year 7 is 7 and older. */
  ages: { year: number; n: number; median: number; index: number }[];
  cells: TvCell[];
  timing: { n: number; off: number; legs: number[] };
  persist: { n: number; spearman: number | null; top_stay: number; bottom_stay: number; top_to_bottom: number };
  conc: { top10: number; top25: number; bottom50: number };
  founded: [number, number][];
}

/** a season thinner than this is in the file but not drawn */
const MIN_SEASON = 100;
const int = (n: number) => n.toLocaleString("en-US");
const pc = (x: number, d = 0) => `${(x * 100).toFixed(d)}%`;
const num = (x: number, d = 1) => (Number.isInteger(x) ? String(x) : x.toFixed(d));

function ordinal(n: number) {
  const r = Math.round(n), t = r % 100;
  const suf = t >= 11 && t <= 13 ? "th" : (["th", "st", "nd", "rd"][r % 10] ?? "th");
  return `${r}${suf}`;
}

/** percentile rank of `v` in a capped histogram: below, plus half the ties */
function pctRank(hist: number[], v: number) {
  const k = Math.min(v, hist.length - 1);
  let below = 0, n = 0;
  hist.forEach((c, i) => { n += c; if (i < k) below += c; });
  return n ? (100 * (below + 0.5 * hist[k])) / n : 0;
}

/** Where a value label goes so the line through its marker does not run under
 *  it: the two quadrants a line leaves free depend on whether it arrives and
 *  leaves rising or falling. */
function labelAt(prev: number | null, cur: number, next: number | null) {
  const inUp = prev != null && prev < cur, inDown = prev != null && prev > cur;
  const outUp = next != null && next > cur, outDown = next != null && next < cur;
  if (inUp && outUp) return { dx: -6, dy: -5, anchor: "end" as const };
  if (inDown && (outDown || next == null)) return { dx: 6, dy: -5, anchor: "start" as const };
  if ((inDown || prev == null) && outUp) return { dx: 0, dy: 15, anchor: "middle" as const };
  return { dx: 0, dy: -8, anchor: "middle" as const };
}

interface HomePoint { season: number; n: number; open: boolean }

function HomeTrace({ pts, x, y }: {
  pts: HomePoint[]; x: (season: number) => number; y: (v: number) => number;
}) {
  if (!pts.length) return null;
  const closed = pts.filter(p => !p.open);
  const open = pts.find(p => p.open);
  const last = closed[closed.length - 1];
  return (
    <g>
      {closed.length > 1 && (
        <polyline className="tv-homeline"
          points={closed.map(p => `${x(p.season)},${y(p.n)}`).join(" ")} />
      )}
      {open && last && (
        <line className="tv-homeline open" x1={x(last.season)} y1={y(last.n)}
          x2={x(open.season)} y2={y(open.n)} />
      )}
      {pts.map((p, i) => {
        const at = labelAt(pts[i - 1]?.n ?? null, p.n, pts[i + 1]?.n ?? null);
        return (
          <g key={p.season}>
            <rect className={`tv-home${p.open ? " open" : ""}`} x={-3.6} y={-3.6} width={7.2} height={7.2}
              transform={`translate(${x(p.season)} ${y(p.n)}) rotate(45)`} />
            <text className="tv-homev" x={x(p.season) + at.dx} y={y(p.n) + at.dy}
              textAnchor={at.anchor}>{p.n}</text>
          </g>
        );
      })}
    </g>
  );
}

/** Every league-season of each year as one mirrored histogram: wider means
 *  more leagues at that count. */
function Spread({ seasons, home, name }: { seasons: TvSeason[]; home: HomePoint[]; name: string }) {
  const W = 360, G = 26, T = 8, B = 214, TOP = 104, STEP = 4;
  if (!seasons.length) return null;
  const cw = (W - G) / seasons.length;
  const sc = (B - T) / TOP;
  const y = (v: number) => B - Math.min(v, TOP) * sc;
  const cx = (i: number) => G + (i + 0.5) * cw;
  const at = new Map(seasons.map((s, i) => [s.season, cx(i)]));
  const shapes = seasons.map(s => {
    const bins: number[] = [];
    for (let b = 0; b < TOP - STEP; b += STEP) {
      bins.push(s.hist.slice(b, b + STEP).reduce((a, c) => a + c, 0) / s.n);
    }
    bins.push(s.hist.slice(TOP - STEP).reduce((a, c) => a + c, 0) / s.n);   // 100 or more
    return bins;
  });
  const peak = Math.max(...shapes.flat(), 1e-9);
  const half = Math.min(19, cw / 2 - 4);
  return (
    <svg viewBox={`0 0 ${W} 236`} role="img"
      aria-label={`Trades per league-season, ${seasons[0].season} to ${seasons[seasons.length - 1].season}: medians ${seasons.map(s => num(s.median)).join(", ")}${home.length ? `; ${name} ${home.map(p => p.n).join(", ")}` : ""}`}>
      {[0, 25, 50, 75, 100].map(g => (
        <g key={g}>
          <line className="tv-grid" x1={G} x2={W} y1={y(g)} y2={y(g)} />
          <text className="tv-ax" x={G - 5} y={y(g) + 3} textAnchor="end">{g === 100 ? "100+" : g}</text>
        </g>
      ))}
      {seasons.map((s, i) => {
        const right: string[] = [], left: string[] = [];
        shapes[i].forEach((sh, b) => {
          const w = sh > 0 ? Math.max(0.6, (half * sh) / peak) : 0;
          const y0 = y(b * STEP), y1 = y(b * STEP + STEP);
          right.push(`${cx(i) + w},${y0}`, `${cx(i) + w},${y1}`);
          left.push(`${cx(i) - w},${y0}`, `${cx(i) - w},${y1}`);
        });
        return (
          <g key={s.season}>
            <polygon className={`tv-shape${s.open ? " open" : ""}`}
              points={[...right, ...left.reverse()].join(" ")} />
            <line className="tv-med" x1={cx(i) - half * 0.6} x2={cx(i) + half * 0.6}
              y1={y(s.median)} y2={y(s.median)} />
            <text className="tv-ax" x={cx(i)} y={B + 16} textAnchor="middle">
              {s.season}{s.open ? "*" : ""}
            </text>
          </g>
        );
      })}
      <HomeTrace pts={home.filter(p => at.has(p.season))} x={s => at.get(s)!} y={y} />
    </svg>
  );
}

/** the league against the leagues founded the same year */
function ClassChart({ cells, home, name }: { cells: TvCell[]; home: HomePoint[]; name: string }) {
  const W = 360, L = 30, R = 14, T = 12, B = 168;
  const top = Math.max(...cells.map(c => c.p75), ...home.map(p => p.n), 10) * 1.12;
  const x = (season: number) => (cells.length < 2 ? (L + W - R) / 2
    : L + ((W - R - L) * (season - cells[0].season)) / (cells[cells.length - 1].season - cells[0].season));
  const y = (v: number) => B - ((B - T) * v) / top;
  const step = top > 60 ? 20 : top > 30 ? 10 : 5;
  const grid: number[] = [];
  for (let g = 0; g <= top; g += step) grid.push(g);
  const openAt = new Set(home.filter(p => p.open).map(p => p.season));
  return (
    <svg viewBox={`0 0 ${W} 200`} role="img"
      aria-label={`${name} trades per season against its class median: ${home.map(p => p.n).join(", ")} against ${cells.map(c => num(c.median)).join(", ")}`}>
      {grid.map(g => (
        <g key={g}>
          <line className="tv-grid" x1={L} x2={W - R} y1={y(g)} y2={y(g)} />
          <text className="tv-ax" x={L - 5} y={y(g) + 3} textAnchor="end">{g}</text>
        </g>
      ))}
      <polygon className="tv-band" points={[
        ...cells.map(c => `${x(c.season)},${y(c.p75)}`),
        ...[...cells].reverse().map(c => `${x(c.season)},${y(c.p25)}`),
      ].join(" ")} />
      <polyline className="tv-cls" points={cells.map(c => `${x(c.season)},${y(c.median)}`).join(" ")} />
      {cells.map(c => (
        <g key={c.season}>
          <rect className="tv-clsdot" x={x(c.season) - 2.2} y={y(c.median) - 2.2} width={4.4} height={4.4} />
          <text className="tv-ax" x={x(c.season)} y={B + 15} textAnchor="middle">
            {c.season}{openAt.has(c.season) ? "*" : ""}
          </text>
          <text className="tv-axl" x={x(c.season)} y={B + 27} textAnchor="middle">Year {c.year}</text>
        </g>
      ))}
      <HomeTrace pts={home} x={x} y={y} />
    </svg>
  );
}

/** trades per league in each NFL week after the first */
function Weeks({ legs }: { legs: number[] }) {
  const W = 360, L = 4, T = 14, B = 112;
  const wk = legs.slice(1, 17);                      // legs 2..17
  const peak = Math.max(...wk, 1e-9);
  const cw = (W - L * 2) / wk.length;
  const hi = wk.indexOf(peak);
  const y = (v: number) => B - ((B - T) * v) / peak;
  const lab = new Set([0, hi, wk.length - 1]);
  return (
    <svg viewBox={`0 0 ${W} 132`} role="img"
      aria-label={`Trades per league by NFL week: ${wk.map((v, i) => `week ${i + 2} ${v.toFixed(2)}`).join(", ")}`}>
      <line className="tv-grid" x1={L} x2={W - L} y1={B} y2={B} />
      {wk.map((v, i) => {
        const cx = L + (i + 0.5) * cw;
        return (
          <g key={i}>
            <rect className={`tv-bar${i === hi ? " hi" : ""}`} x={cx - 6} width={12} y={y(v)} height={B - y(v)} />
            {lab.has(i) && <text className="tv-val" x={cx} y={y(v) - 4} textAnchor="middle">{v.toFixed(2)}</text>}
            <text className="tv-ax" x={cx} y={B + 13} textAnchor="middle">{i + 2}</text>
          </g>
        );
      })}
    </svg>
  );
}

export default function TradeVolume({ tabs }: { tabs: ReactNode }) {
  const { league } = useLeague();
  const caps = useLeagueCaps();
  // the scrape belongs to no league, like the benchmarks beside it
  const file = useJson<TradeVolumeFile>("data/trade_volume.json", "global");
  const mine = useJson<TradesFile>(caps.trades ? "trades.json" : null).data;
  const d = file.data;

  /** this league's completed trades per season, and through leg 12 */
  const home = useMemo(() => {
    if (!d || !mine) return null;
    const by = new Map<number, { n: number; t12: number }>();
    for (const t of mine.trades) {
      const s = Number(t.season);
      // the field's open season stops at the scrape; so does ours
      if (s === d.meta.open_season && d.meta.asof_ms && t.ts > d.meta.asof_ms) continue;
      const e = by.get(s) ?? { n: 0, t12: 0 };
      e.n += 1;
      if ((t.week || 1) <= 12) e.t12 += 1;
      by.set(s, e);
    }
    return by;
  }, [d, mine]);

  const head = (
    <div className="screen-head">
      <span className="screen-title">Insights</span>
      {d && (
        <span className="tv-headsub">
          {int(d.meta.trades)} trades · {int(d.meta.league_seasons)} league-seasons
        </span>
      )}
      {d && <span className="screen-note">Scraped {new Date(d.meta.asof_ms).toISOString().slice(0, 10)}</span>}
    </div>
  );
  if (file.error) return <>{head}{tabs}<div className="empty">No trade study yet. It arrives with the trade volume scrape.</div></>;
  if (!d) return <>{head}{tabs}<div className="empty">Loading…</div></>;

  const o = d.overall;
  const seasons = d.seasons.filter(s => s.n >= MIN_SEASON);
  const founded = Number(league.seasons[0]);
  const homePts: HomePoint[] = home
    ? seasons.filter(s => home.has(s.season)).map(s => ({ season: s.season, n: home.get(s.season)!.n, open: s.open }))
    : [];
  const klass = home ? d.cells.filter(c => c.founded === founded && home.has(c.season)) : [];
  const classPts: HomePoint[] = klass.map(c => ({
    season: c.season, n: home!.get(c.season)!.n, open: c.season === d.meta.open_season,
  }));
  const settled = klass.filter(c => c.season !== d.meta.open_season);
  const versus = (c: TvCell) => {
    const p = pctRank(c.hist, home!.get(c.season)!.n);
    return p < 50 ? `quieter than ${Math.round(100 - p)}%` : `busier than ${Math.round(p)}%`;
  };
  const alive = d.founded.reduce((a, [, n]) => a + n, 0);
  const younger = d.founded.filter(([y]) => y > founded).reduce((a, [, n]) => a + n, 0);
  const t = d.timing, total = t.legs.reduce((a, v) => a + v, 0);
  const wk212 = t.legs.slice(1, 12).reduce((a, v) => a + v, 0);
  const late = t.legs.slice(12).reduce((a, v) => a + v, 0);

  return (
    <>
      {head}
      {tabs}
      <Strip figures={[
        { key: "med", label: "Typical league-season", value: num(o.median), sub: "median trades" },
        { key: "mean", label: "Mean", value: o.mean.toFixed(1), sub: "pulled up by a busy few" },
        { key: "mgr", label: "Per manager", value: ((o.per_team * 2)).toFixed(1), sub: "trades a year" },
        { key: "off", label: "Before Sept 1", value: pc(o.off_share), sub: "of a season's trades" },
      ]} />

      {/* ---- the spread ---- */}
      <Band label="Trades per league-season"
        note="Completed trades in one league in one season · wider means more leagues · the scale tops out at 100" />
      <div className="tv-key">
        <span><i className="shape" />All leagues that season</span>
        <span><i className="med" />League median</span>
        {homePts.length > 0 && <span><i className="home" />{league.name}</span>}
      </div>
      <div className="tv-chart"><Spread seasons={seasons} home={homePts} name={league.name} /></div>
      <TScroll>
        <table style={{ tableLayout: "fixed" }}>
          <thead>
            <tr>
              <th scope="col" className="t" style={{ width: "16%" }}>Season</th>
              <th scope="col" className="n hm" style={{ width: "14%" }}>Leagues</th>
              <th scope="col" className="n" style={{ width: "14%" }}>Median</th>
              <th scope="col" className="n" style={{ width: "14%" }}>Under 10</th>
              <th scope="col" className="n" style={{ width: "12%" }}>50+</th>
              <th scope="col" className="n key edge" style={{ width: "16%" }}>{home ? league.name : "This league"}</th>
              <th scope="col" className="n" style={{ width: "14%" }}>Pctile</th>
            </tr>
          </thead>
          <tbody>
            {seasons.map((s, i) => {
              const h = home?.get(s.season);
              return (
                <tr key={s.season} className={i % 2 ? "zebra" : ""}>
                  <td className="t name">{s.season}{s.open ? "*" : ""}</td>
                  <td className="n fig hm">{int(s.n)}</td>
                  <td className="n fig">{num(s.median)}</td>
                  <td className="n fig">{pc(s.u10)}</td>
                  <td className="n fig">{pc(s.ge50)}</td>
                  <td className="n edge fig strong">{h ? <span className="tv-mine">{h.n}</span> : NUL}</td>
                  <td className="n fig last">{h ? ordinal(pctRank(s.hist, h.n)) : NUL}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </TScroll>
      <div className="tnote screen">
        A league-season is one Sleeper league id, from one renewal to the next, so it holds
        that offseason as well as the games. Under 10 and 50+ are the shares of leagues with
        that many trades: quiet leagues are a growing share and the busiest are thinning out.{d.meta.open_season != null && <> * {d.meta.open_season} is still open:
        its figures stop at the scrape.</>}
      </div>

      {/* ---- against its own class ---- */}
      {klass.length > 1 && (
        <>
          <Band label={`${league.name} against its class`}
            note={`Leagues founded in ${founded}, year by year · the shaded band is the middle half of the class`} />
          <div className="tv-key">
            <span><i className="home" />{league.name}</span>
            <span><i className="med" />Class median</span>
            <span><i className="shape" />Middle half</span>
          </div>
          <div className="tv-chart"><ClassChart cells={klass} home={classPts} name={league.name} /></div>
          {settled.length > 1 && (
            <div className="tv-verdict">
              <div className="l">The read</div>
              <p>
                Most leagues peak in year two and cool off from there. {league.name} was
                {" "}{versus(settled[0])} of its class in year {settled[0].year} and
                {" "}{versus(settled[settled.length - 1])} in year {settled[settled.length - 1].year}.
              </p>
            </div>
          )}
          <TScroll>
            <table style={{ tableLayout: "fixed" }}>
              <thead>
                <tr>
                  <th scope="col" className="t" style={{ width: "16%" }}>Season</th>
                  <th scope="col" className="n" style={{ width: "14%" }}>Class</th>
                  <th scope="col" className="n" style={{ width: "17%" }}>Class median</th>
                  <th scope="col" className="n" style={{ width: "19%" }}>Middle half</th>
                  <th scope="col" className="n key edge" style={{ width: "17%" }}>{league.name}</th>
                  <th scope="col" className="n" style={{ width: "17%" }}>In class</th>
                </tr>
              </thead>
              <tbody>
                {klass.map((c, i) => {
                  const h = home!.get(c.season)!;
                  return (
                    <tr key={c.season} className={i % 2 ? "zebra" : ""}>
                      <td className="t name">{c.season}{c.season === d.meta.open_season ? "*" : ""}</td>
                      <td className="n fig">{int(c.n)}</td>
                      <td className="n fig">{num(c.median)}</td>
                      <td className="n fig">{c.p25}–{c.p75}</td>
                      <td className="n edge fig strong"><span className="tv-mine">{h.n}</span></td>
                      <td className="n fig last">{ordinal(pctRank(c.hist, h.n))}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </TScroll>
        </>
      )}

      {/* ---- age and the calendar ---- */}
      <div className="feeds tv-feeds">
        <div className="feed-panel">
          <div className="band" style={{ borderTop: "none" }}>
            <span className="band-label">League age</span>
            <span className="band-note">Against the typical league that season</span>
          </div>
          <table style={{ tableLayout: "fixed" }}>
            <thead>
              <tr>
                <th scope="col" className="t" style={{ width: "28%" }}>League year</th>
                <th scope="col" className="n" style={{ width: "26%" }}>Seasons</th>
                <th scope="col" className="n" style={{ width: "20%" }}>Median</th>
                <th scope="col" className="n key" style={{ width: "26%" }}>Vs season</th>
              </tr>
            </thead>
            <tbody>
              {d.ages.map((a, i) => {
                const v = Math.round((a.index - 1) * 100);
                return (
                  <tr key={a.year} className={i % 2 ? "zebra" : ""}>
                    <td className="t name">Year {a.year}{i === d.ages.length - 1 && a.year >= 7 ? "+" : ""}</td>
                    <td className="n fig">{int(a.n)}</td>
                    <td className="n fig">{num(a.median)}</td>
                    <td className="n fig strong last">{v > 0 ? "+" : v < 0 ? "−" : ""}{Math.abs(v)}%</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          <div className="tnote tv-pnote">
            Each league-season is divided by that season's median first, so a busy calendar
            year does not pass for an age effect. Year 1 is a league's first dynasty season.
          </div>
        </div>

        <div className="feed-panel">
          <div className="band" style={{ borderTop: "none" }}>
            <span className="band-label">The market is cooling</span>
            <span className="band-note">Every year cut at week 12</span>
          </div>
          <table style={{ tableLayout: "fixed" }}>
            <thead>
              <tr>
                <th scope="col" className="t" style={{ width: "19%" }}>Season</th>
                <th scope="col" className="n key" style={{ width: "20%" }}>Median</th>
                <th scope="col" className="n" style={{ width: "22%" }}>Offseason</th>
                <th scope="col" className="n" style={{ width: "17%" }}>Wk 2–12</th>
                <th scope="col" className="n edge" style={{ width: "22%" }}>{home ? league.name : "This league"}</th>
              </tr>
            </thead>
            <tbody>
              {seasons.map((s, i) => {
                const h = home?.get(s.season);
                return (
                  <tr key={s.season} className={i % 2 ? "zebra" : ""}>
                    <td className="t name" style={{ whiteSpace: "nowrap" }}>{s.season}{s.open ? "*" : ""}</td>
                    <td className="n fig strong">{num(s.t12_median)}</td>
                    <td className="n fig">{s.leg1_mean.toFixed(1)}</td>
                    <td className="n fig">{s.ins_mean.toFixed(1)}</td>
                    <td className="n edge fig last">{h ? <span className="tv-mine">{h.t12}</span> : NUL}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          <div className="tnote tv-pnote">
            Median trades through week 12, so the open season compares. Offseason is the mean
            filed before week 2, which is the offseason plus week 1.
          </div>
        </div>
      </div>

      {/* ---- the calendar inside a season ---- */}
      <Band label="When trades happen" note={`The average of ${int(t.n)} completed seasons`} />
      <Strip figures={[
        { key: "a", label: "Before Sept 1", value: pc(t.off / total), sub: `${t.off.toFixed(1)} trades` },
        { key: "b", label: "Sept 1 to week 1", value: pc((t.legs[0] - t.off) / total), sub: `${(t.legs[0] - t.off).toFixed(1)} trades` },
        { key: "c", label: "Weeks 2 to 12", value: pc(wk212 / total), sub: `${wk212.toFixed(1)} trades` },
        { key: "d", label: "Week 13 on", value: pc(late / total), sub: `${late.toFixed(1)} trades` },
      ]} />
      <div className="tv-key"><span>Trades per league in each NFL week</span></div>
      <div className="tv-chart"><Weeks legs={t.legs} /></div>
      <div className="tnote screen">
        Sleeper files every trade made before kickoff under week 1, so the offseason is split
        out by date. In-season trading builds to the deadline weeks and falls away once they pass.
      </div>

      {/* ---- habit and concentration ---- */}
      <div className="feeds tv-feeds">
        <div className="feed-panel">
          <div className="band" style={{ borderTop: "none" }}>
            <span className="band-label">Trading is a habit</span>
            <span className="band-note">{int(d.persist.n)} back-to-back seasons</span>
          </div>
          <table style={{ tableLayout: "fixed" }}>
            <tbody>
              {([
                ["Top-quartile leagues that stay top quartile", pc(d.persist.top_stay)],
                ["Bottom-quartile leagues that stay bottom", pc(d.persist.bottom_stay)],
                ["Top-quartile leagues that fall to the bottom", pc(d.persist.top_to_bottom)],
                ["Year-to-year rank correlation", d.persist.spearman == null ? "—" : d.persist.spearman.toFixed(2)],
              ] as const).map(([label, v], i) => (
                <tr key={label} className={i % 2 ? "zebra" : ""}>
                  <td className="t">{label}</td>
                  <td className="n fig last" style={{ width: "26%" }}>{v}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <div className="feed-panel">
          <div className="band" style={{ borderTop: "none" }}>
            <span className="band-label">A few leagues do most of it</span>
            <span className="band-note">{int(o.n)} completed seasons</span>
          </div>
          <table style={{ tableLayout: "fixed" }}>
            <tbody>
              {([
                ["Share of all trades from the busiest 10%", pc(d.conc.top10, 1)],
                ["Share from the busiest quarter", pc(d.conc.top25, 1)],
                ["Share from the quietest half", pc(d.conc.bottom50, 1)],
                ["League-seasons with no trades at all", int(o.zero)],
              ] as const).map(([label, v], i) => (
                <tr key={label} className={i % 2 ? "zebra" : ""}>
                  <td className="t">{label}</td>
                  <td className="n fig last" style={{ width: "26%" }}>{v}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      <Band label="Odds and ends" />
      <Strip figures={[
        { key: "max", label: "Record season", value: int(o.max), sub: `one league, ${o.max_season}` },
        { key: "c", label: "100 or more", value: int(o.ge100), sub: "league-seasons" },
        { key: "h", label: "50 or more", value: int(o.ge50), sub: "league-seasons" },
        ...(home && alive ? [{
          key: "y", label: "Younger leagues", value: pc(younger / alive), sub: `than ${league.name}`,
        }] : []),
      ]} />

      <div className="tnote screen">
        A fixed sample of {int(d.meta.sample)} of the {int(d.meta.listed)} leagues the signals crawl
        counts, {int(d.meta.leagues)} of them still readable, each followed back to its founding
        season. A trade counts once it completes. Every league here is alive today, so leagues
        that folded earlier are missing, which flatters older seasons.
        {home && <> {league.name}'s own counts come from its trade ledger, read the same way.</>}
      </div>
    </>
  );
}
