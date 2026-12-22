import { useMemo } from "react";
import type { BracketFile, Drafts, Matchups, PicksOwned, Team } from "./types";
import { useJson } from "./useJson";
import { currentPickClass } from "./seasons";
import { draftOrder, pickHolders, type DraftOrder } from "./playoffPicture";
import { playoffBracket } from "./playoffTree";

/**
 * The next rookie draft: its order (lib/playoffPicture.draftOrder) and who
 * holds each pick in it.
 *
 * One hook for the League screen's band and the Draft screen's board, so the
 * two cannot disagree about who picks where. `on` is the league capability
 * (`caps.picks`): future picks are a dynasty asset, and a league without them
 * fetches nothing.
 *
 * WHICH DRAFT, AND WHICH SEASON SETS IT. The draft is the next class nobody
 * has drafted (`currentPickClass`), and its order comes from the season
 * before it. In season that is the roster season, moving every week. From the
 * rollover until the draft is held it is LAST season, finished and final,
 * which is exactly when the order matters most. Once that draft is recorded
 * the next one hangs on a season with no games in it, and there is no order
 * to show: `order` is null rather than twelve teams sorted on 0-0.
 *
 * The source season's bracket.json does not exist until a playoff game has
 * been decided, so its 404 is the normal case for fourteen weeks and reads as
 * "no bracket yet", never as a failure.
 *
 * AND IT TRAILS THE SCORES (2026-12-22). Sleeper marks a playoff game decided
 * a day or so after it ends, and the file is written from that. For that day
 * the band said "the rest by round lost" over an order that had no round in
 * it: both quarterfinal losers still sat on their seeds, one of them behind a
 * team that had just won. `lib/playoffTree.playoffBracket` works the same
 * tree out from the standings and the scores already on file, and defers to
 * the file wherever the file has an answer, so the order moves the morning
 * the scores land. It waits for the fetch to settle first, so the order is
 * never drawn from the working-out and then redrawn from the file.
 */
export function useDraftOrder(rosterSeason: string | null, on: boolean) {
  const rs = on ? rosterSeason : null;
  const draftsQ = useJson<Drafts>(rs ? "drafts.json" : null);
  const drafts = draftsQ.data;
  /** the class being drafted next; null until drafts.json has landed */
  const season = useMemo(() => currentPickClass(rs, drafts), [rs, drafts]);
  const src = season != null ? String(season - 1) : null;
  const teamsQ = useJson<Team[]>(src ? `${src}/teams.json` : null);
  const mwQ = useJson<Matchups>(src ? `${src}/matchups.json` : null);
  const bracketQ = useJson<BracketFile>(src ? `${src}/bracket.json` : null);
  const owned = useJson<PicksOwned>(rs ? "picks_owned.json" : null).data;
  /** today's names, which a finished season's file may no longer carry */
  const now = useJson<Team[]>(rs && src !== rs ? `${rs}/teams.json` : null).data;
  const teams = teamsQ.data, mw = mwQ.data;
  const order = useMemo<DraftOrder | null>(() => {
    if (!teams || !mw) return null;
    // nothing played in the season that sets it: there is no order yet
    if (teams.every(t => t.wins + t.losses + t.ties === 0)) return null;
    if (bracketQ.loading) return null;
    return draftOrder(teams, mw, playoffBracket(teams, mw, bracketQ.data));
  }, [teams, mw, bracketQ.loading, bracketQ.data]);
  const holders = useMemo(
    () => (season != null ? pickHolders(owned, season) : new Map<number, Map<number, number>>()),
    [owned, season]);
  /** rid -> the franchise as it is called today */
  const names = useMemo(
    () => new Map((now ?? teams ?? []).map(t => [t.roster_id, { team: t.team, manager: t.manager }])),
    [now, teams]);
  return {
    season, order, holders, teams, names,
    /** settled: both files are in and the bracket has answered either way, or
     *  one of them failed */
    ready: (!!teams && !!mw && !bracketQ.loading) || teamsQ.error || mwQ.error || draftsQ.error,
    error: teamsQ.error || mwQ.error || draftsQ.error,
  };
}
