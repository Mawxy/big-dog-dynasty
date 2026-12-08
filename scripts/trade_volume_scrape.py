#!/usr/bin/env python3
"""
trade_volume_scrape.py — ONE-TIME scrape: how many trades does a league make a
year, by league and by league age (year 1, year 2, year 3, ...)?

Not part of any workflow and not scheduled. Run it by hand, read the report,
done. It is safe to stop (Ctrl-C, --max-minutes, a rate limit) and run again:
every league-season already read is kept in the state dir and skipped.

WHAT IT READS
  data/crawl_leagues.json "leagues" — the leagues the signals crawl counts.
  A Sleeper league_id is ONE SEASON, so for each of those the script follows
  previous_league_id back to the founding season and reads every season on the
  way. Per league-season that is 1 /league call plus one
  /league/<id>/transactions/<leg> call for each of the 18 legs, counting
  type == "trade" and status == "complete", deduped by transaction_id — the
  same test mode_trades uses.

WHAT A "YEAR" IS
  A league-season is one league_id: from the day the commissioner creates or
  renews the league to the day he renews it again. So "2024" holds the 2024
  offseason, the 2024 season and whatever was traded in early 2025 before the
  rollover. Sleeper files everything before kickoff under leg 1.
    chain_year  position in the chain, founding season = 1.
    dyn_year    the same count started at the first DYNASTY season of the chain
                (settings.type 2), so a league that ran redraft for two years
                and then converted has its conversion year as dyn_year 1.
                Blank for a non-dynasty season.
  Both are blank when the chain does not reach a founding season (a predecessor
  Sleeper no longer serves): the age of that league cannot be known.

COST
  About 19 calls per league-season. The full list is ~85,000 leagues and a
  chain averages roughly three seasons, so the whole thing is on the order of
  five million calls: several days at the default 600 calls a minute. Use
  --sample N for a deterministic N-league subset (a few thousand is plenty for
  the by-year averages), and raise it later if wanted — a bigger sample
  contains the smaller one, so nothing is re-read.

OUTPUT (scratch/trade_volume/, gitignored)
  league_seasons.csv   one row per league-season
  leagues_wide.csv     one row per league, trades in y1..y8+ across
                       (chain_year, so y1 is the founding season)
  summary.md           the by-year and by-season tables
  and data/trade_volume.json, the small file the site's Insights > Trade tab
  reads (--site-out; pass an empty string to skip it). It is committed by hand,
  like the run itself: no workflow stages it.

  python scripts/trade_volume_scrape.py --sample 3000
  python scripts/trade_volume_scrape.py --report-only

Standard library only.
"""
import argparse, csv, datetime, hashlib, itertools, json, queue, statistics, sys, threading, time
from collections import defaultdict
from pathlib import Path

import sleeper_http
from crawl_schema import LEAGUE_YEAR_CAP
from ioutil import atomic_write, write_json

ROOT = Path(__file__).resolve().parent.parent
LEGS = 18
CHECKPOINT_SECS = 60
TYPES = {0: "redraft", 1: "keeper", 2: "dynasty"}


# ------------------------------------------------------------------ pacing ---
class Pacer:
    """One call rate for every thread. sleeper_http.get fires on_request once
    per ATTEMPT, so a retry waits its turn like any other call."""

    def __init__(self, per_minute):
        self.gap = 60.0 / per_minute
        self.next = 0.0
        self.calls = 0
        self.lock = threading.Lock()

    def __call__(self):
        with self.lock:
            now = time.monotonic()
            at = max(now, self.next)
            self.next = at + self.gap
            self.calls += 1
        if at > now:
            time.sleep(at - now)


def order_key(lid):
    """Stable pseudo-random order, so --sample N is the same N every run and a
    larger sample contains the smaller one. md5 for the reason shard_of gives:
    Snowflake ids are not uniform in their low bits."""
    return hashlib.md5(str(lid).encode()).hexdigest()


def prev_of(lg):
    p = lg.get("previous_league_id")
    return str(p) if p and str(p) != "0" else None


# ----------------------------------------------------------------- harvest ---
def read_season(lid, get):
    """One league-season -> its row, or None when Sleeper has no such league."""
    lg = get(f"/league/{lid}")
    if not lg:
        return None
    try:
        season = int(lg.get("season") or 0)
    except (TypeError, ValueError):
        season = 0
    # "offseason" = made before 1 September of the league's own season. Kickoff
    # moves by a few days a year; this is a split for reading, not for pricing.
    cut = (datetime.datetime(season, 9, 1, tzinfo=datetime.timezone.utc).timestamp() * 1000
           if season else 0)
    seen, legs, off = set(), [0] * LEGS, 0
    for leg in range(1, LEGS + 1):
        for tx in (get(f"/league/{lid}/transactions/{leg}") or []):
            if tx.get("type") != "trade" or tx.get("status") != "complete":
                continue
            tid = tx.get("transaction_id")
            if not tid or tid in seen:
                continue
            seen.add(tid)
            legs[leg - 1] += 1
            ts = tx.get("status_updated") or tx.get("created") or 0
            if cut and ts and ts < cut:
                off += 1
    return {"season": season, "prev": prev_of(lg), "status": lg.get("status"),
            "type": (lg.get("settings") or {}).get("type"),
            "teams": lg.get("total_rosters"), "name": lg.get("name") or "",
            "trades": len(seen), "off": off, "legs": legs}


def scrape(args, seasons, missing):
    """Work the queue of league-season ids. A season's predecessor joins the
    queue when the season is read, so a run cut short resumes mid-chain.

    PREDECESSORS GO TO THE FRONT. First in, first out read every listed league
    (all of them the current, unfinished season) before a single earlier
    season, so a run stopped part way held no completed season at all and its
    report was empty where it mattered. Chains now finish as the run goes and
    --report-only is worth reading at any point."""
    listed = json.loads((ROOT / args.leagues).read_text(encoding="utf-8")).get("leagues", [])
    listed = sorted({str(x) for x in listed}, key=order_key)
    picked = listed[:args.sample] if args.sample else listed
    # resume: everything asked for, plus every predecessor a kept row points at
    want = set(picked) | {r["prev"] for r in seasons.values() if r.get("prev")}
    todo = [lid for lid in sorted(want, key=order_key)
            if lid not in seasons and lid not in missing]
    print(f"[trade-volume] {len(picked)} of {len(listed)} listed leagues; "
          f"{len(seasons)} league-seasons already read, {len(todo)} queued "
          f"(predecessors join as they are found)", file=sys.stderr, flush=True)
    if not todo:
        return

    pace = Pacer(args.rate)
    get = lambda path: sleeper_http.get(path, delay=0, retry=sleeper_http.NARROW,
                                        on_request=pace)
    q = queue.PriorityQueue()            # (0 predecessor | 1 listed, arrival, id)
    seq = itertools.count()
    listed_ids = set(picked)
    queued = set(todo)
    for lid in todo:
        q.put((1 if lid in listed_ids else 0, next(seq), lid))
    lock, stop = threading.Lock(), threading.Event()
    halted, skipped = [], [0]

    def worker():
        while not stop.is_set():
            try:
                lid = q.get(timeout=0.5)[2]
            except queue.Empty:
                continue
            try:
                row = read_season(lid, get)
                with lock:
                    if row is None:
                        missing.add(lid)
                    else:
                        seasons[lid] = row
                        p = row["prev"]
                        if p and p not in queued and p not in seasons and p not in missing:
                            queued.add(p)
                            q.put((0, next(seq), p))
            except RuntimeError as e:        # rate-limited out: keep what we have
                halted.append(str(e))
                stop.set()
            except Exception as e:           # not recorded, so the next run retries it
                skipped[0] += 1
                print(f"  skip {lid}: {e}", file=sys.stderr, flush=True)
            finally:
                q.task_done()

    threads = [threading.Thread(target=worker, daemon=True) for _ in range(args.workers)]
    for t in threads:
        t.start()
    t0 = time.time()
    deadline = t0 + args.max_minutes * 60 if args.max_minutes else None
    last_log = last_save = t0
    try:
        while q.unfinished_tasks and not stop.is_set():
            time.sleep(0.5)
            now = time.time()
            if deadline and now >= deadline:
                print("[trade-volume] --max-minutes reached", file=sys.stderr, flush=True)
                break
            if now - last_log >= args.log_every:
                el = int(now - t0)
                print(f"[{el // 60:02d}:{el % 60:02d}] league-seasons {len(seasons)} | "
                      f"queued {q.qsize()} | missing {len(missing)} | {pace.calls} calls "
                      f"({pace.calls / max(now - t0, 1e-9):.1f}/s)",
                      file=sys.stderr, flush=True)
                last_log = now
            if now - last_save >= CHECKPOINT_SECS:
                save_state(args, seasons, missing, lock)
                last_save = now
    except KeyboardInterrupt:
        print("[trade-volume] interrupted, saving", file=sys.stderr, flush=True)
    stop.set()
    for t in threads:
        t.join(timeout=90)
    save_state(args, seasons, missing, lock)
    left = q.qsize()
    if halted:
        print(f"[trade-volume] stopped early: {halted[0]}", file=sys.stderr, flush=True)
    print(f"[trade-volume] {len(seasons)} league-seasons read, {left} still queued, "
          f"{skipped[0]} skipped on errors, {pace.calls} calls"
          + ("" if not (left or skipped[0]) else " — run again to finish"),
          file=sys.stderr, flush=True)


# ------------------------------------------------------------------- state ---
def load_state(args):
    sd = ROOT / args.state
    f = sd / "seasons.json"
    seasons = json.loads(f.read_text(encoding="utf-8")) if f.exists() else {}
    m = sd / "missing.json"
    missing = set(json.loads(m.read_text(encoding="utf-8"))) if m.exists() else set()
    return seasons, missing


def save_state(args, seasons, missing, lock=None):
    sd = ROOT / args.state
    if lock:
        with lock:
            snap, miss = dict(seasons), sorted(missing)
    else:
        snap, miss = dict(seasons), sorted(missing)
    write_json(sd / "seasons.json", snap, separators=(",", ":"))
    write_json(sd / "missing.json", miss)


# ------------------------------------------------------------------ report ---
def lineage(seasons):
    """league_id -> (founding_id, chain_year, dyn_year, rooted).

    Built from the prev pointers rather than from the walk, so it comes out the
    same whatever order the queue happened to run in, and a league that forked
    (two renewals off one predecessor) is two leaves sharing their early years
    — each league-season still appears once in league_seasons.csv."""
    out = {}
    for start in seasons:
        path, node = [], start
        while node in seasons and node not in out and node not in path:
            path.append(node)
            node = seasons[node]["prev"]
        if node in out:                              # joined a chain already done
            founding, year, dyn, rooted = out[node]
        elif node is None:                           # reached a founding season
            founding, year, dyn, rooted = None, 0, 0, True
        else:                                        # predecessor unread or gone
            founding, year, dyn, rooted = None, 0, 0, False
        for lid in reversed(path):
            founding = founding or lid
            year += 1
            is_dyn = seasons[lid].get("type") == 2
            dyn = dyn + 1 if (dyn or is_dyn) else 0
            out[lid] = (founding, year, dyn, rooted)
    return out


def bucket(year):
    return f"{LEAGUE_YEAR_CAP}+" if year >= LEAGUE_YEAR_CAP else str(year)


def pct(vals, p):
    """Nearest-rank percentile of a sorted list."""
    return vals[min(len(vals) - 1, max(0, int(round(p * (len(vals) - 1)))))]


def stat_row(label, rows):
    t = sorted(r["trades"] for r in rows)
    per_team = [r["trades"] / r["teams"] for r in rows if r.get("teams")]
    off = sum(r["off"] for r in rows)
    tot = sum(t)
    return (f"| {label} | {len(t):,} | {statistics.fmean(t):.1f} | {pct(t, .5)} | "
            f"{pct(t, .1)} | {pct(t, .25)} | {pct(t, .75)} | {pct(t, .9)} | "
            f"{100 * sum(1 for x in t if x == 0) / len(t):.0f}% | "
            f"{statistics.fmean(per_team) if per_team else 0:.2f} | "
            f"{100 * off / tot if tot else 0:.0f}% |")


HEAD = ("| {0} | league-seasons | mean | median | p10 | p25 | p75 | p90 | no trades | "
        "per team | before Sept 1 |\n|---|---|---|---|---|---|---|---|---|---|---|")


def report(args, seasons, missing):
    out = ROOT / args.out
    out.mkdir(parents=True, exist_ok=True)
    line = lineage(seasons)
    current = max((r["season"] for r in seasons.values()), default=0)

    rows = []
    for lid, r in seasons.items():
        founding, year, dyn, rooted = line[lid]
        rows.append(dict(r, lid=lid, founding=founding, year=year, dyn=dyn, rooted=rooted))
    rows.sort(key=lambda r: (r["founding"], r["season"], r["lid"]))

    with open(out / "league_seasons.csv", "w", newline="", encoding="utf-8") as f:
        w = csv.writer(f)
        w.writerow(["founding_id", "league_id", "name", "season", "chain_year", "dyn_year",
                    "rooted", "type", "status", "teams", "trades", "offseason_trades",
                    "inseason_trades", "trades_per_team"] + [f"leg{i}" for i in range(1, LEGS + 1)])
        for r in rows:
            w.writerow([r["founding"], r["lid"], r["name"], r["season"],
                        r["year"] if r["rooted"] else "",
                        r["dyn"] if r["rooted"] and r["type"] == 2 else "",
                        int(r["rooted"]), TYPES.get(r["type"], r["type"]), r["status"],
                        r["teams"], r["trades"], r["off"], r["trades"] - r["off"],
                        f"{r['trades'] / r['teams']:.2f}" if r.get("teams") else ""] + r["legs"])

    # one row per league: the newest season of each chain, its history across
    has_child = {r["prev"] for r in seasons.values() if r["prev"]}
    cap = LEAGUE_YEAR_CAP
    with open(out / "leagues_wide.csv", "w", newline="", encoding="utf-8") as f:
        w = csv.writer(f)
        w.writerow(["league_id", "founding_id", "name", "type", "rooted", "first_season",
                    "latest_season", "seasons_read", "total_trades", "trades_per_season"]
                   + [f"y{i}" for i in range(1, cap)] + [f"y{cap}+"])
        leaves = sorted((lid for lid in seasons if lid not in has_child),
                        key=lambda x: (line[x][0], x))
        for leaf in leaves:
            chain, node = [], leaf
            while node in seasons and node not in chain:
                chain.append(node)
                node = seasons[node]["prev"]
            chain.reverse()
            rooted = line[leaf][3]
            cols = [""] * cap
            if rooted:                                # ages are only known when rooted
                for i, lid in enumerate(chain):
                    k = min(i, cap - 1)
                    cols[k] = (cols[k] or 0) + seasons[lid]["trades"]
            total = sum(seasons[lid]["trades"] for lid in chain)
            lf = seasons[leaf]
            w.writerow([leaf, line[leaf][0], lf["name"], TYPES.get(lf["type"], lf["type"]),
                        int(rooted), seasons[chain[0]]["season"], lf["season"], len(chain),
                        total, f"{total / len(chain):.1f}"] + cols)

    dyn = [r for r in rows if r["type"] == 2]
    done = [r for r in dyn if r["status"] == "complete"]
    aged = [r for r in done if r["rooted"]]
    live = [r for r in dyn if r["season"] == current and r["status"] != "complete"]
    stale = [r for r in dyn if r["status"] != "complete" and r["season"] != current]
    md = [f"# Trades per league-year — {datetime.date.today().isoformat()}", "",
          f"{len(seasons):,} league-seasons read across {len(leaves):,} leagues; "
          f"{len(dyn):,} are dynasty seasons. {len(missing):,} league ids returned nothing.",
          "",
          "A league-season is one Sleeper league_id (renewal to renewal). Counts are "
          "completed trades. \"per team\" is trades divided by the league's roster count. "
          "\"before Sept 1\" is the share of those trades made before 1 September of the "
          "season.", ""]

    def table(title, note, first, groups):
        md.extend([f"## {title}", "", note, ""])
        if not groups:
            md.extend(["No rows yet.", ""])
            return
        md.append(HEAD.format(first))
        md.extend(stat_row(label, g) for label, g in groups)
        md.append("")

    by = defaultdict(list)
    for r in aged:
        by[min(r["dyn"], cap)].append(r)
    table("By league age", "Completed dynasty seasons of leagues whose chain reaches its "
          "founding season. Year 1 is the first dynasty season.", "league year",
          [(bucket(y), by[y]) for y in sorted(by)] + ([("all", aged)] if aged else []))

    # LEAGUE AGE AGAINST THE REAL SEASON (Max, 2026-12-07). Age alone pools a
    # 2022 startup's year 1 with a 2025 startup's; the grid keeps them apart.
    # Down a column compares ages inside one season, along a diagonal follows
    # one founding class. The open season is in the grid, starred, because a
    # class founded this year has no other column.
    open_aged = [r for r in live if r["rooted"]]
    cells = defaultdict(list)
    for r in aged + open_aged:
        cells[(min(r["dyn"], cap), r["season"])].append(r["trades"])
    if cells:
        ages = sorted({y for y, _ in cells})
        ssns = sorted({s for _, s in cells})
        star = {r["season"] for r in open_aged}
        head = ("| league year | " + " | ".join(f"{s}{'*' if s in star else ''}" for s in ssns)
                + " |\n|---|" + "---|" * len(ssns))
        note = ("Rows are league age, columns are the real season. Read down a column to "
                "compare ages within one season, along a diagonal to follow one founding "
                "class." + (" * season still open, so its counts are partial." if star else ""))
        for title, cell in (
                ("mean trades (league-seasons)",
                 lambda v: f"{statistics.fmean(v):.1f} ({len(v):,})"),
                ("median trades", lambda v: str(pct(sorted(v), .5)))):
            md.extend([f"## League age by season: {title}", "", note, "", head])
            md.extend(f"| {bucket(y)} | "
                      + " | ".join(cell(cells[(y, s)]) if (y, s) in cells else "" for s in ssns)
                      + " |" for y in ages)
            md.append("")

    by = defaultdict(list)
    for r in done:
        by[r["season"]].append(r)
    table("By season", "Completed dynasty seasons, whatever the league's age.", "season",
          [(str(s), by[s]) for s in sorted(by)])

    by = defaultdict(list)
    for r in aged:
        by[(r["season"], min(r["dyn"], cap))].append(r)
    table("By season and league age", "The same rows as the first table, split by season, "
          "so a busy calendar year is not mistaken for an age effect.", "season · year",
          [(f"{s} · y{bucket(y)}", by[(s, y)]) for s, y in sorted(by)])

    by = defaultdict(list)
    for r in live:
        if r["rooted"]:
            by[min(r["dyn"], cap)].append(r)
    table(f"{current} so far (season not finished)", "Not comparable with the tables above: "
          "these league-seasons are still open.", "league year",
          [(bucket(y), by[y]) for y in sorted(by)] + ([("all, any chain", live)] if live else []))

    md.extend(["## Left out of the age tables", "",
               f"- {len(done) - len(aged):,} completed dynasty seasons whose chain does not "
               "reach a founding season (age unknown; they are in the by-season table).",
               f"- {len(stale):,} dynasty seasons from before {current} that never reached "
               "\"complete\" (abandoned or never played).",
               f"- {len(rows) - len(dyn):,} non-dynasty seasons (redraft or keeper years "
               "earlier in a chain).", ""])
    atomic_write(out / "summary.md", "\n".join(md))
    if args.site_out and done:
        reg = ROOT / args.leagues
        n_listed = len(json.loads(reg.read_text(encoding="utf-8")).get("leagues", [])) if reg.exists() else 0
        site_file(args, seasons, rows, current, n_listed, min(args.sample or n_listed, n_listed))
    print(f"[trade-volume] wrote {out / 'summary.md'}, league_seasons.csv ({len(rows)} rows), "
          f"leagues_wide.csv ({len(leaves)} rows)", file=sys.stderr, flush=True)


# -------------------------------------------------------------- site file ---
SITE_CAP = 120            # histogram cap: the last bin is "120 or more"
SITE_MIN_CELL = 20        # a (founding class, season) cell thinner than this is not published


def _hist(vals):
    h = [0] * (SITE_CAP + 1)
    for v in vals:
        h[min(v, SITE_CAP)] += 1
    return h


def _box(vals):
    v = sorted(vals)
    return {"n": len(v), "mean": round(statistics.fmean(v), 3), "median": statistics.median(v),
            "p25": pct(v, .25), "p75": pct(v, .75)}


def _ranks(v):
    order = sorted(range(len(v)), key=lambda i: v[i])
    rk, i = [0.0] * len(v), 0
    while i < len(order):
        j = i
        while j + 1 < len(order) and v[order[j + 1]] == v[order[i]]:
            j += 1
        for k in range(i, j + 1):
            rk[order[k]] = (i + j) / 2
        i = j + 1
    return rk


def _corr(a, b):
    ma, mb = statistics.fmean(a), statistics.fmean(b)
    den = (sum((x - ma) ** 2 for x in a) * sum((y - mb) ** 2 for y in b)) ** .5
    return sum((x - ma) * (y - mb) for x, y in zip(a, b)) / den if den else 0.0


def site_file(args, seasons, rows, current, listed, picked):
    """data/trade_volume.json — what Insights > Trade draws. Everything the
    page states is a number in this file, so re-running the scrape and
    --report-only is the whole update. The home league's own counts are NOT in
    here: the page reads them from that league's trades.json and ranks them
    against these histograms, up to `asof_ms` for the open season."""
    dyn = [r for r in rows if r["type"] == 2]
    done = [r for r in dyn if r["status"] == "complete"]
    # the open season: only leagues actually playing it
    live = [r for r in dyn if r["season"] == current and r["status"] in ("in_season", "post_season")]
    pool = done + live
    state = ROOT / args.state / "seasons.json"
    out = {"meta": {
        "generated": datetime.date.today().isoformat(),
        "asof_ms": int(state.stat().st_mtime * 1000) if state.exists() else 0,
        "listed": listed, "sample": picked,
        "leagues": sum(1 for r in rows if r["season"] == current),
        "league_seasons": len(rows), "trades": sum(r["trades"] for r in rows),
        "open_season": current if live else None, "cap": SITE_CAP}}
    t = sorted(r["trades"] for r in done)
    top = max(done, key=lambda r: r["trades"])
    out["overall"] = dict(_box(t), per_team=round(statistics.fmean(
        r["trades"] / r["teams"] for r in done if r.get("teams")), 3),
        off_share=round(sum(r["off"] for r in done) / max(1, sum(t)), 4),
        zero=sum(1 for x in t if x == 0), ge50=sum(1 for x in t if x >= 50),
        ge100=sum(1 for x in t if x >= 100), max=top["trades"], max_season=top["season"])

    out["seasons"] = []
    for y in sorted({r["season"] for r in pool}):
        v = [r for r in pool if r["season"] == y]
        tv = [r["trades"] for r in v]
        out["seasons"].append(dict(
            _box(tv), season=y, open=any(r["status"] != "complete" for r in v),
            u10=round(sum(1 for x in tv if x < 10) / len(tv), 4),
            ge50=round(sum(1 for x in tv if x >= 50) / len(tv), 4), hist=_hist(tv),
            # the same cut-off for every year, so an open season compares
            t12_median=statistics.median(sum(r["legs"][:12]) for r in v),
            leg1_mean=round(statistics.fmean(r["legs"][0] for r in v), 2),
            ins_mean=round(statistics.fmean(sum(r["legs"][1:12]) for r in v), 2)))

    # age, with the calendar taken out: each season divided by its own median
    smed = {y: statistics.median(r["trades"] for r in done if r["season"] == y)
            for y in {r["season"] for r in done}}
    ages = defaultdict(lambda: ([], []))
    for r in done:
        if r["rooted"] and r["dyn"]:
            raw, idx = ages[min(r["dyn"], 7)]
            raw.append(r["trades"])
            if smed[r["season"]]:
                idx.append(r["trades"] / smed[r["season"]])
    out["ages"] = [{"year": k, "n": len(raw), "median": statistics.median(raw),
                    "index": round(statistics.median(idx), 3)}
                   for k, (raw, idx) in sorted(ages.items())]

    cells = defaultdict(list)
    for r in pool:
        if r["rooted"] and r["dyn"]:
            cells[(r["season"] - r["dyn"] + 1, r["season"], r["dyn"])].append(r["trades"])
    out["cells"] = [dict(_box(v), founded=f, season=y, year=k, hist=_hist(v))
                    for (f, y, k), v in sorted(cells.items()) if len(v) >= SITE_MIN_CELL]

    n = len(done)
    out["timing"] = {"n": n, "off": round(sum(r["off"] for r in done) / n, 3),
                     "legs": [round(sum(r["legs"][i] for r in done) / n, 3) for i in range(LEGS)]}

    # does last year's volume predict this year's? quartiles are within season
    byid = {r["lid"]: r for r in rows}
    qv = {y: sorted(r["trades"] for r in done if r["season"] == y) for y in smed}

    def quart(r):
        v = qv[r["season"]]
        below = sum(1 for a in v if a < r["trades"]) + .5 * sum(1 for a in v if a == r["trades"])
        return min(3, int(4 * below / len(v)))
    pairs = [(byid[r["prev"]], r) for r in done
             if r["prev"] in byid and byid[r["prev"]]["status"] == "complete"
             and byid[r["prev"]]["type"] == 2]
    T = [[0] * 4 for _ in range(4)]
    for a, b in pairs:
        T[quart(a)][quart(b)] += 1
    share = lambda i, j: round(T[i][j] / max(1, sum(T[i])), 4)
    out["persist"] = {"n": len(pairs),
                      "spearman": round(_corr(_ranks([a["trades"] for a, _ in pairs]),
                                              _ranks([b["trades"] for _, b in pairs])), 3) if pairs else None,
                      "top_stay": share(3, 3), "bottom_stay": share(0, 0), "top_to_bottom": share(3, 0)}

    d = sorted(t, reverse=True)
    tot = max(1, sum(d))
    out["conc"] = {"top10": round(sum(d[:len(d) // 10]) / tot, 4),
                   "top25": round(sum(d[:len(d) // 4]) / tot, 4),
                   "bottom50": round(sum(d[len(d) // 2:]) / tot, 4)}
    fc = defaultdict(int)
    for r in rows:
        if r["season"] == current and r["type"] == 2 and r["rooted"] and r["dyn"]:
            fc[current - r["dyn"] + 1] += 1
    out["founded"] = sorted(fc.items())
    write_json(ROOT / args.site_out, out, separators=(",", ":"))
    print(f"[trade-volume] wrote {ROOT / args.site_out}", file=sys.stderr, flush=True)


def main():
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("--leagues", default="data/crawl_leagues.json")
    ap.add_argument("--state", default=".crawl-state/trade_volume")
    ap.add_argument("--out", default="scratch/trade_volume")
    ap.add_argument("--sample", type=int, default=0,
                    help="read only N of the listed leagues (0 = all); deterministic")
    ap.add_argument("--rate", type=float, default=600,
                    help="calls per minute across all threads (Sleeper's cap is ~1000)")
    ap.add_argument("--workers", type=int, default=8)
    ap.add_argument("--max-minutes", type=float, default=0, help="self-stop budget (0 = none)")
    ap.add_argument("--log-every", type=float, default=15.0)
    ap.add_argument("--site-out", default="data/trade_volume.json",
                    help="the file Insights > Trade reads ('' = do not write it)")
    ap.add_argument("--report-only", action="store_true",
                    help="rebuild the report from saved state, no API calls")
    args = ap.parse_args()
    seasons, missing = load_state(args)
    if not args.report_only:
        scrape(args, seasons, missing)
    if not seasons:
        sys.exit("[trade-volume] nothing read yet, no report written")
    report(args, seasons, missing)


if __name__ == "__main__":
    main()
