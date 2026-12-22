import { useCallback, useEffect, useState } from "react";
import { POS_CHIPS } from "../lib/league";

/**
 * Position chips and the name search, as one filter state every player board
 * uses. Returned as state plus an element so the caller owns placement — Value
 * and Stats put their own scope chips in the row above it.
 *
 * Generic over the row so the two index leaderboards (DVI, CVI) get literally
 * this bar rather than a second, chips-only one of their own: filtering is the
 * same affordance wherever a list of players is, and it only ever reads `pos`
 * and `nm`.
 */
/** the "no team" option — "—" is literally what an unrostered row's `team`
 *  holds, so the sentinel and the data agree by construction */
const NO_TEAM = "—";

export function usePlayerFilters<T extends { pos: string; nm: string; team?: string }>(
  onChange?: () => void,
  /** `teams`: the league's fantasy team names for this scope, sorted — passing
   *  it is what turns the roster select on. Boards whose rows carry no roster
   *  column (the index boards) simply don't pass it and keep the old bar. */
  opts: { teams?: string[] } = {},
) {
  const [pos, setPos] = useState("ALL");
  const [picked, setTm] = useState("ALL");
  /** the roster filter AS IT APPLIES. Team names change yearly, so a pick that
   *  survived a season change named a team this scope doesn't have and emptied
   *  the board; it reads as All until a scope that has the team comes back. */
  const tm = picked === "ALL" || picked === NO_TEAM || !opts.teams || opts.teams.includes(picked)
    ? picked : "ALL";
  /**
   * The query the FILTER reads — one beat behind the box, deliberately, and
   * owned here rather than in the box.
   *
   * The board's row memo lists `apply` as a dep, so every keystroke re-filtered
   * the population AND re-rendered every row on screen: ~390 rows of ten cells,
   * six times in the second it takes to type a surname. `SearchBox` keeps the
   * letters to itself so the board is not re-rendered mid-word at all, and
   * hands the query up once the typing settles.
   */
  const [qd, setQd] = useState("");

  const bar = (
    <div className="screen-head" style={{ paddingTop: 0 }}>
      {POS_CHIPS.map(p => (
        <button key={p} className={`chip ${pos === p ? "on" : ""}`}
          onClick={() => { setPos(p); onChange?.(); }}>{p === "ALL" ? "All" : p}</button>
      ))}
      {/* Fantasy-roster select, in the season-chip idiom (span sizes, select
          overlays — see SeasonPicker for why a bare styled select clips).
          "No team" matches the unrostered "—": waiver-wire and departed
          players. */}
      {opts.teams && opts.teams.length > 0 && (
        <span className={`filter-chip ${tm !== "ALL" ? "on" : ""}`}>
          <span className="season-chip-label">
            {tm === "ALL" ? "Roster · All" : tm === NO_TEAM ? "No team" : tm}
          </span>
          <select value={tm} aria-label="Fantasy roster"
            onChange={e => { setTm(e.target.value); onChange?.(); }}>
            <option value="ALL">All rosters</option>
            {opts.teams.map(t => <option key={t} value={t}>{t}</option>)}
            <option value={NO_TEAM}>No team</option>
          </select>
          <span className="season-chip-caret" aria-hidden="true">▾</span>
        </span>
      )}
      {/* setQd is a setState function, so its identity is stable and the
          debounce timer below is never restarted by a parent re-render */}
      <SearchBox onQuery={setQd} />
    </div>
  );

  /** Applied AFTER sorting and position-ranking, so RB4 stays RB4 in an RB-only
   *  view. Memoized on pos/qd because both boards list it as a dep of the memo
   *  that filters the population — a fresh identity every render would re-run
   *  that pass on every keystroke anywhere on the page. */
  const apply = useCallback((rows: T[]) => {
    let rs = rows;
    if (pos !== "ALL") rs = rs.filter(r => r.pos === pos);
    if (tm !== "ALL") rs = tm === NO_TEAM ? rs.filter(r => !r.team || r.team === NO_TEAM)
      : rs.filter(r => r.team === tm);
    if (qd) rs = rs.filter(r => r.nm.toLowerCase().includes(qd.toLowerCase()));
    return rs;
  }, [pos, tm, qd]);

  return { bar, apply };
}

/**
 * The name box. Owns the letters; publishes the query 150ms after the last
 * one. The input stays controlled and instant — it is this component that
 * re-renders per keystroke, and it is one input, not a leaderboard.
 */
function SearchBox({ onQuery }: { onQuery: (q: string) => void }) {
  const [q, setQ] = useState("");
  useEffect(() => {
    const t = setTimeout(() => onQuery(q), 150);
    return () => clearTimeout(t);
  }, [q, onQuery]);
  return (
    <input type="search" placeholder="Search player…" aria-label="Search players" value={q}
      onChange={e => setQ(e.target.value)} />
  );
}
