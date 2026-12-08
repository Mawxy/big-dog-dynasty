"""The trades crawl's retention cut and its output write.

The corpus was append-only until 2026-12-08: the state grew all season and into
the next, though dynasty_movers only reads a trailing week. These pin the three
things the fix depends on — stored trades age out, an aged-out trade is not
re-added when its week is walked again, and the output shard is written once at
the end rather than at every checkpoint.

Run: python -m unittest tests.test_trades_crawl
"""
import argparse
import json
import sys
import tempfile
import time
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "scripts"))

import sleeper_crawl  # noqa: E402
from crawl_schema import SNOWFLAKE_EPOCH_MS, tid_ts  # noqa: E402

DAY = 86400


def tid_at(ts):
    """A transaction_id Sleeper would have minted at unix time `ts`."""
    return str((int(ts * 1000) - SNOWFLAKE_EPOCH_MS) << 22)


def tx(tid):
    return {"type": "trade", "status": "complete", "transaction_id": tid,
            "leg": 3, "adds": {"p1": 1, "p2": 2}}


class TradesCrawlTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        (self.root / "data").mkdir()
        self.state = self.root / "state"
        self.state.mkdir()
        now = time.time()
        self.old, self.new = tid_at(now - 40 * DAY), tid_at(now - 2 * DAY)

    def run_crawl(self, leagues, by_league, retain=30.0):
        (self.root / "data" / "crawl_leagues.json").write_text(
            json.dumps({"leagues": leagues}), encoding="utf-8")

        def get(path):
            if path == "/state/nfl":
                return {"leg": 1}
            return by_league[path.split("/")[2]]

        args = argparse.Namespace(
            state=str(self.state), leagues_out="data/crawl_leagues.json",
            trades_out="data/trade_corpus.json", shard=0, nshards=1,
            cooldown_days=2.0, trade_weeks=18, trade_retain_days=retain,
            max_minutes=0, log_every=1e9, season="2026")
        with mock.patch.object(sleeper_crawl, "ROOT", self.root), \
             mock.patch.object(sleeper_crawl, "get", get), \
             mock.patch.object(sleeper_crawl, "CHECKPOINT_EVERY", 1):
            sleeper_crawl.mode_trades(args, time.time())

    def stored(self):
        return json.loads((self.state / "trades.json").read_text(encoding="utf-8"))

    def corpus(self):
        d = json.loads((self.root / "data" / "trade_corpus_0.json")
                       .read_text(encoding="utf-8"))
        return {t["tid"] for t in d["trades"]}

    def test_tid_ts_round_trips(self):
        now = time.time()
        self.assertAlmostEqual(tid_ts(tid_at(now)), now, delta=0.002)

    def test_stored_trades_age_out(self):
        (self.state / "trades.json").write_text(json.dumps(
            {self.old: {"tid": self.old}, self.new: {"tid": self.new}}),
            encoding="utf-8")
        self.run_crawl([], {})
        self.assertEqual(set(self.stored()), {self.new})
        self.assertEqual(self.corpus(), {self.new})

    def test_aged_out_trade_is_not_re_added(self):
        self.run_crawl(["L1"], {"L1": [tx(self.old), tx(self.new)]})
        self.assertEqual(set(self.stored()), {self.new})
        self.assertEqual(self.corpus(), {self.new})

    def test_zero_keeps_everything(self):
        self.run_crawl(["L1"], {"L1": [tx(self.old), tx(self.new)]}, retain=0)
        self.assertEqual(self.corpus(), {self.old, self.new})

    def test_output_written_once_even_with_checkpoints(self):
        real, writes = sleeper_crawl.jdump, []

        def spy(p, obj):
            writes.append(Path(p).name)
            real(p, obj)

        with mock.patch.object(sleeper_crawl, "jdump", spy):
            self.run_crawl(["L1", "L2", "L3"],
                           {k: [tx(self.new)] for k in ("L1", "L2", "L3")})
        self.assertEqual(writes.count("trade_corpus_0.json"), 1)
        self.assertGreater(writes.count("trades.json"), 1)   # checkpoints still save state

    def test_output_survives_an_interrupted_run(self):
        def boom(path):
            if path == "/state/nfl":
                return {"leg": 1}
            raise KeyboardInterrupt

        (self.root / "data" / "crawl_leagues.json").write_text(
            json.dumps({"leagues": ["L1"]}), encoding="utf-8")
        (self.state / "trades.json").write_text(
            json.dumps({self.new: {"tid": self.new}}), encoding="utf-8")
        args = argparse.Namespace(
            state=str(self.state), leagues_out="data/crawl_leagues.json",
            trades_out="data/trade_corpus.json", shard=0, nshards=1,
            cooldown_days=2.0, trade_weeks=18, trade_retain_days=30.0,
            max_minutes=0, log_every=1e9, season="2026")
        with mock.patch.object(sleeper_crawl, "ROOT", self.root), \
             mock.patch.object(sleeper_crawl, "get", boom):
            with self.assertRaises(KeyboardInterrupt):
                sleeper_crawl.mode_trades(args, time.time())
        self.assertEqual(self.corpus(), {self.new})


if __name__ == "__main__":
    unittest.main()
