#!/usr/bin/env python3
"""
call_bracket() in scripts/build_site_data.py: a playoff game Sleeper has
scored but not yet marked decided is called from the final scores.

Sleeper posts a bracket winner a day or so after the week is scored. Until it
does, the pipeline had a finished game with no winner and a next round with no
teams (2026-12-29). Pure stdlib, no fixtures, no network:

  python -m unittest discover -s tests -v
"""
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "scripts"))

from build_site_data import call_bracket                         # noqa: E402

PS = 15


def tuesday():
    """Big Dog's winners bracket as Sleeper served it on 2026-12-29: round one
    decided, both semifinals scored but not called, the final not drawn."""
    return [
        {"m": 1, "r": 1, "t1": 1, "t2": 3, "w": 3, "l": 1},
        {"m": 2, "r": 1, "t1": 11, "t2": 6, "w": 6, "l": 11},
        {"m": 3, "r": 2, "t1": 2, "t2": 3, "w": None, "l": None},
        {"m": 4, "r": 2, "t1": 8, "t2": 6, "w": None, "l": None},
        {"m": 5, "r": 2, "p": 5, "t1": 1, "t2": 11, "w": None, "l": None},
        {"m": 6, "r": 3, "p": 1, "t1": None, "t2": None, "w": None, "l": None,
         "t1_from": {"w": 3}, "t2_from": {"w": 4}},
        {"m": 7, "r": 3, "p": 3, "t1": None, "t2": None, "w": None, "l": None,
         "t1_from": {"l": 3}, "t2_from": {"l": 4}},
    ]


def scores(table):
    return lambda rid, wk: table.get((rid, wk))


WEEK16 = {(2, 16): 150.0, (3, 16): 120.0, (8, 16): 110.0, (6, 16): 140.0,
          (1, 16): 90.0, (11, 16): 95.0}


def game(games, m):
    return next(g for g in games if g["m"] == m)


class TestCallBracket(unittest.TestCase):
    def test_a_scored_game_is_called_for_the_higher_score(self):
        got, called = call_bracket(tuesday(), scores(WEEK16), PS)
        self.assertEqual((game(got, 3)["w"], game(got, 3)["l"]), (2, 3))
        self.assertEqual((game(got, 4)["w"], game(got, 4)["l"]), (6, 8))
        self.assertEqual((game(got, 5)["w"], game(got, 5)["l"]), (11, 1))
        self.assertEqual(sorted(called), [(16, 1, 11, 11), (16, 2, 3, 2), (16, 8, 6, 6)])

    def test_the_final_and_third_place_game_get_their_teams(self):
        got, _ = call_bracket(tuesday(), scores(WEEK16), PS)
        self.assertEqual((game(got, 6)["t1"], game(got, 6)["t2"]), (2, 6))
        self.assertEqual((game(got, 7)["t1"], game(got, 7)["t2"]), (3, 8))
        # nobody has played week 17, so neither is called
        self.assertIsNone(game(got, 6)["w"])
        self.assertIsNone(game(got, 7)["w"])

    def test_a_week_with_no_scores_calls_nothing(self):
        """The week is live or still to come: sleeper_pull freezes a week only
        once all of it is played, so there are no points to read."""
        got, called = call_bracket(tuesday(), scores({}), PS)
        self.assertEqual(called, [])
        self.assertEqual(got, tuesday())

    def test_one_side_scored_is_not_enough(self):
        got, called = call_bracket(tuesday(), scores({(2, 16): 150.0}), PS)
        self.assertEqual(called, [])
        self.assertIsNone(game(got, 3)["w"])

    def test_level_on_points_is_left_to_sleeper(self):
        tied = {**WEEK16, (2, 16): 120.0, (3, 16): 120.0}
        got, _ = call_bracket(tuesday(), scores(tied), PS)
        self.assertIsNone(game(got, 3)["w"])
        self.assertIsNone(game(got, 6)["t1"])            # so the final waits on it
        self.assertEqual(game(got, 6)["t2"], 6)

    def test_what_sleeper_has_published_is_never_overruled(self):
        """A stat correction can flip a close game after it was called here.
        Once Sleeper posts its winner, Sleeper's stands, whatever the scores
        on file say."""
        br = tuesday()
        game(br, 3).update(w=3, l=2)
        got, called = call_bracket(br, scores(WEEK16), PS)
        self.assertEqual((game(got, 3)["w"], game(got, 3)["l"]), (3, 2))
        self.assertNotIn((16, 2, 3, 2), called)
        self.assertEqual(game(got, 6)["t1"], 3)

    def test_a_team_sleeper_already_placed_is_kept(self):
        br = tuesday()
        game(br, 6)["t1"] = 9                            # Sleeper's own draw
        got, _ = call_bracket(br, scores(WEEK16), PS)
        self.assertEqual(game(got, 6)["t1"], 9)

    def test_the_whole_bracket_plays_out_from_scores(self):
        wk17 = {(2, 17): 130.0, (6, 17): 131.0, (3, 17): 99.0, (8, 17): 80.0}
        got, _ = call_bracket(tuesday(), scores({**WEEK16, **wk17}), PS)
        self.assertEqual((game(got, 6)["w"], game(got, 6)["l"]), (6, 2))
        self.assertEqual((game(got, 7)["w"], game(got, 7)["l"]), (3, 8))

    def test_the_input_is_not_mutated(self):
        br = tuesday()
        call_bracket(br, scores(WEEK16), PS)
        self.assertEqual(br, tuesday())

    def test_no_bracket_is_not_a_crash(self):
        self.assertEqual(call_bracket(None, scores({}), PS), ([], []))
        self.assertEqual(call_bracket([], scores({}), PS), ([], []))


if __name__ == "__main__":
    unittest.main(verbosity=2)
