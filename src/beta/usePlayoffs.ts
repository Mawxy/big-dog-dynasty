import { useMemo } from "react";
import type { BracketFile, Matchups, Team, WeekOdds } from "../lib/types";
import { useJson } from "../lib/useJson";
import { playoffBracket, withPlayoffLines, withPlayoffPairs } from "../lib/playoffTree";

/**
 * A season's files with the playoffs filled in (lib/playoffTree): the bracket
 * as far as it is known, and the matchups and odds with the playoff weeks'
 * games in them. A season in progress has no bracket.json, so a failed fetch
 * is normal; nothing is worked out until it settles, so a tree never draws
 * and then changes under the reader.
 */
export function usePlayoffs(season: string, teams: Team[] | null, mw: Matchups | null, odds: WeekOdds | null) {
  const q = useJson<BracketFile>(`${season}/bracket.json`);
  return useMemo(() => {
    const bracket = q.loading ? null : playoffBracket(teams, mw, q.data);
    const full = mw && withPlayoffPairs(mw, bracket);
    return { bracket, mw: full, odds: withPlayoffLines(odds, full, bracket) };
  }, [q.loading, q.data, teams, mw, odds]);
}
