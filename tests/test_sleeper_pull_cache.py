"""sleeper_pull's two caches: finished seasons kept between runs, and the
league-independent stats feed shared between leagues inside one run.

The rules these pin:
  * a finished season WITH a successor is pulled once, then restored for one call
  * the chain head is never kept, even when Sleeper calls it complete — it is the
    league managers trade in all offseason
  * a restored season is byte-for-byte the season that was pulled
  * the stats feed is fetched once per (season, week) however many leagues ask

Run: python -m unittest tests.test_sleeper_pull_cache
"""
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "scripts"))

import sleeper_pull  # noqa: E402

STATE = {"season": "2026", "league_season": "2026", "week": 5,
         "season_type": "regular"}


def fake_sleeper(leagues):
    """A get() over a tiny two-week league family; records every path asked."""
    calls = []

    def get(path):
        calls.append(path)
        if "/stats/nfl/" in path:
            return [{"player_id": "p1", "team": "KC", "stats": {"gp": 1, "rec": 3}}]
        if "/schedule/nfl/" in path:
            return [{"week": 1, "home": "KC", "away": "BUF", "status": "complete"}]
        parts = path.strip("/").split("/")
        lg = leagues[parts[1]]
        if len(parts) == 2:
            return lg
        kind = parts[2]
        if kind == "rosters":
            return [{"roster_id": 1}, {"roster_id": 2}]
        if kind == "users":
            return [{"user_id": "u1"}]
        if kind == "matchups":
            return [{"roster_id": 1, "matchup_id": 1, "points": 100.0},
                    {"roster_id": 2, "matchup_id": 1, "points": 90.0}]
        if kind == "transactions":
            return [{"transaction_id": f"{parts[1]}-{parts[3]}"}]
        return []

    return get, calls


def league(lid, season, status, prev):
    return {"league_id": lid, "season": season, "status": status, "name": "T",
            "previous_league_id": prev,
            "settings": {"playoff_week_start": 0, "last_scored_leg": 2}}


def tree(root):
    return {p.relative_to(root).as_posix(): p.read_bytes()
            for p in sorted(root.rglob("*")) if p.is_file()}


class HistoryCacheTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.tmp = Path(tmp.name)
        self.hist = self.tmp / "hist"
        self.leagues = {"B": league("B", "2026", "in_season", "A"),
                        "A": league("A", "2025", "complete", None)}
        for p in (mock.patch.object(sleeper_pull, "week_complete", lambda *a: True),
                  mock.patch("builtins.print")):
            p.start()
            self.addCleanup(p.stop)

    def walk(self, out, head="B", history=True):
        get, calls = fake_sleeper(self.leagues)
        with mock.patch.object(sleeper_pull, "get", get):
            lid, first = head, True
            while lid:
                lid, first = sleeper_pull.dump_league(
                    lid, out, STATE, history=self.hist if history else None,
                    is_head=first), False
        return calls

    def test_finished_season_is_pulled_once_then_restored(self):
        cold = self.walk(self.tmp / "run1")
        warm = self.walk(self.tmp / "run2")
        asked_a = lambda calls: [c for c in calls if c.startswith("/league/A")]
        self.assertGreater(len(asked_a(cold)), 5)
        self.assertEqual(asked_a(warm), ["/league/A"])     # the chain walk's one call
        self.assertFalse(any("/2025/" in c for c in warm)) # no stats, no schedule

    def test_restored_season_is_identical(self):
        self.walk(self.tmp / "ref", history=False)
        self.walk(self.tmp / "run1")
        self.walk(self.tmp / "run2")
        self.assertEqual(tree(self.tmp / "run2"), tree(self.tmp / "ref"))

    def test_live_season_is_never_kept(self):
        self.walk(self.tmp / "run1")
        self.assertEqual(sorted(p.name for p in self.hist.iterdir()), ["A"])

    def test_complete_chain_head_is_not_kept(self):
        # January to rollover: the newest league is `complete` but still live
        self.leagues["B"]["status"] = "complete"
        self.walk(self.tmp / "run1")
        warm = self.walk(self.tmp / "run2")
        self.assertFalse((self.hist / "B").exists())
        self.assertIn("/league/B/rosters", warm)

    def test_copy_without_marker_is_not_trusted(self):
        self.walk(self.tmp / "run1")
        (self.hist / "A" / sleeper_pull.HISTORY_MARKER).unlink()
        warm = self.walk(self.tmp / "run2")
        self.assertIn("/league/A/rosters", warm)           # pulled again in full
        self.assertTrue((self.hist / "A" / sleeper_pull.HISTORY_MARKER).exists())

    def test_no_history_dir_means_no_caching(self):
        self.walk(self.tmp / "run1", history=False)
        self.assertFalse(self.hist.exists())


class StatsCacheTest(unittest.TestCase):
    def test_second_league_reads_the_first_leagues_fetch(self):
        with tempfile.TemporaryDirectory() as tmp:
            get, calls = fake_sleeper({})
            with mock.patch.object(sleeper_pull, "get", get):
                a = sleeper_pull.fetch_week_stats("2026", 3, strict=True, cache=Path(tmp))
                b = sleeper_pull.fetch_week_stats("2026", 3, strict=True, cache=Path(tmp))
                sleeper_pull.fetch_week_stats("2026", 4, strict=True, cache=Path(tmp))
            self.assertEqual(a, b)
            self.assertEqual(len(calls), 2)                # week 3 once, week 4 once

    def test_an_empty_answer_is_not_kept(self):
        with tempfile.TemporaryDirectory() as tmp:
            with mock.patch.object(sleeper_pull, "get", lambda p: []):
                sleeper_pull.fetch_week_stats("2026", 3, cache=Path(tmp))
            self.assertEqual(list(Path(tmp).rglob("*.json")), [])


if __name__ == "__main__":
    unittest.main()
