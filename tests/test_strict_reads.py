#!/usr/bin/env python3
"""A file that exists and does not parse is always an error.

Until 2026-12-08 the pipeline had ~14 private `load()` helpers with three
different contracts, and most of them read a corrupt file — or a missing one
that the same build always writes — as {} / [] / None. Each test here pins one
place where that default used to turn into lost or wrong data:

  * a history file rewritten whole from {} (values_history, proj_history),
  * a registry rewritten holding one league,
  * a merge that quietly dropped a shard,
  * a price column, a season or a directory chosen by a fallback.

Stdlib only: the CI test job has no polars / nflreadpy.
"""
import contextlib
import io
import json
import shutil
import sys
import tempfile
import unittest
import urllib.error
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "scripts"))

import build_site_data  # noqa: E402
import dynasty_movers  # noqa: E402
import fetch_ecr  # noqa: E402
import fetch_values  # noqa: E402
import ingest_pff  # noqa: E402
import ktc_cols  # noqa: E402
import merge_trade_corpus  # noqa: E402
import names  # noqa: E402
import nfl_history  # noqa: E402
import pick_value  # noqa: E402
import proj_snapshot  # noqa: E402
import sleeper_crawl  # noqa: E402
import team_elo  # noqa: E402
import value_bridge  # noqa: E402
import week_odds  # noqa: E402
from ioutil import read_json, read_json_optional  # noqa: E402
from leaguepaths import DataDir, league_key  # noqa: E402

CORRUPT = '{"players": {"1": [1, 2'          # a write cut off partway


class Tmp(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.tmp, ignore_errors=True)

    def put(self, rel, obj):
        """Write `obj` (a str is written as-is, so it can be corrupt)."""
        f = self.tmp / rel
        f.parent.mkdir(parents=True, exist_ok=True)
        f.write_text(obj if isinstance(obj, str) else json.dumps(obj), encoding="utf-8")
        return f

    def run_main(self, module, *argv):
        with mock.patch.object(sys, "argv", [module.__name__, *map(str, argv)]), \
                contextlib.redirect_stdout(io.StringIO()), \
                contextlib.redirect_stderr(io.StringIO()):
            return module.main()


class TheSharedReaders(Tmp):
    def test_strict_missing_is_file_not_found(self):
        with self.assertRaises(FileNotFoundError):
            read_json(self.tmp / "nope.json")

    def test_strict_corrupt_names_the_file(self):
        f = self.put("bad.json", CORRUPT)
        with self.assertRaises(ValueError) as cm:
            read_json(f)
        self.assertIn("bad.json", str(cm.exception))

    def test_optional_missing_is_the_default(self):
        self.assertIsNone(read_json_optional(self.tmp / "nope.json"))
        self.assertEqual(read_json_optional(self.tmp / "nope.json", {}), {})

    def test_optional_corrupt_still_raises(self):
        f = self.put("bad.json", CORRUPT)
        with self.assertRaises(ValueError):
            read_json_optional(f, {})

    def test_both_read_a_good_file(self):
        f = self.put("ok.json", {"a": [1, "é"]})
        self.assertEqual(read_json(f), {"a": [1, "é"]})
        self.assertEqual(read_json_optional(f, {}), {"a": [1, "é"]})


class HistoriesAreNotRestartedFromEmpty(Tmp):
    """Files rewritten whole at the end of the run that read them."""

    def test_fetch_values_stops_on_a_corrupt_values_json(self):
        players = self.put("players_min.json", {"1": ["A B", "QB", "KC"]})
        out = self.put("values.json", CORRUPT)
        with mock.patch.object(fetch_values, "pull_source",
                               side_effect=AssertionError("fetched before reading")):
            with self.assertRaises(ValueError):
                self.run_main(fetch_values, "--players", players, "--out", out)
        self.assertEqual(out.read_text("utf-8"), CORRUPT)

    def test_fetch_values_stops_on_a_corrupt_values_history(self):
        players = self.put("players_min.json", {"1": ["A B", "QB", "KC"]})
        out = self.tmp / "values.json"
        hist = self.put("values_history.json", CORRUPT)

        def both_sources_answer(name, fn, vals, picks, floor=None):
            vals["1"] = {"ktc": 5000, "fc": 4000}
            return True

        with mock.patch.object(fetch_values, "pull_source", both_sources_answer):
            with self.assertRaises(ValueError):
                self.run_main(fetch_values, "--players", players, "--out", out)
        self.assertEqual(hist.read_text("utf-8"), CORRUPT)
        self.assertFalse(out.exists(), "values.json written beside a history it could not read")

    def test_fetch_ecr_stops_on_a_corrupt_previous_file(self):
        players = self.put("players_min.json", {"1": ["A B", "QB", "KC"]})
        out = self.put("ecr.json", CORRUPT)
        with mock.patch.object(fetch_ecr, "get", side_effect=AssertionError("network")):
            with self.assertRaises(ValueError):
                self.run_main(fetch_ecr, "--players", players, "--out", out)
        self.assertEqual(out.read_text("utf-8"), CORRUPT)

    def test_proj_snapshot_stops_on_a_corrupt_history(self):
        self.put("data/leagues.json", {"default": "L1", "leagues": []})
        f = Path(DataDir(self.tmp / "data") / "2026" / "proj_history.json")
        f.parent.mkdir(parents=True, exist_ok=True)
        f.write_text(CORRUPT, encoding="utf-8")

        def get(url):
            return ({"season": "2026", "season_type": "regular"} if url.endswith("/state/nfl")
                    else {"scoring_settings": {"rec": 1.0}})

        with mock.patch.object(proj_snapshot, "ROOT", self.tmp), \
                mock.patch.object(proj_snapshot, "get", get), \
                mock.patch.object(proj_snapshot, "current_regular_week", lambda *_: 5), \
                mock.patch.object(proj_snapshot, "default_league_id", lambda: "L1"), \
                mock.patch.object(proj_snapshot, "week_lines", lambda *_: {"1": (12.5, "KC")}), \
                mock.patch.object(proj_snapshot, "kickoffs", lambda *_: {}):
            with self.assertRaises(ValueError):
                self.run_main(proj_snapshot, "--now", "2026-10-08T12:00:00Z")
        self.assertEqual(f.read_text("utf-8"), CORRUPT)

    def test_merge_stops_on_a_corrupt_shard(self):
        corpus = self.put("trade_corpus.json", {"season": "2026", "leagues": 1,
                                                "trades": [{"tid": "t1", "lid": "a"}]})
        before = corpus.read_text("utf-8")
        self.put("trade_corpus_0.json", {"trades": [{"tid": "t2", "lid": "b"}]})
        self.put("trade_corpus_1.json", CORRUPT)
        with mock.patch.object(merge_trade_corpus, "DATA", self.tmp):
            with self.assertRaises(ValueError):
                self.run_main(merge_trade_corpus)
        self.assertEqual(corpus.read_text("utf-8"), before)

    def test_merge_still_runs_with_no_previous_corpus(self):
        self.put("trade_corpus_0.json", {"trades": [{"tid": "t2", "lid": "b"}]})
        with mock.patch.object(merge_trade_corpus, "DATA", self.tmp):
            self.run_main(merge_trade_corpus)
        got = json.loads((self.tmp / "trade_corpus.json").read_text("utf-8"))
        self.assertEqual([t["tid"] for t in got["trades"]], ["t2"])


class TheLeagueRegistry(Tmp):
    def test_build_reads_no_registry_as_the_first_build(self):
        self.assertEqual(build_site_data.read_registry(self.tmp), {})

    def test_build_refuses_a_corrupt_registry(self):
        """Read as {} it was rewritten holding only the league being built."""
        self.put("leagues.json", CORRUPT)
        with self.assertRaises(ValueError):
            build_site_data.read_registry(self.tmp)

    def test_league_key_has_no_flat_layout_fallback(self):
        with self.assertRaises(FileNotFoundError) as cm:
            league_key(self.tmp)
        self.assertIn("leagues.json", str(cm.exception))
        with self.assertRaises(FileNotFoundError):
            DataDir(self.tmp) / "projections.json"

    def test_league_key_refuses_a_corrupt_or_defaultless_registry(self):
        self.put("leagues.json", CORRUPT)
        with self.assertRaises(ValueError):
            league_key(self.tmp)
        self.put("leagues.json", {"leagues": []})
        with self.assertRaises(ValueError):
            league_key(self.tmp)

    def test_league_key_reads_the_default(self):
        self.put("leagues.json", {"default": "L1", "leagues": []})
        self.assertEqual(league_key(self.tmp), "L1")
        self.assertEqual(Path(DataDir(self.tmp) / "projections.json"),
                         self.tmp / "leagues" / "L1" / "projections.json")

    def test_an_explicit_empty_key_is_still_the_flat_layout(self):
        self.assertEqual(Path(DataDir(self.tmp, "") / "projections.json"),
                         self.tmp / "projections.json")

    def test_ingest_pff_season_comes_from_the_registry_only(self):
        with mock.patch.object(ingest_pff, "ROOT", self.tmp):
            with self.assertRaises(FileNotFoundError):       # not today's year
                ingest_pff.season_default()
            self.put("data/leagues.json", {"default": "L1", "leagues": [
                {"key": "L0", "rosterSeason": 2024}, {"key": "L1", "rosterSeason": 2026}]})
            self.assertEqual(ingest_pff.season_default(), "2026")


class FilesTheSameBuildAlwaysWrites(Tmp):
    def test_league_tep_needs_meta_json(self):
        """A missing meta used to read as "" and price a TE-premium league in
        the base KTC column."""
        with self.assertRaises(FileNotFoundError):
            ktc_cols.league_tep(self.tmp)
        self.put("meta.json", {"tep": "tep"})
        self.assertEqual(ktc_cols.league_tep(self.tmp), "tep")
        self.put("meta.json", {"seasons": []})
        self.assertEqual(ktc_cols.league_tep(self.tmp), "")

    def test_team_elo_needs_teams_beside_matchups(self):
        self.assertIsNone(team_elo.season_weeks(self.tmp))          # season not built
        self.put("matchups.json", {"playoff_start": 15, "weeks": {}})
        with self.assertRaises(FileNotFoundError):
            team_elo.season_weeks(self.tmp)

    def test_week_odds_needs_players_and_the_raw_league(self):
        ld, raw = self.tmp / "ld", self.tmp / "raw"
        self.put("ld/2026/matchups.json", {"playoff_start": 15, "weeks": {}})
        self.put("ld/2026/teams.json", [])
        with self.assertRaises(FileNotFoundError):
            week_odds.season_odds("2026", ld, raw, {})
        self.put("ld/players_min.json", {})
        with self.assertRaises(FileNotFoundError) as cm:
            week_odds.season_odds("2026", ld, raw, {})
        self.assertIn("league.json", str(cm.exception))

    def test_week_odds_still_skips_a_season_with_no_matchups(self):
        self.assertIsNone(week_odds.season_odds("2026", self.tmp, self.tmp, {}))

    def test_value_bridge_refuses_a_corrupt_summary(self):
        self.put("2025/summary.json", CORRUPT)
        with self.assertRaises(ValueError):
            value_bridge.latest_summary_season(self.tmp)

    def test_pick_value_has_no_hardcoded_season(self):
        with mock.patch.object(pick_value, "ROOT", self.tmp):
            with self.assertRaises(SystemExit):
                pick_value.latest_history_season()
            self.put("nfl_history/waa_war_2023.csv", "x\n")
            self.put("nfl_history/waa_war_2024.csv", "x\n")
            self.assertEqual(pick_value.latest_history_season(), 2024)


class ThePlayerMap(Tmp):
    def test_an_empty_player_map_is_not_cached(self):
        """`get` returns None for a 404 / null body. Cached as {} it stood for
        20 hours and every mode ran with no players."""
        state = self.tmp / "crawl" / "signals"
        state.mkdir(parents=True)
        for answer in (None, {}):
            with mock.patch.object(sleeper_crawl, "get", lambda path, a=answer: a):
                with self.assertRaises(RuntimeError):
                    sleeper_crawl.load_players_nfl(state)
            self.assertFalse((state.parent / "players_nfl.json").exists())


class TepLookups(unittest.TestCase):
    """dynasty_movers.fetch_tep_classes: an answer, a dead league, a rate
    limit and a transport failure are four different things."""

    def lookup(self, answers):
        asked = []

        def get(path, retry=None):
            asked.append(path.rsplit("/", 1)[1])
            a = answers[asked[-1]]
            if isinstance(a, Exception):
                raise a
            return a

        tep_map, cache = {}, {}
        with contextlib.redirect_stdout(io.StringIO()) as out, \
                contextlib.redirect_stderr(io.StringIO()):
            n = dynasty_movers.fetch_tep_classes(list(answers), tep_map, cache, get=get)
        return n, tep_map, cache, asked, out.getvalue()

    def test_a_deleted_league_is_cached_as_no_premium(self):
        live = {"scoring_settings": {"bonus_rec_te": 0.5}}
        n, tep_map, cache, _, _ = self.lookup({"dead": None, "live": live})
        self.assertEqual(n, (2, 1))
        self.assertEqual(cache, {"dead": "", "live": dynasty_movers.tep_class(live)})
        self.assertEqual(tep_map, cache)

    def test_a_rate_limit_stops_the_lookups(self):
        n, _, cache, asked, out = self.lookup({
            "a": {}, "b": RuntimeError("rate limited: 10 consecutive 429s"), "c": {}})
        self.assertEqual(asked, ["a", "b"])                 # c is never asked
        self.assertEqual(n, (1, 0))
        self.assertEqual(list(cache), ["a"])
        self.assertIn("::warning", out)

    def test_a_transport_failure_skips_one_league_uncached(self):
        n, _, cache, asked, _ = self.lookup({
            "a": urllib.error.URLError("timed out"), "b": {}})
        self.assertEqual(asked, ["a", "b"])
        self.assertEqual(n, (1, 0))
        self.assertEqual(list(cache), ["b"])                # a is asked again next run

    def test_a_bug_is_not_swallowed(self):
        with self.assertRaises(KeyError):
            self.lookup({"a": KeyError("league_id")})


class SnapEraTables(unittest.TestCase):
    def test_before_the_snap_era_a_missing_table_is_empty(self):
        with contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):
            self.assertEqual(nfl_history.unavailable(2011, "snap counts", OSError("404")), [])

    def test_from_the_snap_era_a_missing_table_stops_the_season(self):
        for season in (nfl_history.SNAP_ERA, 2025):
            with self.assertRaises(RuntimeError) as cm:
                nfl_history.unavailable(season, "snap counts", OSError("timed out"))
            self.assertIn("snap counts", str(cm.exception))


class OneNameNormaliser(unittest.TestCase):
    """pick_value and project_war each carried a copy of this regex."""

    def test_word_boundary_shape(self):
        for raw, want in (("A.J. Brown", "aj brown"),
                          ("Marvin Harrison Jr.", "marvin harrison"),
                          ("Kenneth Walker III", "kenneth walker"),
                          ("Amon-Ra St. Brown", "amon ra st brown"),
                          ("D'Andre Swift", "dandre swift"),
                          ("  Patrick Mahomes II ", "patrick mahomes")):
            self.assertEqual(names.norm_words(raw), want, raw)

    def test_pick_value_uses_it(self):
        self.assertIs(pick_value.norm, names.norm_words)


if __name__ == "__main__":
    unittest.main()
