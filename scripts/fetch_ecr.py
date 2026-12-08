#!/usr/bin/env python3
"""
fetch_ecr.py — FantasyPros Expert Consensus Rankings -> data/ecr.json.

  python scripts/fetch_ecr.py                        # ppr-superflex + ROS QB/RB/WR/TE
  python scripts/fetch_ecr.py --formats ppr-superflex ppr standard
  python scripts/fetch_ecr.py --probe                # report, write nothing

ECR is an ORDINAL ranking, not a value: rank, best, worst, average, stdev,
tier. It cannot be averaged into blend_values.py as-is — a rank has to be
mapped to a value scale first. Its use is as an independent opinion signal:
KTC and FantasyCalc are market prices, ECR is what analysts think, and the two
disagreeing is itself information.

Note these are REDRAFT rankings, so they price win-now. Against a dynasty
market they will sit young players lower and proven veterans higher, and that
gap is roughly "how much of this price is the future". Don't read it as a
dynasty valuation.

Output is GLOBAL (data/ecr.json), not league-scoped: like values.json it is a
property of the format, not of Big Dog. Formats are chosen to match the league
(PPR, superflex) but any league on those settings would use the same numbers.

ROBOTS: fantasypros.com/robots.txt allows /nfl/rankings/ with Crawl-delay: 5
and disallows /api/, /json/, /xml/, /ajax/. This only requests /nfl/rankings/
pages and sleeps the full delay between them. The rankings are embedded in the
page as an `ecrData` payload, so no disallowed endpoint is ever touched.
"""
import argparse, json, re, sys, time, urllib.request
from pathlib import Path

from ioutil import atomic_write, read_json_optional
from leaguepaths import DataDir
from fetch_values import name_index, norm    # same name->sleeper-id matching

ROOT = Path(__file__).resolve().parent.parent
DATA = DataDir(ROOT / "data")
UA = {"User-Agent": "Mozilla/5.0 (BigDogDynasty league site; contact via GitHub)"}
CRAWL_DELAY = 5
BASE = "https://www.fantasypros.com/nfl/rankings/"

# FantasyPros uses the name people say; Sleeper uses the name on the birth
# certificate. Keyed by normalized FP name -> normalized Sleeper name.
ALIASES = {
    "hollywoodbrown": "marquisebrown",
    "bamknight": "zonovanknight",
}

# Only `ppr-superflex` is verified against the live site. The others follow
# FantasyPros' naming and are checked at runtime — a wrong slug silently
# redirects to the standard cheat sheet, which is why verify() exists.
FORMATS = {
    "ppr-superflex":  ("ppr-superflex-cheatsheets.php", "PPR"),
    "half-superflex": ("half-point-ppr-superflex-cheatsheets.php", "HALF"),
    "superflex":      ("superflex-cheatsheets.php", "STD"),
    "ppr":            ("ppr-cheatsheets.php", "PPR"),
    "half":           ("half-point-ppr-cheatsheets.php", "HALF"),
    "standard":       ("consensus-cheatsheets.php", "STD"),
    # REST OF SEASON, BY POSITION (Max, 2026-10-14). FantasyPros publishes no
    # superflex ROS ranking — ros-ppr-superflex.php and ros-superflex.php both
    # land on the 1QB overall page — and the superflex cheat sheet above stays
    # frozen on the preseason draft ranks all season. Position pages sidestep
    # the format question: contender_index.py maps each one onto that
    # position's own WAR curve, and WAR already prices a QB for superflex.
    # QB has no PPR page; its scoring reads Standard, which a QB doesn't feel.
    "ros-qb":         ("ros-qb.php", "STD"),
    "ros-rb":         ("ros-ppr-rb.php", "PPR"),
    "ros-wr":         ("ros-ppr-wr.php", "PPR"),
    "ros-te":         ("ros-ppr-te.php", "PPR"),
}
# the one position each ROS page ranks
ROS_POS = {"ros-qb": "QB", "ros-rb": "RB", "ros-wr": "WR", "ros-te": "TE"}
DEFAULT_FORMATS = ["ppr-superflex", *ROS_POS]
# Fewest rows a page must rank before it may replace what is on file, and the
# share of the previous count it must keep. Fresh rows strip every carrier of the
# format, so a thin or empty page would silently drop CVI to the frozen preseason
# list. Lowest seen in ecr.json's git history: ppr-superflex 500, ros-qb 41,
# ros-rb 109, ros-wr 139, ros-te 68. ros-qb really did go 64 -> 41 on 2026-10-19,
# which is why the share is a half and not something tighter.
MIN_ROWS = {"ros-qb": 20, "ros-rb": 50, "ros-wr": 60, "ros-te": 30}
MIN_ROWS_OVERALL = 300
MIN_KEEP_SHARE = 0.5


def warn(msg):
    print(f"::warning title=ECR format skipped::{msg}")


def get(url):
    req = urllib.request.Request(url, headers=UA)
    with urllib.request.urlopen(req, timeout=45) as r:
        return r.read().decode("utf-8", errors="replace"), r.geturl()


def balanced(src, start):
    """The JSON value starting at `start`, matched by depth and string-aware so
    a brace inside a player name can't end the capture early."""
    open_c = src[start]
    close_c = {"{": "}", "[": "]"}[open_c]
    depth = i = 0
    in_str = esc = False
    i = start
    while i < len(src):
        c = src[i]
        if in_str:
            if esc: esc = False
            elif c == "\\": esc = True
            elif c == '"': in_str = False
        elif c == '"': in_str = True
        elif c == open_c: depth += 1
        elif c == close_c:
            depth -= 1
            if depth == 0:
                return src[start:i + 1]
        i += 1
    return None


def payload(html):
    m = re.search(r"\becrData\b\s*=\s*([\{\[])", html)
    if not m:
        return None
    raw = balanced(html, m.start(1))
    try:
        return json.loads(raw) if raw else None
    except ValueError:
        return None


def fit(fp_team, sleeper_team):
    """How well a FantasyPros row's team supports it being this sleeper id.

    2 = both known and equal, 1 = at least one unknown, 0 = both known and
    different. FantasyPros leaves players stale at FA, so "FA" must not be read
    as "not him" — that would hand the id to the wrong twin whenever the real
    player is the one with the stale row."""
    a, b = (fp_team or "").upper(), (sleeper_team or "").upper()
    if a in ("", "FA") or b in ("", "FA"):
        return 1
    return 2 if a == b else 0


def verify(data, key, url, final_url):
    """A bad slug redirects to the standard cheat sheet rather than 404ing, so
    confirm the page we got is the format we asked for before trusting it."""
    want = FORMATS[key][1]
    got = (data.get("scoring") or "").upper()
    problems = []
    if final_url.rstrip("/") != url.rstrip("/"):
        problems.append(f"redirected to {final_url}")
    if got and want and got != want:
        problems.append(f"scoring is {got}, expected {want}")
    # There is deliberately no superflex assertion here: the payload carries no
    # superflex marker (`type` is just "Draft PPR"). FantasyPros redirects a bad
    # slug rather than 404ing, so "we asked for the superflex URL and were not
    # redirected" is the whole guarantee, and the check above is it.
    return problems


def row_problems(key, n, prev_ranked=None):
    """Why `n` rows are too few to replace this format. See MIN_ROWS."""
    floor = MIN_ROWS.get(key, MIN_ROWS_OVERALL)
    if n < floor:
        return [f"only {n} rows, floor is {floor}"]
    if prev_ranked and n < prev_ranked * MIN_KEEP_SHARE:
        return [f"only {n} rows against {prev_ranked} last time"]
    return []


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--formats", nargs="+", default=DEFAULT_FORMATS,
                    choices=sorted(FORMATS))
    ap.add_argument("--players", default=str(DATA / "players_min.json"))
    ap.add_argument("--out", default=str(DATA / "ecr.json"))
    ap.add_argument("--probe", action="store_true", help="report only, write nothing")
    args = ap.parse_args()

    players = json.loads(Path(args.players).read_text(encoding="utf-8"))
    idx = name_index(players)
    # pid -> NFL team, the only field that separates two players who share a
    # name AND a position. players_min rows are [name, pos, team].
    teams = {pid: (pl[2] or "").upper()
             for pid, pl in players.items() if isinstance(pl, list) and len(pl) > 2}

    out = {"fetched": time.strftime("%Y-%m-%d %H:%M UTC", time.gmtime()),
           "source": "FantasyPros ECR", "formats": {}, "players": {}}
    prev_fetched = None
    if not args.probe:
        # keep formats fetched previously. Absent is a first run; a file that
        # does not parse raises, because starting from {} here drops every
        # format that then fails to fetch today.
        old = read_json_optional(args.out, {})
        out["formats"] = old.get("formats", {})
        out["players"] = old.get("players", {})
        prev_fetched = old.get("fetched")

    fresh = []                                 # formats that actually returned rows
    for n, key in enumerate(args.formats):
        slug, _ = FORMATS[key]
        url = BASE + slug
        if n:
            time.sleep(CRAWL_DELAY)
        print(f"GET {url}")
        try:
            html, final = get(url)
        except Exception as e:
            print(f"  !! fetch failed: {e}")
            warn(f"{key}: fetch failed ({e}), previous rows kept")
            continue
        data = payload(html)
        if not data:
            print("  !! no ecrData payload — page structure changed")
            warn(f"{key}: no ecrData payload, previous rows kept")
            continue
        problems = verify(data, key, url, final)
        rows = data.get("players") or []
        want_pos = ROS_POS.get(key)
        if want_pos:
            # a position page that came back holding other positions is the
            # overall page under another name — drop them rather than rank a
            # WR on the QB ladder
            other = [r for r in rows
                     if (r.get("player_position_id") or "").upper() != want_pos]
            if other:
                print(f"  ~~ {len(other)} non-{want_pos} rows on a {want_pos} page, dropped")
                rows = [r for r in rows if r not in other]
        # verify()'s docstring says "before trusting it", so this is where that
        # happens: everything below strips the format's carried rows and writes
        # today's. Counted after the drop above, since those rows are not usable.
        # --probe writes nothing, so it reports and carries on to the match counts.
        problems += row_problems(key, len(rows),
                                 (out["formats"].get(key) or {}).get("ranked"))
        for p in problems:
            print(f"  ~~ {p}")
        if problems and not args.probe:
            warn(f"{key}: {'; '.join(problems)}. Previous rows kept.")
            continue
        # This format just fetched fresh rows, so every CARRIED entry for it is
        # now stale. Strip the key before writing today's: a player who fell
        # out of the consensus loses his slug — absence is real information
        # (the ECR component scores 0) — while other formats' carried entries
        # survive a single-format run untouched. Without this, setdefault()
        # unions old and new and the carrier count drifts past meta.matched.
        for rec in out["players"].values():
            rec.pop(key, None)
        matched = unmatched = 0
        posfix = 0
        misses: list[str] = []
        # Two ranked players resolving to one sleeper id means the second
        # overwrites the first — a silent wrong answer, not a missing one, so
        # it is worth more noise than an unmatched name.
        claimed: dict[str, tuple[str, str]] = {}    # pid -> (label, fp team)
        dupes: list[str] = []
        resolved: list[str] = []
        for r in rows:
            pos = (r.get("player_position_id") or "").upper()
            # norm() strips punctuation AND name suffixes, so "Marvin Harrison
            # Jr." matches Sleeper's "Marvin Harrison". name_index values are
            # (pid, preference) — the pid is the first element.
            nm = norm(r.get("player_name") or "")
            nm = ALIASES.get(nm, nm)
            hit = idx.get((nm, pos))
            if not hit:
                # The two sources disagree on position more often than on
                # identity — Kyle Juszczyk is FB to Sleeper and RB to
                # FantasyPros. Fall back to the name alone, but only when it
                # is unambiguous across positions.
                cands = [v for (n2, _p), v in idx.items() if n2 == nm]
                if len(cands) == 1:
                    hit = cands[0]
                    posfix += 1
            if not hit:
                unmatched += 1
                if unmatched <= 8:
                    misses.append(f"{r.get('player_name')} ({pos})")
                continue
            pid = hit[0]
            tm = (r.get("player_team_id") or "").upper()
            who = f"{r.get('player_name')} ({pos}, {tm or '--'})"
            prev = claimed.get(pid)
            if prev:
                # Two RANKED players, one sleeper id. Not a normalization bug:
                # FantasyPros ranks everyone, players_min only holds ids this
                # league references, so the twin genuinely isn't ours. Team is
                # the only field that separates them — but FantasyPros carries
                # stale FAs, so an UNKNOWN team is absence of evidence while a
                # known conflicting one is evidence of a different player.
                want = teams.get(pid, "")
                mine, theirs = fit(tm, want), fit(prev[1], want)
                if mine > theirs:
                    # evict: the row already counted was the other player
                    matched -= 1
                    unmatched += 1
                    resolved.append(f"{who} over {prev[0]} [sleeper: {want or '--'}]")
                elif theirs > mine:
                    unmatched += 1             # already had the better one
                    resolved.append(f"{prev[0]} over {who} [sleeper: {want or '--'}]")
                    continue
                else:
                    dupes.append(f"{prev[0]} / {who} -> {pid}"
                                 f" [sleeper: {want or '--'}]")
                    continue                   # no separation: keep the higher-ranked
            matched += 1
            claimed[pid] = (who, tm)
            out["players"].setdefault(pid, {})[key] = {
                "ecr": r.get("rank_ecr"), "posRank": r.get("pos_rank"),
                "best": r.get("rank_min"), "worst": r.get("rank_max"),
                "avg": r.get("rank_ave"), "std": r.get("rank_std"),
                "tier": r.get("tier"), "delta": r.get("player_ecr_delta"),
            }
        out["formats"][key] = {
            "scoring": data.get("scoring"), "year": data.get("year"),
            "week": data.get("week"), "type": data.get("type"),
            "experts": data.get("total_experts"),
            "updated": data.get("last_updated"),
            "ranked": len(rows), "matched": matched,
        }
        fresh.append(key)
        print(f"  {len(rows)} ranked · {matched} matched to sleeper ids · "
              f"{unmatched} unmatched ({data.get('total_experts')} experts, "
              f"updated {data.get('last_updated')})")
        if posfix:
            print(f"     {posfix} matched by name after a position disagreement")
        for d in resolved:
            print(f"     same name, split by team: kept {d}")
        for d in dupes:
            print(f"  !! ambiguous, kept the higher-ranked: {d}")
        if misses:
            print(f"     first unmatched: {', '.join(misses)}")

    if args.probe:
        print("\n--probe: nothing written")
        return
    if not out["formats"]:
        sys.exit("no formats fetched — refusing to write")
    if not fresh:
        # Every format failed and everything in `out` was carried over from the
        # previous file. Stamping today's date on it would make week-old data
        # read as fetched-just-now, which is the one thing this timestamp is
        # for. Keep the old one — each format's own `updated` is unchanged too.
        out["fetched"] = prev_fetched or out["fetched"]
        print("\n!! no format fetched — carried data kept, `fetched` left at "
              f"{out['fetched']}")
    # a player stripped from his last remaining format is an empty record
    out["players"] = {pid: rec for pid, rec in out["players"].items() if rec}
    atomic_write(args.out, json.dumps(out, separators=(",", ":")))
    print(f"\nwrote {args.out} · {len(out['players'])} players across "
          f"{len(out['formats'])} format(s)")


if __name__ == "__main__":
    main()
