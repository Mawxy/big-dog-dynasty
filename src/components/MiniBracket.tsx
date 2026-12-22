import type { BracketFile, BracketGame } from "../lib/types";
import { fmt } from "../lib/stats";
import { roundName } from "../lib/playoffTree";
import { RouteLink } from "./RouteLink";

/**
 * THE PLAYOFFS AT A GLANCE (Max, 2026-12-22: "a little playoff graphic").
 * The winners bracket small enough to sit whole on a phone above the week's
 * games: quarterfinals, semifinals, final, joined by lines, the round being
 * played lit. PlayoffBracket is the full-size one, which scrolls sideways and
 * carries the byes and the placement games.
 */
export default function MiniBracket({ bracket, week, to }: {
  bracket: BracketFile;
  /** the week on screen, whose round is lit */
  week: number;
  /** a game's own page */
  to: (g: BracketGame) => string;
}) {
  const tree = bracket.winners.filter(g => g.p == null || g.p === 1);
  const rounds = [...new Set(tree.map(g => g.r))].sort((a, b) => a - b)
    .map(r => tree.filter(g => g.r === r));
  /* A GAME SITS BESIDE THE ONE IT FEEDS. Reseeding means that is not known
     until the round is over; before that the lower half of the first round
     (4 v 5) goes on top, across from the 1 seed. */
  for (let i = rounds.length - 2; i >= 0; i--) {
    const next = rounds[i + 1];
    const slot = (g: BracketGame) => next.findIndex(n => g.w != null && (n.t1 === g.w || n.t2 === g.w));
    const known = rounds[i].every(g => slot(g) >= 0);
    rounds[i] = known ? rounds[i].slice().sort((a, b) => slot(a) - slot(b)) : i === 0 ? rounds[i].slice().reverse() : rounds[i];
  }
  const side = (g: BracketGame, rid: number | null, pts: number | null) => (
    <div className={`pmini-s${rid == null ? " tbd" : g.w === rid ? " won" : g.w != null ? " lost" : ""}`}>
      <span className="nm">{rid == null ? "To be decided" : bracket.names[String(rid)] ?? `Roster ${rid}`}</span>
      {rid != null && (
        <span className="mt">
          <span className="sd">{bracket.seeds[String(rid)] ?? ""} seed</span>
          {pts != null && <span className="pt">{fmt(pts, 1)}</span>}
        </span>
      )}
    </div>
  );
  return (
    <div className="pmini" role="group" aria-label="Playoff bracket">
      {rounds.map(games => (
        <div key={games[0].r} className={`pmini-c${games[0].week === week ? " on" : ""}`}>
          <div className="pmini-h">{roundName(bracket, games[0].week)}<span>Week {games[0].week}</span></div>
          <div className="pmini-g">
            {games.map((g, i) => {
              const body = <>{side(g, g.t1, g.t1_pts)}{side(g, g.t2, g.t2_pts)}</>;
              return (
                <div key={i} className="pmini-x">
                  {g.t1 != null && g.t2 != null
                    ? <RouteLink className="pmini-b" to={to(g)}>{body}</RouteLink>
                    : <div className="pmini-b">{body}</div>}
                </div>
              );
            })}
          </div>
        </div>
      ))}
    </div>
  );
}
