#!/usr/bin/env python3
"""
dynasty_movers.py — who is going for MORE than their value, and who for LESS,
across the crawled dynasty-league trade corpus.

Method (settled with Max, 2026-08-20):
  * window       : trailing 7 days (--window-days), anchored at the corpus's
                   newest trade (--as-of now to anchor at wall clock instead —
                   the default protects a stale local corpus from producing an
                   empty board).
  * attribution  : CENTERPIECE. For a 2-sided trade, each side's full package
                   delta is assigned to that side's highest-valued asset when
                   that asset is a player:
                       delta(P on side A) = value(side B) - value(side A)
                   i.e. what the other side paid, net of P's own throw-ins,
                   minus P's market value. Positive = P fetched an overpay.
                   A side whose top asset is a pick contributes no mover (pick
                   movers are a different board).
  * TE premium   : each trade is priced in the KTC column matching its
                   league's TE-premium class: none -> ktc, TE+ -> ktcTep,
                   TE++ -> ktcTepp, TE+++ -> ktcTeppp, falling back down the
                   ladder when a variant is missing. The class comes from the
                   crawl's map (crawl_leagues.json "tep") when known, and is
                   otherwise FETCHED LIVE: a window only touches a few hundred
                   distinct leagues, so one /league/<id> call each (~30s
                   total) classifies every trade being scored instead of
                   waiting a cooldown cycle for the signals crawl to re-visit
                   (settled with Max, 2026-08-20). --no-fetch skips the live
                   lookups for offline runs. Rows without a lid (oldest
                   corpus) price at the base column.
  * values       : KeepTradeCut points from data/values.json, KTC band only.
                   A PLAYER'S OWN VALUE IS NEVER DEFLATED (settled with Max,
                   2026-08-20): every asset is shown and denominated at face
                   KTC. The trade model enters as a package-level
                   CONSOLIDATION ADJUSTMENT instead — a package is worth its
                   best asset at face plus each lesser asset at v·s(v), where
                   s is the market lens's utilization weight from
                   TRADE_MACHINE_MODEL.md §1 / src/lib/tradeModel.ts (uMin
                   .10, v50 3400, τ 1200 — KEEP IN LOCKSTEP). So a 1-for-1
                   reads in pure KTC numbers, and only the quantity side of a
                   2-for-1 pays the adjustment. Quantity ≠ quality: two 4500s
                   still fall short of one 9000. No per-team delta is knowable
                   for external leagues. An asset KTC doesn't price counts 0
                   (throw-in), and a side whose centerpiece is unpriced
                   contributes no mover.
  * picks        : (season, round) -> KTC's generic mid value
                   ("2026 Mid 1st"); external leagues' slots are unknowable, so
                   every pick is priced at the round's midpoint. Seasons past
                   the published horizon decay by the ratio of the last two
                   published seasons; unpublished rounds price at 0 (throw-in).
  * FAAB         : priced at 0, recorded in the trade's asset labels.
  * timestamps   : Sleeper transaction_ids are snowflakes; created_ms =
                   (tid >> 22) + crawl_schema.SNOWFLAKE_EPOCH_MS. Epoch fitted against our
                   own league's dumps (1,759 pairs, max error 1 ms).

Inputs : data/trade_corpus.json, data/values.json, sleeper_data/players.json
Output : data/dynasty_movers.json — {"meta", "overpaid", "underpaid"}
         data/recent_trades/<0..31>.json — per-player window trades, bucketed
         by pid (see write_recent); the player page's Recent trades section
Usage  : python scripts/dynasty_movers.py [--window-days 7] [--min-n 0] [--min-value 2000]
"""
import argparse, datetime, re, sys, time
from collections import defaultdict
from pathlib import Path

from crawl_schema import tep_class, tid_ts as trade_ts
from ioutil import read_json_optional, write_json
import sleeper_http

ROOT = Path(__file__).resolve().parent.parent
DATA, RAW = ROOT / "data", ROOT / "sleeper_data"

ORD = {1: "1st", 2: "2nd", 3: "3rd", 4: "4th", 5: "5th"}

# generic (mid) round values only — a slotless external pick IS the midpoint
KTC_GENERIC = re.compile(r"^(20\d\d) Mid (\d)(?:st|nd|rd|th)$")       # "2026 Mid 1st"

# Trade machine market lens, v1 parameters — mirror of src/lib/tradeModel.ts
# CURVES.market. s(v) is the share of weeks an asset of KTC value v actually
# starts; a package is worth the sum of consolidation-weighted values.
U_MIN, V50, TAU = 0.10, 3400.0, 1200.0


def s_market(v):
    """utilization weight under the market lens (never negative, floored)"""
    import math
    return U_MIN + (1.0 - U_MIN) / (1.0 + math.exp(-(v - V50) / TAU))


def pkg_value(faces):
    """A package's worth: best asset at face, each lesser asset weighted by
    s(v). The weight models sitting behind someone — which the piece you
    acquired the package FOR never does — so a single asset is always pure
    face KTC and the consolidation adjustment (pkg_value − Σ face, ≤ 0) only
    bites the quantity side of a trade."""
    vs = sorted((v for v in faces if v > 0), reverse=True)
    return vs[0] + sum(v * s_market(v) for v in vs[1:]) if vs else 0.0


# asset kind codes in the per-player trade rows: p player (key = pid),
# k pick (key = "2027 1st"), f FAAB (key = "$50 FAAB"). One letter each
# because a window's rows are written once per player in the trade.
KIND_CODE = {"player": "p", "pick": "k"}

# data/recent_trades/<bucket>.json — how many files the per-player rows are
# spread over. MIRRORED in src/views/Player.tsx (`recentBucket`): the page
# computes the same bucket from the same pid, so the two must move together.
RECENT_BUCKETS = 32


def recent_bucket(pid):
    """the shard a player's rows live in. Sleeper pids are numeric strings;
    anything else (team defenses, oddities) lands in bucket 0."""
    return int(pid) % RECENT_BUCKETS if str(pid).isdigit() else 0


def write_recent(out_dir, recent, ledger, players_meta, meta, per_player):
    """The player page's RECENT TRADES section (Max, 2026-09-08): for every
    player in the window, how many trades he was in over the last 7 days, what
    he went for, and the trades themselves.

    One file per bucket rather than one per player (thousands of files
    rewritten 12x a day) or one for everyone (a window is ~16k trades, and the
    page wants one player's). A bucket carries a `names` map for every pid its
    rows mention, so the client never needs a second file to label a trade —
    players_min covers this league's rostered players, not every body traded
    in 46k leagues.

    `paid` / `value` are the movers' own figures — what he fetched as the
    CENTERPIECE of his side, net of throw-ins, against his face KTC — averaged
    over the trades where the movers maths defines them. `n` is every trade he
    was in; `cp` is how many of those he was the centerpiece of, so the page
    can say which figure the average is built on."""
    out_dir.mkdir(parents=True, exist_ok=True)
    buckets = {b: {"meta": meta, "names": {}, "players": {}}
               for b in range(RECENT_BUCKETS)}

    def name_of(pid):
        m = players_meta.get(pid) or {}
        nm = f"{m.get('first_name', '')} {m.get('last_name', '')}".strip()
        return [nm or f"#{pid}", m.get("position"), m.get("team")]

    for pid, rows in recent.items():
        rows.sort(key=lambda r: -r["t"])          # newest first
        if per_player:
            rows = rows[:per_player]
        recs = ledger.get(pid) or []
        b = buckets[recent_bucket(pid)]
        b["players"][pid] = {
            "n": len(recent[pid]), "cp": len(recs),
            "value": round(sum(r["face"] for r in recs) / len(recs)) if recs else None,
            "paid": round(sum(r["paid"] for r in recs) / len(recs)) if recs else None,
            "trades": rows,
        }
        # every player named on either side of any of his rows
        for r in rows:
            for side in (r["a"], r["b"]):
                for kind, key, _ in side:
                    if kind == "p" and key not in b["names"]:
                        b["names"][key] = name_of(key)

    for i, b in buckets.items():
        write_json(out_dir / f"{i}.json", b, separators=(",", ":"))
    return sum(len(b["players"]) for b in buckets.values())


def build_pick_table(picks):
    """(season, round) -> KTC generic mid value, with season-decay fallback."""
    table = {}
    for label, val in (picks.get("ktc") or []):
        m = KTC_GENERIC.match(label)
        if m:
            table[(int(m.group(1)), int(m.group(2)))] = float(val)

    def value(season, rnd):
        if (season, rnd) in table:
            return table[(season, rnd)]
        years = sorted(s for s, r in table if r == rnd)
        if not years or season < years[0]:
            return 0.0
        # beyond the horizon: decay by the last published year-over-year ratio
        last = table[(years[-1], rnd)]
        ratio = (table[(years[-1], rnd)] / table[(years[-2], rnd)]
                 if len(years) > 1 and table[(years[-2], rnd)] else 0.85)
        ratio = min(ratio, 1.0)
        return last * (ratio ** (season - years[-1]))
    return value


# TE-premium ladder: a league's class (from crawl_leagues.json "tep", written
# by sleeper_crawl.tep_class) picks the KTC column its trades are priced in.
# Fallback walks DOWN the ladder so a missing variant degrades to the nearest
# milder premium rather than to nothing.
# One copy, in ktc_cols.py (2026-10-07) — the league pipeline reads it too.
from ktc_cols import TEP_FIELDS  # noqa: E402


def player_value(row, cls=""):
    for f in TEP_FIELDS.get(cls, ("ktc",)):
        if row.get(f):
            return float(row[f])
    return 0.0


def fetch_tep_classes(lids, tep_map, tep_cache, get=None):
    """Resolve each league's TE-premium class live, into both maps in place.
    Returns (resolved, of which no longer exist).

    Three outcomes, and each is handled as what it is:
      * an answer, or Sleeper's "no such league" (sleeper_http.get returns None
        ONLY for a 404 / null body) — both are CACHED. A deleted league has no
        premium to read and prices at base, which is the "" class; leaving it
        out of the cache re-fetched every dead league in the window on every
        run, twelve runs a day.
      * a rate limit (RuntimeError, after ten 429s and ~5 minutes of backing
        off) — STOP. Carrying on asked the next league, and the next, each for
        another five minutes, up to --max-fetch times.
      * a transport failure that outlived its retries — skip this league and
        leave it uncached, so the next run asks again.
    Anything else is a bug and is not caught."""
    get = get or sleeper_http.get
    n_fetched = n_dead = 0
    for lid in lids:
        try:
            lg = get(f"/league/{lid}", retry=sleeper_http.NARROW)
        except RuntimeError as e:
            print(f"::warning title=TE-premium lookups rate-limited::{e} — "
                  f"stopped after {n_fetched} of {len(lids)}; the rest price at "
                  f"base KTC this run and are asked again next run")
            break
        except sleeper_http.NARROW as e:
            print(f"  skip league {lid}: {e}", file=sys.stderr)
            continue
        # "" is cached too — "no premium" is an answer
        tep_map[lid] = tep_cache[lid] = tep_class(lg) if lg else ""
        n_fetched += 1
        n_dead += lg is None
    return n_fetched, n_dead


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--window-days", type=int, default=7)
    ap.add_argument("--min-n", type=int, default=0,
                    help="trades required before a player can make the board; "
                         "0 (default) = adaptive: max(3, 0.08*sqrt(trades "
                         "scored)), so the bar rises as the crawl scales — "
                         "~3 at a few hundred trades, ~8 at 10k, ~25 at 100k")
    ap.add_argument("--min-value", type=int, default=2000,
                    help="face-KTC floor for the board (default %(default)s). "
                         "A 900-point scrub overpaid by 90%% is trivia, not a "
                         "market signal; the floor keeps the board about "
                         "players people actually shop")
    # 50, up from 5 (Max, 2026-09-08): the League band shows five, the
    # Movers screen shows the whole list
    ap.add_argument("--top", type=int, default=50)
    ap.add_argument("--max-assets", type=int, default=6,
                    help="skip trades with more assets than this on either side "
                         "(dispersal drafts and roster swaps executed as trades "
                         "are not market signals)")
    ap.add_argument("--as-of", default="corpus",
                    help="'corpus' (newest trade, default), 'now', or ISO date")
    ap.add_argument("--no-fetch", action="store_true",
                    help="don't hit Sleeper for unknown leagues' TE-premium "
                         "class; unknowns price at base KTC")
    ap.add_argument("--max-fetch", type=int, default=3000,
                    help="cap on live league lookups per run (default "
                         "%(default)s). Results persist in data/tep_map.json, "
                         "so a large backlog clears over a few runs instead "
                         "of one run blowing the CI job timeout — which is "
                         "exactly what a 10k-trade window did on 2026-08-20")
    ap.add_argument("--out", default=str(DATA / "dynasty_movers.json"))
    ap.add_argument("--recent-dir", default=str(DATA / "recent_trades"),
                    help="where the per-player trade shards go (the player "
                         "page's Recent trades section); '' skips them")
    # 0 = every trade (Max, 2026-09-09): the player's Trades page shows the
    # whole list, and a cap made "View all 100 of 539" a lie. A window is
    # ~29k player-rows uncapped against ~22k at 100, so the shards grow by
    # about a third.
    ap.add_argument("--recent-max", type=int, default=0,
                    help="most trades kept per player in the shards, newest "
                         "first; 0 keeps every one (default %(default)s)")
    args = ap.parse_args()

    corpus = read_json_optional(DATA / "trade_corpus.json")
    values = read_json_optional(DATA / "values.json")
    if not corpus or not values:
        sys.exit("missing data/trade_corpus.json or data/values.json")
    players_meta = read_json_optional(RAW / "players.json") or {}
    # one value table per TE-premium class, built lazily — most corpora are
    # dominated by one or two classes
    _pv = {}

    def pval(cls):
        if cls not in _pv:
            _pv[cls] = {pid: player_value(r, cls)
                        for pid, r in values["players"].items()}
        return _pv[cls]

    # league -> TE-premium class; absent = no premium. Old corpus rows carry
    # no lid and also price at the base column. Three layers, later wins:
    # the crawl's map, then data/tep_map.json — this script's own committed
    # cache, so a league is fetched live ONCE ever, not once per run.
    tep_map = dict((read_json_optional(DATA / "crawl_leagues.json") or {}).get("tep") or {})
    tep_cache = read_json_optional(DATA / "tep_map.json") or {}
    tep_map.update(tep_cache)
    pick_val = build_pick_table(values.get("picks") or {})

    trades = corpus["trades"]
    if not trades:
        # max() below would raise a bare ValueError; say what is actually wrong
        sys.exit("data/trade_corpus.json holds no trades — nothing to score")
    if args.as_of == "corpus":
        as_of = max(trade_ts(t["tid"]) for t in trades)
    elif args.as_of == "now":
        as_of = time.time()
    else:
        as_of = datetime.datetime.fromisoformat(args.as_of).timestamp()
    lo = as_of - args.window_days * 86400

    def side_assets(side, cls):
        pv = pval(cls)
        out = [("player", pid, pv.get(pid, 0.0)) for pid in side["players"]]
        out += [("pick", f"{pk['season']} {ORD.get(pk['round'], pk['round'])}",
                 pick_val(int(pk["season"]), int(pk["round"])))
                for pk in side["picks"]]
        return out

    # ---- the window, then its leagues' TE-premium classes ----------------
    window, n_window = [], 0
    for t in trades:
        ts = trade_ts(t["tid"])
        if not (lo <= ts <= as_of) or len(t["sides"]) != 2:
            continue
        n_window += 1
        if any(len(s["players"]) + len(s["picks"]) > args.max_assets
               for s in t["sides"]):
            continue                     # dispersal/roster swap, not a trade
        window.append(t)

    # every league actually being scored gets a definite class NOW: the crawl
    # map answers what it can, and the remainder is one /league/<id> call each
    need = sorted({str(t["lid"]) for t in window if t.get("lid")} - set(tep_map))
    n_fetched = 0
    if need and not args.no_fetch:
        n_fetched, n_dead = fetch_tep_classes(need[:args.max_fetch], tep_map, tep_cache)
        print(f"TE premium: resolved {n_fetched} of {len(need)} unmapped leagues "
              f"({n_dead} no longer exist; cap {args.max_fetch}); "
              f"cache now {len(tep_cache)}")
        if n_fetched:
            write_json(DATA / "tep_map.json", tep_cache, separators=(",", ":"))

    # pid -> list of (delta, price_paid, face)
    ledger = defaultdict(list)
    # pid -> every window trade he was part of, for the player page's
    # "recent trades" section (see write_recent). Keyed by appearance, not by
    # centerpiece: a throw-in is still a trade he was in.
    recent = defaultdict(list)
    n_scored = 0
    for t in window:
        cls = tep_map.get(str(t.get("lid") or ""), "")
        a, b = (side_assets(s, cls) for s in t["sides"])
        # package value: face KTC with the consolidation adjustment on the
        # lesser assets — a 1-for-1 is pure face numbers on both sides
        va, vb = pkg_value([x[2] for x in a]), pkg_value([x[2] for x in b])
        if not a or not b or (va == 0 and vb == 0):
            continue
        scored = False
        # what each side's centerpiece fetched, by pid — recorded on the
        # per-player trade rows below so a row can say "paid" only where the
        # movers maths defines it
        paid_by = {}
        for mine, my_total, their_total in ((a, va, vb), (b, vb, va)):
            kind, key, v = max(mine, key=lambda x: x[2])   # centerpiece by face
            if kind != "player" or v <= 0:
                continue                     # pick-centerpiece side: no mover
            # v is the package's best asset, so it sits in my_total at face —
            # paid nets out the (weighted) throw-ins that rode along with him
            paid = their_total - (my_total - v)
            ledger[key].append({"delta": their_total - my_total,
                                "paid": paid, "face": v})
            paid_by[key] = paid
            scored = True
        n_scored += scored
        # the trade, once per player in it, with his side marked. Compact on
        # purpose — a window is ~16k trades and every player in one gets a
        # copy — and FAAB rides along as a labelled zero so the row says
        # everything that moved. Sides are indexed so the client can name the
        # player's side without matching pids.
        row_sides = [[[KIND_CODE[k], key, round(v)] for k, key, v in side] for side in (a, b)]
        for fa, side in zip(row_sides, t["sides"]):
            if side.get("faab"):
                fa.append(["f", f"${side['faab']} FAAB", 0])
        ts = round(trade_ts(t["tid"]))
        for si, side in enumerate((a, b)):
            for kind, key, v in side:
                if kind != "player":
                    continue
                rec = {"t": ts, "s": si, "a": row_sides[0], "b": row_sides[1]}
                if cls:
                    rec["c"] = cls
                if key in paid_by:
                    rec["paid"] = round(paid_by[key])
                    rec["face"] = round(v)
                recent[key].append(rec)

    # the qualification bar scales with volume: on a thin window 3 trades is
    # all the signal there is, on 10k+ trades three appearances is noise
    min_n = args.min_n or max(3, round(0.08 * n_scored ** 0.5))

    rows = []
    for pid, recs in ledger.items():
        if len(recs) < min_n:
            continue
        # the player's own worth: face KTC, never deflated — the board must
        # read against KeepTradeCut's published number. Averaged because his
        # face differs by each trade's TE-premium class.
        v = sum(r["face"] for r in recs) / len(recs)
        if v < args.min_value:
            continue                 # throw-in tier: churn, not a market read
        avg_delta = sum(r["delta"] for r in recs) / len(recs)
        meta = players_meta.get(pid) or {}
        rows.append({
            "pid": pid,
            "name": (f"{meta.get('first_name', '')} {meta.get('last_name', '')}".strip()
                     or f"#{pid}"),
            "pos": meta.get("position"), "team": meta.get("team"),
            "n": len(recs), "value": round(v),
            "avg_paid": round(sum(r["paid"] for r in recs) / len(recs)),
            "avg_delta": round(avg_delta),
            "avg_pct": round(100 * avg_delta / v, 1) if v else None,
        })

    rows.sort(key=lambda r: -(r["avg_pct"] if r["avg_pct"] is not None else 0))
    over = [r for r in rows if r["avg_delta"] > 0][:args.top]
    under = sorted((r for r in rows if r["avg_delta"] < 0),
                   key=lambda r: r["avg_pct"] or 0)[:args.top]

    out = {"meta": {"generated": datetime.date.today().isoformat(),
                    "as_of": datetime.datetime.fromtimestamp(
                        as_of, datetime.timezone.utc).replace(tzinfo=None).isoformat() + "Z",
                    "window_days": args.window_days, "min_n": min_n,
                    "min_value": args.min_value,
                    "attribution": "centerpiece", "max_assets": args.max_assets,
                    "unit": "face KTC points, TE-premium-matched per league; packages carry the market lens's consolidation adjustment on non-centerpiece assets",
                    "tep_leagues_known": len(tep_map), "tep_fetched": n_fetched,
                    "leagues": corpus.get("leagues"),
                    "trades_in_window": n_window, "trades_scored": n_scored,
                    "players_qualified": len(rows)},
           "overpaid": over, "underpaid": under}
    write_json(args.out, out, separators=(",", ":"))
    print(f"wrote {args.out} — window {args.window_days}d ending "
          f"{out['meta']['as_of'][:10]}, {n_window} trades, {n_scored} scored, "
          f"{len(rows)} players ≥{min_n} trades & ≥{args.min_value} value, "
          f"{len(over)} overpaid / {len(under)} underpaid listed")

    if args.recent_dir:
        n_players = write_recent(
            Path(args.recent_dir), recent, ledger, players_meta,
            {"generated": out["meta"]["generated"], "as_of": out["meta"]["as_of"],
             "window_days": args.window_days, "unit": out["meta"]["unit"],
             "buckets": RECENT_BUCKETS, "per_player_max": args.recent_max},
            args.recent_max)
        print(f"wrote {args.recent_dir}/<0..{RECENT_BUCKETS - 1}>.json — "
              f"{n_players} players with a trade in the window")


if __name__ == "__main__":
    main()
