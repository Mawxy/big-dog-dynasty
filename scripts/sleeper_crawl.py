#!/usr/bin/env python3
"""
sleeper_crawl.py — stateful, sharded dynasty-league crawler in three modes that
run as separate scheduled jobs (separate runner IPs = separate rate budgets, so
they parallelize past Sleeper's ~1000/min per-IP cap).

  --mode signals : the ONLY discoverer. Snowballs the user<->league graph, keeps
                   on-format (superflex/12-team) leagues, and records roster% /
                   taxi% from a rolling window of roster snapshots and start%
                   from the lineups of FINISHED weeks (see finished_week_obs).
                   Publishes data/crawl_leagues.json (the counted league IDs) as
                   the hand-off, and data/league_signals.json.
                   With --league-type redraft it crawls settings.type 0 leagues
                   instead (same format filter, its own seeds/state/outputs:
                   *_redraft.json) — win-now usage signals for CVI, free of
                   dynasty stash-rostering.
  --mode trades  : reads crawl_leagues.json, takes its SHARD of the leagues
                   (league_id % nshards == shard), pulls transactions, and
                   accumulates a deduped trade corpus. Run as a 4-way matrix.
  --mode drafts  : reads crawl_leagues.json, pulls drafts, emits ADP
                   (data/draft_signals.json).

Each mode owns a separate --state dir (persisted via the workflow's cache) and a
separate output, so the modes/shards never clobber each other. A league is
skipped until its per-mode timestamp is older than --cooldown-days, so repeated
6-hour runs reach an ever-larger, self-refreshing set of leagues.

Seeds (signals): the Big Dog Dynasty chain, 2022-2026.
"""
import argparse, csv, datetime, hashlib, re, sys, time
from collections import defaultdict, deque
from pathlib import Path

# one definition of "franchise-level season", shared with the analysis script
# rather than restated — see METHODOLOGY.md "Franchise players"
from franchise_players import ELITE_BAR, FRANCHISE_BAR, MIN_SEASONS as MIN_FRANCHISE_SEASONS
# season dirs live under data/leagues/<founding_id>/<season>/, not data/<season>
from leaguepaths import DataDir
# the corpus row layout and the lineup slots it prices — shared with
# benchmarks.py and slot_value.py so a column can only be added in one place
from crawl_schema import LEAGUE_YEAR_CAP, LINEUP_SLOTS, ROW_FIELDS, SLOT_FIELDS, tep_class, tid_ts
import crawl_guard
import sleeper_http
from names import norm_words
from ioutil import read_json_optional, write_json

ROOT =Path(__file__).resolve().parent.parent
DELAY = 0.12               # this crawler paces itself harder than the one-shot
                           # scripts: it makes six figures of calls a day
STARTUP_MIN_ROUNDS = 10
# In-season activity gate for the signals lanes (REGULAR SEASON ONLY — the
# gate never fires out of season, where long quiets are normal). Every
# transaction fires a system chat message, so last_message_time is a free
# liveness read on the /league call already being made. Thresholds are
# per-lane (Max, 2026-09-01), calibrated on his own leagues' worst-ever
# in-season quiet stretches:
#   redraft 7d  — Pineapple Pizza 2023-25 never went 6.0d without an event
#                 (median gap ~4 HOURS); filter aggressively by design
#   dynasty 14d — Big Dog's worst lull was 7.8d (2022); 14 clears it with
#                 margin while any dead league still trips it easily
# A false drop costs one rediscovery, not the league: it re-counts awake.
STALE_MSG_DAYS = {"redraft": 7, "dynasty": 14}
CHECKPOINT_EVERY = 250
PLAYERS_CACHE_V = 1        # bump when a field is added to the shared player map
# Rookie-corpus chain walk. Sleeper's /league/<id>/drafts is per league_id, and
# a league_id is ONE SEASON — so a crawl seeded from current-season leagues can
# only ever see the current rookie class. Follow previous_league_id back to
# reach older classes; stop at FIRST_CLASS, the oldest class Bridge A prices.
FIRST_CLASS = 2019
# Hop cap for that walk. It is a runaway guard only — the real stop is
# FIRST_CLASS — so it has to stay ahead of the calendar rather than sit at a
# fixed 10: from the 2029 season a 2019-founded chain needs 11 hops, and a cap
# that bites first truncates the walk, which changes the FOUNDING id used as
# the franchise key in mode_outcomes and splits one franchise into two chains.
MAX_CHAIN = datetime.date.today().year - FIRST_CLASS + 5
DEFAULT_SEEDS = ["1312221243742621696", "1180090288907112448",
                 "1048300464669937664", "916360462835634176",
                 "814608002207334400"]
# Redraft discovery starts from the Pineapple Pizza chain (2026 back to the
# 2023 founder) the same way dynasty starts from Big Dog's.
REDRAFT_SEEDS = ["1382780734728597504", "1180095378265870336",
                 "1048742126806351872", "1001613650664165376"]

_calls = 0


def _count():
    """One call attempt, for the rate line in hb(). Counts ATTEMPTS, not gets —
    a retried request really did hit Sleeper twice."""
    global _calls
    _calls += 1


def get(path):
    """Shared Sleeper client on THIS crawler's policy.

    NARROW retry is deliberate and not a candidate for the broad default: only
    transport-shaped failures earn another attempt, so an unexpected bug in the
    crawl surfaces as a skipped league instead of three silent retries.
    JSONDecodeError is in that set because a connection cut mid-body reads as
    valid HTTP and unparseable JSON — a blip, not a dead resource.
    """
    return sleeper_http.get(path, delay=DELAY, retry=sleeper_http.NARROW,
                            on_request=_count)


def shard_of(lid, nshards):
    """Stable, uniform shard for a league_id. NOT int(lid) % n: Sleeper IDs are
    Snowflake IDs whose low bits (a sequence counter) are almost always 0, so
    modulo dumps nearly everything into shard 0. md5 scrambles the bits evenly."""
    return int(hashlib.md5(lid.encode()).hexdigest()[:8], 16) % nshards


def is_dynasty(l):
    return bool(l) and (l.get("settings") or {}).get("type") == 2


def is_redraft(l):
    """settings.type 0 — keeper (1) is deliberately NEITHER: kept players make
    its rostering habits a hybrid, which would blur exactly the win-now purity
    a redraft crawl exists to capture."""
    return bool(l) and (l.get("settings") or {}).get("type") == 0


def is_superflex(l):
    rp = l.get("roster_positions") or []
    return "SUPER_FLEX" in rp or rp.count("QB") >= 2


def counts_for_data(l, teams, require_sf):
    if teams and l.get("total_rosters") != teams:
        return False
    if require_sf and not is_superflex(l):
        return False
    return True


# TE-premium classification is shared with build_site_data.py — one ladder for
# external leagues and our own. See crawl_schema.tep_class.


def extract_trade(tx, season, lid):
    """One trade, flattened.

    `lid` is the join key. Without it the corpus is a bag of anonymous trades:
    a roster_id means nothing on its own, two trades can't be known to belong to
    the same league, and no trade can be tied to an outcome (who won, who held
    which picks). Every league-level question — do champions buy or sell picks,
    does trading your own 1st help — needs this field and nothing else new.
    """
    sides = {}
    def side(rid):
        return sides.setdefault(rid, {"roster_id": rid, "players": [], "picks": [], "faab": 0})
    for pid, rid in (tx.get("adds") or {}).items():
        side(rid)["players"].append(pid)
    for pk in (tx.get("draft_picks") or []):
        side(pk.get("owner_id"))["picks"].append(
            {"season": pk.get("season"), "round": pk.get("round"), "orig": pk.get("roster_id")})
    for wb in (tx.get("waiver_budget") or []):
        side(wb.get("receiver"))["faab"] += wb.get("amount", 0)
    return {"tid": tx.get("transaction_id"), "lid": lid, "season": season,
            "week": tx.get("leg"), "sides": list(sides.values())}


# ---------------------------------------------------------------- state I/O ---
def jdump(p, obj):
    """Atomic JSON write — see ioutil.write_json.

    Every file this writes is read back — state on the next run, outputs by
    benchmarks.py and the site — and this crawler is *routinely* killed
    mid-write: the job timeout, a canceled run and a rate-limit abort all land
    while a multi-megabyte flush is in flight. That is the case the shared
    writer exists for, and it is why every other producer now uses it too.
    """
    write_json(p, obj)


def git_push(paths, message, guarded=()):
    """Best-effort commit+push of output files mid-crawl (durable incremental
    saves + gets crawl_leagues.json to the trades/drafts crawlers early). Never
    fatal: the end-of-job commit step is the backstop.

    RE-PARENTS onto origin rather than rebasing onto it. These outputs are
    generated files rewritten whole on every flush, so `pull --rebase` hits a
    content conflict on every replayed commit — deterministically, not
    occasionally. The old loop retried the identical rebase four times, aborted
    each one, and left the commit behind; over a long run that stacked eight
    unpushed commits and handed the end-of-job step a rebase it could not
    finish either. A mixed reset onto the fetched head keeps the working tree,
    drops the local commits and stages only our own paths, so the newest
    complete file wins and no merge is ever attempted. Safe because each mode
    is the only writer of the files it names.

    `guarded` paths also have to clear crawl_guard against the head just fetched.
    This push, not the end-of-job step, is what first published the cold cache on
    2026-08-09: "partial, 1000 leagues", an hour and fifty minutes after 78,019.
    """
    import subprocess
    def run(*a):
        return subprocess.run(["git", *a], cwd=ROOT, capture_output=True, text=True)
    try:
        run("config", "user.name", "big-dog-bot")
        run("config", "user.email", "actions@users.noreply.github.com")
        # heal a detached HEAD left by an older build's conflicted rebase
        run("rebase", "--abort")
        for i in range(1, 5):
            if run("fetch", "origin", "main").returncode != 0:
                time.sleep(i * 5)
                continue
            run("reset", "FETCH_HEAD")
            ok = [p for p in paths
                  if p not in guarded or crawl_guard.allow(p, cwd=ROOT)]
            if ok:
                run("add", *ok)
            if run("diff", "--cached", "--quiet").returncode == 0:
                return                              # nothing new to push
            run("commit", "-m", message)
            if run("push", "origin", "HEAD:main").returncode == 0:
                print(f"  pushed: {message}", file=sys.stderr, flush=True)
                return
            time.sleep(i * 5)
        print("  periodic push failed; end-of-run commit is the backstop",
              file=sys.stderr, flush=True)
    except Exception as e:
        print(f"  periodic push error: {e}", file=sys.stderr, flush=True)


def fresh(ts, cooldown_days):
    return ts is not None and (time.time() - ts) < cooldown_days * 86400


class DeadlineReached(RuntimeError):
    """The --max-minutes budget ran out. A RuntimeError so that raising it mid-league
    lands in the same flush-report-exit-0 path as rate-limit exhaustion."""


def recover_start_acc(committed, season):
    """{pid: [started, rostered]} rebuilt from a committed league_signals file.

    The season-long start% accumulator lives only in the 7-day Actions cache, so
    a cold cache used to zero it mid-season and start_rate silently became "since
    the eviction". The committed file states both halves of the fraction, so
    the accumulator can be read back to within the rate's rounding, the same
    recovery the rookie corpus does. Only for the SAME season: the accumulator
    resets at rollover on purpose.

    The re-crawl that follows a cold start adds a second observation for leagues
    already seen that week. Accepted: it weights one week slightly against
    losing all the others.

    The WINDOW can't be bootstrapped the same way: snapshots expire league by
    league and the file only holds their aggregate. crawl_guard covers that gap
    by keeping the committed file in place until the window has refilled.
    """
    if not isinstance(committed, dict) or committed.get("season") != season:
        return {}
    acc = {}
    for pid, p in (committed.get("players") or {}).items():
        obs = p.get("start_obs") or 0
        if obs:
            acc[pid] = [round((p.get("start_rate") or 0) * obs), obs]
    return acc


def load_players_nfl(state_dir, cache_hours=20):
    """{pid: {exp, name, pos, dob, team}} from /players/nfl, cached on disk.

    ONE cache for every mode, deliberately OUTSIDE the per-mode state dir (at
    `.crawl-state/players_nfl.json`, the parent of `--state`). The map is the
    ~19 MB call Sleeper asks you to make at most once a day, and it is the same
    bytes for every mode and every shard — but each caller used to keep its own
    copy under its own state dir and pull it independently, so the fleet fetched
    it 6+ times a day for one day's worth of data. Modes sharing a filesystem
    now fetch it once between them. In CI they do not share one — each job is
    its own runner — so the workflows list this path alongside their state dir
    in the actions/cache entry, which is what keeps the per-lane download at
    once a day rather than once a run.

    `dob` is what joins a Sleeper player to nflverse WAR — see tier_index().
    PLAYERS_CACHE_V is what stops a cache written before a field existed from
    being read as if it had one: `dob` arriving late would otherwise have
    zeroed every elite count silently instead of failing.
    """
    f = Path(state_dir).parent / "players_nfl.json"
    cached = read_json_optional(f, {})
    if (cached.get("v") == PLAYERS_CACHE_V and cached.get("ts")
            and (time.time() - cached["ts"]) < cache_hours * 3600):
        return cached.get("players") or {}
    pmap = get("/players/nfl")
    if not pmap:
        # get() returns None only for a 404 / null body. `or {}` turned that
        # into an EMPTY map stamped with a fresh timestamp, so every position,
        # team and birth-date lookup came back blank for the next 20 hours and
        # every mode sharing this cache published off it. Not caching is the
        # whole fix: the next run asks again.
        raise RuntimeError("Sleeper returned no player map (/players/nfl) — "
                           "refusing to cache an empty one")
    players = {pid: {"exp": p.get("years_exp"),
                     "name": (p.get("first_name", "") + " " + p.get("last_name", "")).strip(),
                     "pos": p.get("position"),
                     "dob": p.get("birth_date"),
                     "team": p.get("team")}
               for pid, p in pmap.items() if isinstance(p, dict)}
    jdump(f, {"v": PLAYERS_CACHE_V, "ts": time.time(), "players": players})
    return players


def _last(name):
    """The surname: the last word once names.norm_words has dropped a suffix."""
    return (norm_words(name or "").split() or [""])[-1]


def slot_wars(players, wars, season):
    """[WAR of QB1, QB2, RB1, RB2, WR1, WR2, WR3, TE1] for one roster.

    A slot with nobody in it is 0.0, not missing: a team carrying one
    quarterback in superflex really did field nothing in that slot, and
    dropping it from the average would flatter exactly the rosters that were
    short. Players absent from nfl_history never played, so 0.0 is right there
    too.
    """
    have = defaultdict(list)
    for pid in players:
        rec = wars.get((season, pid))
        if rec:
            have[rec[0]].append(rec[1])
    for v in have.values():
        v.sort(reverse=True)
    return [round(have[p][n - 1], 3) if len(have.get(p, ())) >= n else 0.0
            for p, n in LINEUP_SLOTS]


def tier_index(pmeta):
    """(season, sleeper_pid) -> (position, WAR) for EVERY scored player-season.

    Full WAR, not a tier flag: pricing a lineup slot needs the value of the
    roster's third-best receiver whatever it is, and a bar-filtered index only
    knows about players above the bar. Tiers are derived from this at read time
    via FRANCHISE_BAR / ELITE_BAR.

    The join is **last name + date of birth**, not name. nflverse stores legal
    names and Sleeper stores common ones, so a name match loses Josh Allen,
    Tom Brady, DK Metcalf, Deebo Samuel, T.J. Hockenson and Deshaun Watson —
    20% of all elite player-seasons, and precisely the players who decide
    titles. Last name plus DOB resolves 245 of 245 elite seasons since 2020.

    Reads nfl_history/waa_war_<season>.csv, which is committed, so this costs
    no API calls. Missing history (a fresh checkout) yields empty indexes and
    the tier columns come back zero.

    Returns (tiers, became). `became` is pid -> the season a player's THIRD
    qualifying year landed, which is the CAREER definition — a franchise player
    per METHODOLOGY.md is three such seasons, not one. A roster in season S
    holds one iff `became[pid] <= S`, so the measure stays backward-looking and
    no 2022 team is credited for a career that matured in 2024.
    """
    by_key = {}
    for pid, m in pmeta.items():
        if m.get("dob") and m.get("pos") in FRANCHISE_BAR:
            by_key[(_last(m.get("name")), m["dob"])] = pid
    hist = ROOT / "nfl_history"
    meta_f = hist / "players_meta.csv"
    if not meta_f.exists():
        return {}, {}
    dob_of = {}
    with open(meta_f, encoding="utf-8") as fh:
        for r in csv.DictReader(fh):
            dob_of[r["gsis_id"]] = (_last(r["name"]), r["birth_date"])
    out, qual = {}, defaultdict(list)
    for f in sorted(hist.glob("waa_war_*.csv")):
        m = re.search(r"waa_war_(\d{4})\.csv$", f.name)
        if not m:
            continue
        season = int(m.group(1))
        with open(f, encoding="utf-8") as fh:
            for r in csv.DictReader(fh):
                pos = r["pos"]
                bar = FRANCHISE_BAR.get(pos)
                if bar is None:
                    continue
                w = float(r["WAR"])
                pid = by_key.get(dob_of.get(r["player_id"]))
                if pid:
                    out[(season, pid)] = (pos, w)
                    if w >= bar:
                        qual[pid].append(season)
    # pid -> the season his THIRD qualifying year landed. A roster in season S
    # holds a franchise player iff that season is <= S, which is what keeps the
    # measure backward-looking: no 2022 team is credited for a career that only
    # became franchise-grade in 2024.
    became = {pid: sorted(seasons)[MIN_FRANCHISE_SEASONS - 1]
              for pid, seasons in qual.items()
              if len(seasons) >= MIN_FRANCHISE_SEASONS}
    return out, became


def load_player_teams(state_dir, cache_hours=20):
    """{pid: nfl_team} for bye detection — a view of the shared player map."""
    return {pid: p["team"] for pid, p in load_players_nfl(state_dir, cache_hours).items()
            if p.get("team")}


def make_heartbeat(t0, counters):
    def hb(tag="crawling"):
        el = int(time.time() - t0)
        rate = _calls / (time.time() - t0) if time.time() > t0 else 0
        parts = " | ".join(f"{k} {v}" for k, v in counters().items())
        print(f"[{el // 60:02d}:{el % 60:02d}] {tag}: {parts} | {_calls} calls "
              f"({rate:.1f}/s)", file=sys.stderr, flush=True)
    return hb


# ------------------------------------------------- start%: finished weeks ---
# START RATE IS READ FROM WEEKS THAT ARE OVER (Max, 2026-11-14).
#
# It used to be read off the live /rosters call on every visit, which had two
# faults. A lineup read before Sunday is largely LAST week's lineup, so a
# player coming off a bye read as benched and one going into a bye as started
# (Caleb Williams, on bye in week 10, "started" in 81% of redraft leagues). And
# an abandoned roster kept voting: STALE_MSG_DAYS is a LEAGUE-level test, so
# one active manager kept eleven dead rosters in the sample. A dead roster
# still starts its week-1 studs and benches whoever broke out after the draft,
# which is exactly backwards for a usage signal: Isaiah Likely, the TE3 in
# points, read 70% started, and about a fifth of redraft rosters and an eighth
# of dynasty ones were still starting players who had been out five weeks.
#
# So the lineup now comes from /league/<lid>/matchups/<week> for a week that
# is finished, joined to who actually played it, and a roster's week only
# votes if somebody was plainly setting that lineup.
SKILL_POS = ("QB", "RB", "WR", "TE")
STATS_URL = ("https://api.sleeper.app/stats/nfl/{season}/{week}"
             "?season_type=regular&position[]=QB&position[]=RB&position[]=WR&position[]=TE")
# the box-score keys sleeper_pull.row_played accepts as proof of a snap
_OFF_STATS = ("pass_att", "pass_yd", "pass_cmp", "rush_att", "rush_yd",
              "rec", "rec_tgt", "rec_yd", "fum", "pass_sack")
REG_WEEKS = 18
# start_rate_now is the latest finished week's rate, but only once that week
# has been read in at least this share of the leagues in the live window: the
# crawl takes days to come round, and the first few hundred leagues of a new
# week are not yet the sample the week before it is.
NOW_WEEK_COVERAGE = 0.5


def stat_played(row):
    """The played rule, on one row of the weekly stats feed: snaps OR a stat
    line, never one alone, and never `gms_active` (PROJECT_NOTES, "Sleeper
    stats-feed signatures"). The same test as sleeper_pull.row_played, restated
    here because that module imports the WAR engine and the crawl runs on the
    standard library; a test holds the two together."""
    st = (row or {}).get("stats") or {}
    return bool(st.get("gp") or st.get("off_snp") or st.get("def_snp")
                or st.get("st_snp") or st.get("tm_off_snp")
                or st.get("tm_def_snp") or st.get("tm_st_snp")
                or any(st.get(k) for k in _OFF_STATS))


def played_set(rows):
    """{pid} who played, from one week of the stats feed. No record at all is
    an inactive or a bye, so absence is the answer for everyone else."""
    return {str(r["player_id"]) for r in (rows or [])
            if isinstance(r, dict) and r.get("player_id") and stat_played(r)}


def finished_through(season_type, week):
    """The last regular-season week that is in the books. Sleeper's `week` is
    the week being played, so everything before it is finished."""
    if season_type != "regular" or not week:
        return 0
    return max(0, min(int(week) - 1, REG_WEEKS))


def prior_week(pid, week, pid_team, byes):
    """The week before `week` in which this player's club had a game, or None
    in week 1. A bye is not an absence, so it is stepped over."""
    w = week - 1
    if w >= 1 and byes.get(pid_team.get(pid)) == w:
        w -= 1
    return w if w >= 1 else None


def roster_week_dead(starters, week, played, pid_team, byes, pid_pos):
    """Why this roster's finished week does not vote, or None if it does.

    A week votes when somebody was plainly setting the lineup. It does not if
    the roster
      "bye"    started a player whose club was on bye that week,
      "empty"  left a starting slot empty (Sleeper writes "0"), or
      "out"    started a player who did not play that week AND did not play
               his club's game before it. One missed week is a surprise
               Sunday scratch and is not held against a live manager; two
               running is a lineup nobody is looking at.
    PER ROSTER, PER WEEK: no standing verdict and no strike count. A live
    manager who slips once loses that one week and nothing more.

    "out" is only asked of QB/RB/WR/TE, the positions the stats feed is read
    for; a kicker or a defense is never evidence either way. `played` is
    {week: {pid}}; a week whose set is missing cannot convict anybody.
    """
    if not starters:
        return "empty"
    for pid in starters:
        if not pid or pid == "0":
            return "empty"
        if byes.get(pid_team.get(pid)) == week:
            return "bye"
    now = played.get(week)
    if now is None:
        return None
    for pid in starters:
        if pid_pos.get(pid) not in SKILL_POS or pid in now:
            continue
        prev = prior_week(pid, week, pid_team, byes)
        before = played.get(prev) if prev else None
        if before is not None and pid not in before:
            return "out"
    return None


def finished_week_obs(matchups, week, played, pid_team, byes, pid_pos):
    """One league's finished week as start% observations.

    -> (obs, live, dead): obs is [(pid, started)] for every player on a roster
    whose week votes, `live` and `dead` count the roster-weeks on each side.
    A player on his own bye is skipped, as before: he could not be started,
    so the week says nothing about whether anyone wanted to. A roster with no
    players that week (the league had not drafted) is neither live nor dead.
    """
    obs, live, dead = [], 0, 0
    for mu in matchups or []:
        if not isinstance(mu, dict):
            continue
        players = [p for p in (mu.get("players") or []) if p]
        if not players:
            continue
        starters = mu.get("starters") or []
        if roster_week_dead(starters, week, played, pid_team, byes, pid_pos):
            dead += 1
            continue
        live += 1
        started = set(starters)
        for pid in players:
            if byes.get(pid_team.get(pid)) == week:
                continue
            obs.append((pid, pid in started))
    return obs, live, dead


def now_week(wk_n, window):
    """Which finished week start_rate_now is quoted from: the latest one read
    in at least NOW_WEEK_COVERAGE of the leagues in the live window, else the
    one before it on the same test. `wk_n` is {week: leagues read}. None when
    no finished week has that much behind it yet (the first days after a week
    turns over with nothing older to fall back on), and the caller falls back
    to what it has."""
    need = max(1, NOW_WEEK_COVERAGE * window)
    for w in sorted((int(w) for w in wk_n), reverse=True):
        if wk_n[str(w)] >= need:
            return w
    return None


# ------------------------------------------------------------ mode: signals ---
def mode_signals(args, t0):
    sd = Path(args.state)
    # Which population this lane crawls. The predicate gates BOTH the visit and
    # the user->league expansion below, so a redraft lane never wanders into
    # dynasty leagues (or vice versa) no matter what a seed user also plays in.
    on_type = is_redraft if args.league_type == "redraft" else is_dynasty
    registry = read_json_optional(sd / "registry.json", {})     # lid -> {counts, last_signals}
    frontier = deque(read_json_optional(sd / "frontier.json", []) or args.seeds
                     or (REDRAFT_SEEDS if args.league_type == "redraft" else DEFAULT_SEEDS))
    snapshots = read_json_optional(sd / "snapshots.json", {})   # lid -> {ts, players, starters, taxi}
    # season-long start% accumulator: usage = started-weeks / rostered-weeks,
    # one observation per player per LIVE roster per FINISHED week (see
    # finished_week_obs). A single injured week barely moves it (and a
    # half-season absence rightly lowers it). Unlike roster%/taxi% (windowed to
    # "now"), this accumulates all season, reset at rollover.
    finished = finished_through(args.season_type, args.week)
    acc_raw = read_json_optional(sd / "start_acc.json", {})
    if acc_raw.get("season") != args.season:
        # a new season accumulates finished weeks from its first
        acc_raw = {"season": args.season, "acc": {}, "basis": "finished-weeks",
                   "from_week": 1}
    start_acc = acc_raw["acc"]                      # pid -> [started_obs, rostered_obs]
    committed = read_json_optional(ROOT / args.signals_out, {})
    if not start_acc:
        start_acc.update(recover_start_acc(committed, args.season))
        if start_acc:
            print(f"[signals] cold start: recovered start% for {len(start_acc)} players "
                  f"from {args.signals_out}", file=sys.stderr, flush=True)
            # the registry went with the cache, so no league remembers which
            # weeks it has read; each resumes at the latest finished week
            # (below) and what the file says about the accumulator stands
            basis = committed.get("start_basis") or {}
            if basis.get("kind") == "finished-weeks":
                acc_raw.update(basis="finished-weeks",
                               from_week=basis.get("from_week") or max(1, finished))
            else:
                acc_raw.pop("basis", None)
    # `from_week` is the first week the accumulator holds FINISHED-week data
    # for. An accumulator from before 2026-11-14 holds mid-week snapshot
    # observations; it is kept (the backfill that replaces it is a separate,
    # explicit step) and finished weeks are appended from the latest one.
    if acc_raw.get("basis") != "finished-weeks":
        acc_raw.update(basis="finished-weeks", from_week=max(1, finished))
    wk_acc = acc_raw.setdefault("wk_acc", {})       # week -> pid -> [started, rostered]
    wk_n = acc_raw.setdefault("wk_n", {})           # week -> leagues read
    tally = acc_raw.setdefault("roster_weeks", {"live": 0, "dead": 0})
    # THE BACKFILL (--start-backfill): rebuild the season from week 1 instead
    # of appending clean weeks to a contaminated accumulator. The accumulator
    # is REPLACED, and every league is sent back to re-read each finished week,
    # about nine calls a league the first time round. Idempotent: once the
    # accumulator starts at week 1 the flag does nothing, so it can sit in a
    # workflow for the days the rebuild takes.
    if getattr(args, "start_backfill", False) and acc_raw.get("from_week") != 1:
        start_acc.clear(); wk_acc.clear(); wk_n.clear()
        tally.update(live=0, dead=0)
        acc_raw["from_week"] = 1
        for m in registry.values():
            m["wk"] = 0
        print(f"[signals] start% backfill: accumulator cleared, {len(registry)} "
              f"leagues will re-read weeks 1-{finished}", file=sys.stderr, flush=True)
    from_week = acc_raw["from_week"]
    # bye handling: a player on bye can't start, so that week isn't a fair usage
    # observation — skip it. Only needed in-season.
    pid_team, pid_pos, byes = {}, {}, {}
    if args.season_type == "regular":
        pid_team = load_player_teams(sd)
        pid_pos = {pid: p.get("pos") for pid, p in load_players_nfl(sd).items()}
        # Written by sleeper_pull into the DEFAULT league's season dir. The map
        # itself is the league-independent NFL schedule, so reading it from
        # there is right — but it moved under data/leagues/<founding_id>/ and
        # the old data/<season>/ path never existed again, so this guard was
        # silently a no-op: byes counted as "chose not to start him" and every
        # start_rate came back low.
        byes = read_json_optional(DataDir(ROOT / "data") / str(args.season) / "byes.json", {})  # {team: week}
    # who played each finished week: one global call a week, kept for the
    # season (a finished week does not change). A week the feed will not
    # answer for is None for this run: its lineups are not read, and the
    # league's week counter stays where it is until the feed is back.
    played_f = sd / "played.json"
    played_raw = read_json_optional(played_f, {})
    if played_raw.get("season") != args.season:
        played_raw = {"season": args.season, "weeks": {}}
    played = {int(w): set(pids) for w, pids in played_raw["weeks"].items()}

    def played_for(week):
        if week not in played:
            rows = get(STATS_URL.format(season=args.season, week=week))
            if rows:
                played[week] = played_set(rows)
                played_raw["weeks"][str(week)] = sorted(played[week])
                jdump(played_f, played_raw)
            else:
                played[week] = None
                print(f"::warning title=No stats for a finished week::{args.season} "
                      f"week {week}: the stats feed returned nothing, so its lineups "
                      f"are not read this run", flush=True)
        return played[week]

    def read_finished(lid, last):
        """This league's unread finished weeks -> (per-week results, new `wk`).
        Nothing is applied here: a rate limit or the deadline can land between
        two weeks, and the caller only folds the result in once it has all of
        it, so a league that is put back is read again from the same place."""
        start = finished if last is None else last + 1
        start = max(start, from_week, 1)
        out, upto = [], last
        for w in range(start, finished + 1):
            now = played_for(w)
            if now is None:
                break                               # resume here next visit
            for pw in (w - 1, w - 2):               # the weeks "out" looks back on
                if pw >= 1:
                    played_for(pw)
            ctx = {k: v for k, v in played.items() if v is not None}
            if deadline and time.time() >= deadline:
                raise DeadlineReached(f"--max-minutes {args.max_minutes:g} "
                                      f"spent inside league {lid}")
            out.append((w, finished_week_obs(get(f"/league/{lid}/matchups/{w}"),
                                             w, ctx, pid_team, byes, pid_pos)))
            upto = w
        return out, upto

    seen_users = {}                                # transient per run
    require_sf = not args.any_qb
    # re-enqueue counted leagues whose snapshots have gone stale, for refresh
    for lid, m in registry.items():
        if m.get("counts") and not fresh(m.get("last_signals"), args.cooldown_days):
            frontier.append(lid)
    n_visited = n_counted = n_stale = 0
    counters = lambda: {"visited": n_visited, "counted": n_counted,
                        "stale": n_stale,
                        "roster-weeks": tally["live"], "dead": tally["dead"],
                        "registry": len(registry), "frontier": len(frontier)}
    hb = make_heartbeat(t0, counters)
    print(f"[signals:{args.league_type}] seeds={list(frontier)[:3]}... "
          f"cooldown={args.cooldown_days}d "
          f"teams={args.teams or 'any'} sf={require_sf}", file=sys.stderr, flush=True)

    def flush():
        cutoff = time.time() - args.cooldown_days * 86400
        live = {lid: s for lid, s in snapshots.items() if s.get("ts", 0) >= cutoff}
        snapshots.clear(); snapshots.update(live)
        n = len(live)
        rostered, taxied, started_now = defaultdict(int), defaultdict(int), defaultdict(int)
        for s in live.values():
            for pid in set(s.get("players") or []): rostered[pid] += 1
            for pid in set(s.get("starters") or []): started_now[pid] += 1
            for pid in set(s.get("taxi") or []): taxied[pid] += 1
        # START RATE NOW is the most recent finished week over live rosters,
        # not the mid-week lineup. A player that week has no line for (his
        # bye, or nobody live held him) takes his season rate; only with no
        # finished week read at all (week 1, the offseason) does the live
        # snapshot stand in, which is what it always was then.
        nw = now_week(wk_n, n)
        week_now = wk_acc.get(str(nw), {}) if nw else {}
        players = {}
        for pid in rostered:
            sa = start_acc.get(pid, [0, 0])           # season usage, not this week
            season_rate = round(sa[0] / sa[1], 4) if sa[1] else 0.0
            wn = week_now.get(pid)
            if wn and wn[1]:
                now_rate = round(wn[0] / wn[1], 4)
            elif nw and sa[1]:
                now_rate = season_rate
            else:
                now_rate = round(started_now[pid] / rostered[pid], 4)
            players[pid] = {
                "roster_rate": round(rostered[pid] / n, 4),
                "start_rate": season_rate,                                # season avg (primary)
                "start_obs": sa[1],                                       # roster-weeks backing it
                "start_rate_now": now_rate,
                "taxi_rate": round(taxied[pid] / n, 4)}
        jdump(sd / "start_acc.json", acc_raw)
        jdump(ROOT / args.signals_out,
              {"generated": datetime.date.today().isoformat(), "season": args.season,
               "season_type": args.season_type, "week": args.week, "leagues": n,
               "league_type": args.league_type,
               "format": {"teams": args.teams or "any", "superflex_only": require_sf},
               # what start_rate is made of: finished weeks from `from_week`
               # on, `now_week` the one start_rate_now quotes, and how many
               # roster-weeks voted against how many were dropped as dead
               "start_basis": {"kind": "finished-weeks", "from_week": from_week,
                               "now_week": nw, "roster_weeks": tally["live"],
                               "dead_roster_weeks": tally["dead"]},
               "players": players})
        # UNION with what is already committed, never replace it.
        #
        # `registry` lives only in .crawl-state, which is a GitHub Actions
        # cache with a 7-day eviction window. crawl_leagues.json is committed
        # and therefore durable. Writing the registry over the file meant one
        # cache miss published whatever a single run had discovered so far as
        # if it were the whole corpus: on 2026-08-09 that replaced 79,624
        # leagues with 2,000, and the rookie corpus fell from 79,399 picks to
        # 12,703 behind it. Recovery was days of re-crawling for data that had
        # never actually been lost.
        #
        # A league that has counted before still counts — format is a property
        # of the league, not of the run that saw it — so the union is sound and
        # a cold start now only ever adds.
        counted_ids = {lid for lid, m in registry.items() if m.get("counts")}
        prior_file = read_json_optional(ROOT / args.leagues_out, {})
        prior = set(prior_file.get("leagues", []))
        merged = sorted(counted_ids | prior)
        # The redraft lane filters AGGRESSIVELY (Max, 2026-09-01): a league
        # judged stale is discarded from the published list at once — the
        # union's "a league that counted once counts forever" premise holds
        # for FORMAT, which never changes, not for being alive, which does.
        if args.league_type == "redraft":
            stale_ids = {lid for lid, m in registry.items() if m.get("stale")}
            merged = sorted(set(merged) - stale_ids)
        if len(merged) > len(counted_ids):
            print(f"  leagues: {len(counted_ids)} this run + {len(merged) - len(counted_ids)} "
                  f"already committed = {len(merged)}")
        # TE-premium class per counted league, same union discipline as the
        # list itself: this run's registry wins for leagues it saw (scoring is
        # editable, a re-visit refreshes the class), the committed map fills in
        # leagues the evicted cache no longer remembers. Only non-empty classes
        # are stored — an absent lid reads as no premium, which is also the
        # right fallback for a league recorded before this field existed.
        tep = {lid: c for lid, c in (prior_file.get("tep") or {}).items()
               if lid in (counted_ids | prior)}
        for lid in counted_ids:
            c = registry[lid].get("tep")
            if c:
                tep[lid] = c
            elif c == "" and lid in tep:
                del tep[lid]              # premium removed on a re-visit
        jdump(ROOT / args.leagues_out,
              {"generated": datetime.date.today().isoformat(), "count": len(merged),
               "leagues": merged, "tep": tep})
        jdump(sd / "registry.json", registry)
        jdump(sd / "frontier.json", list(frontier))
        jdump(sd / "snapshots.json", snapshots)
        return n

    deadline = t0 + args.max_minutes * 60 if args.max_minutes else None
    last_log = t0
    stopped = None
    while frontier and n_visited < args.max_leagues:
        if deadline and time.time() >= deadline:
            stopped = DeadlineReached(f"--max-minutes {args.max_minutes:g} spent")
            break
        lid = frontier.popleft()
        m = registry.get(lid)
        if m and fresh(m.get("last_signals"), args.cooldown_days):
            continue                                # already fresh this window
        try:
            league = get(f"/league/{lid}")
            if not on_type(league):
                continue
            rosters = get(f"/league/{lid}/rosters") or []
            if not rosters:
                continue
            n_visited += 1
            counts = counts_for_data(league, args.teams, require_sf)
            # Dead leagues don't get to vote: unattended rosters and default
            # lineups are noise, not opinions (see STALE_MSG_DAYS). The
            # verdict is IMMEDIATE and aggressive (Max, 2026-09-01): the
            # league's standing snapshot is purged on the spot so its stale
            # observations leave the current window, not just future ones. It
            # earns its way back only by being rediscovered awake.
            stale = False
            if counts and args.season_type == "regular":
                lmt = league.get("last_message_time") or 0
                if time.time() - lmt / 1000 > STALE_MSG_DAYS[args.league_type] * 86400:
                    counts, stale = False, True
                    n_stale += 1
                    snapshots.pop(lid, None)
            registry[lid] = {"counts": counts, "stale": stale,
                             "last_signals": time.time(),
                             # the last finished week whose lineups were read
                             "wk": (m or {}).get("wk"),
                             "tep": tep_class(league),
                             "last_trades": (m or {}).get("last_trades"),
                             "last_drafts": (m or {}).get("last_drafts")}
            here_p, here_t, here_s = set(), set(), set()
            for r in rosters:
                if counts:
                    here_p.update(r.get("players") or [])
                    here_t.update(r.get("taxi") or [])
                    here_s.update(p for p in (r.get("starters") or []) if p and p != "0")
                for uid in [r.get("owner_id"), *(r.get("co_owners") or [])]:
                    if not uid or uid in seen_users:
                        continue
                    # Inside the league, not only between them: 429s at up to
                    # 4.5 minutes a call across a dozen owners and their
                    # co-owners ran one league past the whole 50-minute margin
                    # (run 40824526215 hit the 5h50m limit), which loses the
                    # end-of-run commit and the cache save with it.
                    if deadline and time.time() >= deadline:
                        raise DeadlineReached(f"--max-minutes {args.max_minutes:g} "
                                              f"spent inside league {lid}")
                    seen_users[uid] = 1
                    for lg in (get(f"/user/{uid}/leagues/nfl/{args.season}") or []):
                        nlid = lg.get("league_id")
                        if not nlid or not on_type(lg):
                            continue
                        rm = registry.get(nlid)
                        if not rm or not fresh(rm.get("last_signals"), args.cooldown_days):
                            frontier.append(nlid)
            if counts:
                n_counted += 1
                snapshots[lid] = {"ts": time.time(), "players": list(here_p),
                                  "starters": list(here_s), "taxi": list(here_t)}
                # START%: the finished weeks this league has not been read
                # for yet, one call each. Read first and folded in after, so
                # a stop between two weeks leaves nothing half-counted.
                if finished >= 1:
                    weeks, upto = read_finished(lid, registry[lid].get("wk"))
                    for w, (obs, live, dead) in weeks:
                        tally["live"] += live
                        tally["dead"] += dead
                        # the two latest weeks are kept apart as well, for
                        # start_rate_now
                        per = wk_acc.setdefault(str(w), {}) if w >= finished - 1 else None
                        if per is not None:
                            wk_n[str(w)] = wk_n.get(str(w), 0) + 1
                        for pid, started in obs:
                            a = start_acc.setdefault(pid, [0, 0])
                            a[1] += 1                # rostered on a live roster
                            a[0] += started          # ...and started
                            if per is not None:
                                b = per.setdefault(pid, [0, 0])
                                b[1] += 1
                                b[0] += started
                    registry[lid]["wk"] = upto
                    for old in [w for w in wk_acc if int(w) < finished - 1]:
                        wk_acc.pop(old, None); wk_n.pop(old, None)
                if n_counted % CHECKPOINT_EVERY == 0:
                    flush()
                if args.commit_every and n_counted % args.commit_every == 0:
                    git_push([args.signals_out, args.leagues_out],
                             f"Crawl signals (partial, {n_counted} leagues) "
                             f"{datetime.date.today().isoformat()}",
                             guarded=(args.signals_out,))
        except RuntimeError as e:
            # Rate-limit exhaustion or the deadline. Do NOT re-raise: an escaping
            # exception skips the flush below AND fails the job, and a failed job
            # skips the actions/cache post-step save — losing the whole run's
            # state, not just this league. Flush, report, and exit 0 so the cache
            # persists; the next scheduled run resumes from here.
            #
            # Both can land mid-league, after the registry says "visited" and
            # before the snapshot is taken, which would skip this league for a
            # whole cooldown with nothing to show for it. Put it back.
            if m is None:
                registry.pop(lid, None)
            else:
                registry[lid] = m
            frontier.appendleft(lid)
            stopped = e
            break
        except Exception as e:
            # A transport failure that outlived its retries (URLError and a 5xx
            # are OSErrors, not RuntimeErrors) lands here as often as a bug
            # does, and usually AFTER the registry was stamped "visited" a few
            # lines into the try. Left stamped, the league read as fresh and was
            # skipped for a whole cooldown with no snapshot to show for it —
            # the same trap the branch above undoes. Undo it here too. It is
            # NOT put back on the frontier: a league that fails every time
            # would spin this loop until the deadline. A counted league comes
            # back through the stale re-enqueue at the top of the next run, an
            # uncounted one by being rediscovered.
            if m is None:
                registry.pop(lid, None)
            else:
                registry[lid] = m
            print(f"  skip {lid}: {e}", file=sys.stderr, flush=True)
        if time.time() - last_log >= args.log_every:
            hb(); last_log = time.time()
    n = flush()
    if stopped:
        # Spending the budget is how most runs end, so only an exhausted rate limit
        # earns the annotation: one on every run would bury it.
        flag = ("" if isinstance(stopped, DeadlineReached)
                else "::warning title=Signals crawl stopped early::")
        print(f"{flag}{stopped}; "
              f"{len(frontier)} leagues left in the frontier. Outputs flushed, and "
              f"the next run resumes from the saved state.", flush=True)
    hb("done" if not frontier else "stopped")
    print(f"[signals] {n_counted} counted this run, {n} leagues in window, "
          f"{len(seen_users)} users", file=sys.stderr, flush=True)


# ------------------------------------------------------------- mode: trades ---
def trade_ts(entry):
    """progress.json used to hold a bare timestamp per league; it now holds
    {"ts", "wk"} (see mode_trades). Read either."""
    if isinstance(entry, dict):
        return entry.get("ts")
    return entry


def current_leg(cap):
    """The NFL week Sleeper is filing transactions under right now, 1..cap.
    /state/nfl `leg` is the transaction leg (week 1 all offseason and
    preseason, then the game week); `week` is the fallback."""
    st = get("/state/nfl") or {}
    try:
        leg = int(st.get("leg") or st.get("week") or 1)
    except (TypeError, ValueError):
        leg = 1
    return max(1, min(leg, cap))


def mode_trades(args, t0):
    sd = Path(args.state)
    # lid -> {"ts": when, "wk": the last week fetched}. A bare float is the
    # old form (ts only) and reads as "no week known".
    progress = read_json_optional(sd / "progress.json", {})
    trades = read_json_optional(sd / "trades.json", {})         # tid -> trade
    # RETENTION. The corpus used to be append-only, so the state grew all season
    # and carried last season's trades into the next: every checkpoint, artifact
    # and merge paid for trades nothing reads — dynasty_movers, the only
    # consumer, scores a trailing 7-day window. Keep --trade-retain-days and
    # drop the rest. The same cut applies on insert below: a league is re-asked
    # for its last-walked week, so an aged-out trade would otherwise come
    # straight back.
    keep_from = (time.time() - args.trade_retain_days * 86400
                 if args.trade_retain_days else 0)
    n_loaded = len(trades)
    trades = {tid: t for tid, t in trades.items() if tid_ts(tid) >= keep_from}
    if n_loaded != len(trades):
        print(f"[trades] retention {args.trade_retain_days:g}d: dropped "
              f"{n_loaded - len(trades)} of {n_loaded} stored trades",
              file=sys.stderr, flush=True)
    league_list = read_json_optional(ROOT / args.leagues_out, {}).get("leagues", [])
    mine = [lid for lid in league_list
            if shard_of(lid, args.nshards) == args.shard
            and not fresh(trade_ts(progress.get(lid)), args.cooldown_days)]
    # ONLY THE WEEKS THAT CAN HOLD SOMETHING NEW (Max, 2026-09-11: "can we
    # speed up the trade crawling"). The crawl asked every league for all
    # eighteen weeks on every visit — in September that is sixteen empty
    # calls per league, and 83k leagues x 18 = 1.5M calls a pass. A trade is
    # filed under the leg it was made in, and a past leg never gains one, so
    # a league already walked through week W needs weeks W..now (W again,
    # for anything that landed after the last visit), and a league never
    # walked needs 1..now. Never a week that has not happened yet.
    cur = current_leg(args.trade_weeks)
    print(f"[trades] current leg {cur}", file=sys.stderr, flush=True)
    n_done = 0
    counters = lambda: {"shard": f"{args.shard}/{args.nshards}", "todo": len(mine) - n_done,
                        "done": n_done, "trades": len(trades)}
    hb = make_heartbeat(t0, counters)
    print(f"[trades] shard {args.shard}/{args.nshards}: {len(mine)} leagues due "
          f"of {len(league_list)}", file=sys.stderr, flush=True)

    def flush(final=False):
        # Checkpoints save STATE only — that is what a later run resumes from.
        # The output shard is a second full copy of the same trades and nothing
        # reads it before the upload step, so it is written once, at the end.
        jdump(sd / "progress.json", progress)
        jdump(sd / "trades.json", trades)
        if final:
            jdump(ROOT / (args.trades_out.replace(".json", f"_{args.shard}.json")),
                  {"generated": datetime.date.today().isoformat(), "shard": args.shard,
                   "nshards": args.nshards, "trades": list(trades.values())})
        return len(trades)

    deadline = t0 + args.max_minutes * 60 if args.max_minutes else None
    last_log = t0
    rate_limited = None
    # try/finally: a cancelled run (SIGINT from Actions) still leaves the output
    # shard for the upload step, as the per-checkpoint write used to.
    try:
        for lid in mine:
            if deadline and time.time() >= deadline:
                break
            try:
                prev = progress.get(lid)
                first = prev.get("wk", 1) if isinstance(prev, dict) else 1
                for wk in range(max(1, min(first, cur)), cur + 1):
                    for tx in (get(f"/league/{lid}/transactions/{wk}") or []):
                        if tx.get("type") != "trade" or tx.get("status") != "complete":
                            continue
                        tid = tx.get("transaction_id")
                        if tid and tid not in trades and tid_ts(tid) >= keep_from:
                            trades[tid] = extract_trade(tx, args.season, lid)
                progress[lid] = {"ts": time.time(), "wk": cur}
                n_done += 1
                if n_done % CHECKPOINT_EVERY == 0:
                    flush()
            except RuntimeError as e:
                # see mode_signals: flush + exit 0, or the CI cache save is lost
                rate_limited = e
                break
            except Exception as e:
                print(f"  skip {lid}: {e}", file=sys.stderr, flush=True)
            if time.time() - last_log >= args.log_every:
                hb(); last_log = time.time()
    finally:
        flush(final=True)
    if rate_limited:
        print(f"[trades] stopped early: {rate_limited}", file=sys.stderr, flush=True)
    hb("done")
    print(f"[trades] shard {args.shard}: pulled {n_done} leagues, {len(trades)} trades",
          file=sys.stderr, flush=True)


# ------------------------------------------------------------- mode: drafts ---
def merged_contrib(prev, startup, rookie, ts):
    """One league's ADP contribution after a visit: what it had, plus what's new.

    A visit only reads drafts not already in seen_drafts, so a revisit to a league
    with no new draft finds nothing. Writing that as the league's whole contribution
    replaced its picks with empties on every pass, and they could never come back,
    because seen_drafts stops the re-read. Lists concatenate: seen_drafts already
    guarantees that a pick arriving here has not been counted before.
    """
    prev = prev or {}
    out = {"ts": ts, "startup": {}, "rookie": {}}
    for kind, new in (("startup", startup), ("rookie", rookie)):
        for store in (prev.get(kind) or {}, new):
            for pid, picks in store.items():
                out[kind][pid] = out[kind].get(pid, []) + list(picks)
    return out


def live_contrib(contrib, now, cooldown_days):
    """The leagues still counted toward ADP: visited in the last TWO cooldowns.

    Not one. A league only comes due for its revisit once a cooldown has passed, so
    pruning at one cooldown drops its picks at the first flush of the very run that
    was about to revisit and keep them. The second cooldown is backlog room; a whole
    pass took five days after the August cold cache.
    """
    cutoff = now - 2 * cooldown_days * 86400
    return {lid: c for lid, c in contrib.items() if c.get("ts", 0) >= cutoff}


def mode_drafts(args, t0):
    sd = Path(args.state)
    progress = read_json_optional(sd / "progress.json", {})     # lid -> last_drafts ts
    contrib = read_json_optional(sd / "contrib.json", {})       # lid -> {ts, startup:{pid:[pno]}, rookie:{...}}
    # did -> [league_id, season, kind] for every completed draft ever walked.
    # This was a bare set used only for dedup, which threw away the one fact
    # that makes the corpus joinable: WHICH league a draft belonged to. The
    # aggregate rookie corpus stays keyed "season|pick|pid" (it must — see
    # flush()), so this index is what lets a per-league question be asked of it
    # later. One row per draft, not per pick.
    raw_seen = read_json_optional(sd / "seen_drafts.json", {})
    seen_drafts = ({d: None for d in raw_seen} if isinstance(raw_seen, list)
                   else dict(raw_seen))          # migrate the old list form
    # Same cold-start recovery as the corpus below, and it must happen TOGETHER
    # with it: recovering picks without recovering which drafts produced them
    # would let this run re-walk those drafts and double their counts.
    if not seen_drafts:
        seen_drafts = dict(read_json_optional(ROOT / args.draft_index_out, {}).get("drafts", {}))
        if seen_drafts:
            print(f"[drafts] cold start: recovered {len(seen_drafts)} walked drafts "
                  f"from {args.draft_index_out}", file=sys.stderr, flush=True)
    # rookie-pick corpus for Bridge A: "season|pick|pid" -> # drafts. Persistent
    # and NOT windowed — a completed rookie draft is a permanent historical fact.
    rookie_corpus = read_json_optional(sd / "rookie_corpus.json", {})
    # ...and if the cache is cold, RECOVER IT FROM THE COMMITTED FILE rather
    # than starting from nothing. The state dir is a 7-day Actions cache; the
    # published corpus is in git. On 2026-08-09 a cache miss rebuilt this file
    # from one run's discoveries and 79,399 picks became 12,703 — data that was
    # never lost, only unreadable from where the crawler was looking.
    #
    # Counts are re-derived per draft, so re-walking a draft already in the
    # recovered corpus would double it. `seen_drafts` prevents that: a draft
    # walked before is skipped, so recovered rows are never re-incremented.
    if not rookie_corpus:
        recovered = read_json_optional(ROOT / args.rookie_out, {}).get("picks", [])
        for row in recovered:
            try:
                season, pno, pid, _name, _pos, cnt = row
            except (ValueError, TypeError):
                continue
            rookie_corpus[f"{season}|{pno}|{pid}"] = cnt
        if rookie_corpus:
            print(f"[drafts] cold start: recovered {len(rookie_corpus)} rookie "
                  f"picks from {args.rookie_out}", file=sys.stderr, flush=True)
    # league_ids whose chain has already been walked. A predecessor reached once
    # never needs re-fetching: its own history was walked in the same pass, and
    # completed drafts don't change. Keeps the backfill a one-time cost and lets
    # next season's league_id stop as soon as it reaches this season's.
    seen_leagues = set(read_json_optional(sd / "seen_leagues.json", []))
    league_list = read_json_optional(ROOT / args.leagues_out, {}).get("leagues", [])
    mine = [lid for lid in league_list if not fresh(progress.get(lid), args.cooldown_days)]
    pmeta = load_players_nfl(sd)                   # {pid: {exp, name, pos}}
    cur = int(args.season)

    def is_rookie_of(pid, dseason):
        """True iff the player's draft class == this draft's season.

        `exp` is years-of-experience as of `cur`, so this reads a historical
        class correctly for anyone still in the league. Players who have since
        retired lose their exp and drop out, which biases old classes toward
        survivors — accepted: the window is clamped to a career's first years
        and volume swamps it.
        """
        ye = (pmeta.get(pid) or {}).get("exp")
        return ye is not None and dseason and (cur - ye) == int(dseason)

    def chain_of(lid):
        """This league and its predecessors, newest first — one league_id per
        season. Without this the rookie corpus is only ever the current class."""
        out, guard = [], set()
        node = lid
        while node and node not in guard and len(out) < MAX_CHAIN:
            guard.add(node)
            out.append(node)
            if node in seen_leagues:
                break                       # history already harvested
            lg = get(f"/league/{node}")
            if not lg:
                break
            if int(lg.get("season") or 0) <= FIRST_CLASS:
                break                       # older than any class Bridge A prices
            node = lg.get("previous_league_id")
        return out

    n_done = 0
    counters = lambda: {"todo": len(mine) - n_done, "done": n_done,
                        "leagues": len(contrib), "walked": len(seen_leagues),
                        "classes": len({k.split("|")[0] for k in rookie_corpus})}
    hb = make_heartbeat(t0, counters)
    print(f"[drafts] {len(mine)} leagues due of {len(league_list)}", file=sys.stderr, flush=True)

    def flush():
        live = live_contrib(contrib, time.time(), args.cooldown_days)
        contrib.clear(); contrib.update(live)
        startup, rookie = defaultdict(list), defaultdict(list)
        for c in live.values():
            for pid, picks in (c.get("startup") or {}).items(): startup[pid] += picks
            for pid, picks in (c.get("rookie") or {}).items(): rookie[pid] += picks
        def adp(store, pid):
            v = store.get(pid) or []
            return (round(sum(v) / len(v), 1), len(v)) if v else (None, 0)
        players = {}
        for pid in set(startup) | set(rookie):
            sa, sn = adp(startup, pid); ra, rn = adp(rookie, pid)
            players[pid] = {"startup_adp": sa, "startup_n": sn, "rookie_adp": ra, "rookie_n": rn}
        jdump(ROOT / args.drafts_out,
              {"generated": datetime.date.today().isoformat(), "leagues": len(live), "players": players})
        # rookie pick corpus -> Bridge A. [season, pick, pid, name, pos, count]
        corpus = []
        for key, cnt in rookie_corpus.items():
            season, pno, pid = key.split("|")
            m = pmeta.get(pid) or {}
            corpus.append([int(season), int(pno), pid, m.get("name"), m.get("pos"), cnt])
        jdump(ROOT / args.rookie_out,
              {"generated": datetime.date.today().isoformat(), "picks": corpus})
        # The draft -> league index. Published as well as kept in state so a
        # consumer can join drafts to leagues without the CI cache.
        jdump(ROOT / args.draft_index_out,
              {"generated": datetime.date.today().isoformat(),
               "drafts": {d: v for d, v in seen_drafts.items() if v}})
        jdump(sd / "rookie_corpus.json", rookie_corpus)
        jdump(sd / "seen_leagues.json", sorted(seen_leagues))
        jdump(sd / "progress.json", progress)
        jdump(sd / "contrib.json", contrib)
        jdump(sd / "seen_drafts.json", seen_drafts)
        return len(players)

    deadline = t0 + args.max_minutes * 60 if args.max_minutes else None
    last_log = t0
    rate_limited = None
    for lid in mine:
        if deadline and time.time() >= deadline:
            break
        try:
            su, rk = defaultdict(list), defaultdict(list)
            chain = chain_of(lid)
            walked = True
            for clid in chain:
                for d in (get(f"/league/{clid}/drafts") or []):
                    did = d.get("draft_id")
                    if not did or did in seen_drafts or d.get("status") != "complete":
                        continue
                    rounds = (d.get("settings") or {}).get("rounds") or 0
                    startup = rounds >= STARTUP_MIN_ROUNDS
                    dseason = d.get("season")
                    # Read FIRST, mark seen after: a draft marked before its picks
                    # arrive is skipped forever if the fetch fails. An exception
                    # already skips the league for a retry; None (a 404) leaves the
                    # chain out of seen_leagues below, or the walk would stop short
                    # of this draft on the way back.
                    picks = get(f"/draft/{did}/picks")
                    if picks is None:
                        walked = False
                        continue
                    seen_drafts[did] = [clid, dseason,
                                        "startup" if startup else "rookie"]
                    for pk in picks:
                        pid, pno = pk.get("player_id"), pk.get("pick_no")
                        if not (pid and pno):
                            continue
                        if startup:
                            su[pid].append(pno)      # startups: everyone counts
                        elif is_rookie_of(pid, dseason):
                            rk[pid].append(pno)      # rookie bucket: matching class only
                            key = f"{dseason}|{pno}|{pid}"
                            rookie_corpus[key] = rookie_corpus.get(key, 0) + 1
            if walked:
                seen_leagues.update(chain)
            contrib[lid] = merged_contrib(contrib.get(lid), su, rk, time.time())
            progress[lid] = time.time()
            n_done += 1
            if n_done % CHECKPOINT_EVERY == 0:
                flush()
            if args.commit_every and n_done % args.commit_every == 0:
                git_push([args.drafts_out],
                         f"Crawl drafts (partial, {n_done} leagues) "
                         f"{datetime.date.today().isoformat()}")
        except RuntimeError as e:
            # see mode_signals: flush + exit 0, or the CI cache save is lost
            rate_limited = e
            break
        except Exception as e:
            print(f"  skip {lid}: {e}", file=sys.stderr, flush=True)
        if time.time() - last_log >= args.log_every:
            hb(); last_log = time.time()
    flush()
    if rate_limited:
        print(f"[drafts] stopped early: {rate_limited}", file=sys.stderr, flush=True)
    hb("done")


# ----------------------------------------------------------- mode: outcomes ---
def champ_of(bracket):
    """(champion_roster_id, runner_up_roster_id) from a winners bracket.

    The title game is the one carrying placement 1. Sleeper marks it `p: 1`;
    everything else in the bracket is an earlier round or a consolation
    placement. A bracket still in progress has no winner on that game yet.
    """
    for g in bracket or []:
        if g.get("p") == 1:
            return g.get("w"), g.get("l")
    return None, None


def placements_of(winners, ranked):
    """{roster_id: place}, 1 = champion. PLAYOFF RESULT, THEN REGULAR SEASON.

    The winners bracket decides the top: a game with `p: n` places its winner
    nth and its loser (n+1)th. Everyone who missed the playoffs is ordered
    underneath by record — `ranked` is roster_ids by wins then points, Sleeper's
    own standings tiebreak.

    The consolation bracket is deliberately NOT read, so this does not always
    equal `finish` in franchises.json, which does read it. That is a definition,
    not a bug. `place` exists to answer "how bad was this roster", and many
    leagues seed the toilet bowl in reverse for draft position or never contest
    it, so its result is noise against the question. A 5-9 team that wins the
    consolation bracket was not the 7th best roster in the league.

    It also saves one API call per league-season across ~76k leagues.
    """
    place = {}
    for g in winners or []:
        p = g.get("p")
        if not p:
            continue
        if g.get("w"):
            place.setdefault(g["w"], p)
        if g.get("l"):
            place.setdefault(g["l"], p + 1)
    nxt = max(place.values()) + 1 if place else 1
    for rid in ranked:
        if rid not in place:
            place[rid] = nxt
            nxt += 1
    return place


def pick_holdings(rids, traded, nxt, rounds=4):
    """Who holds which of next season's rookie picks, and who sold their own 1st.

    /traded_picks reports only picks that MOVED, as
    {season, round, roster_id: original owner, owner_id: holder now}. So start
    everyone with their own pick in every round and apply the moves: the
    original owner loses it, the current holder gains it. A roster that flipped
    the same pick twice appears once, already resolved to its final owner.
    """
    held = {rid: {r: 1 for r in range(1, rounds + 1)} for rid in rids}
    sold_own_1st = {rid: False for rid in rids}
    for tp in traded or []:
        try:
            if int(tp.get("season") or 0) != nxt:
                continue
        except (TypeError, ValueError):
            continue
        rd, orig, now = tp.get("round"), tp.get("roster_id"), tp.get("owner_id")
        if not rd or rd > rounds or orig not in held or now not in held:
            continue
        held[orig][rd] -= 1
        held[now][rd] += 1
        if rd == 1 and orig != now:
            sold_own_1st[orig] = True
    return held, sold_own_1st


def mode_outcomes(args, t0):
    """Per league-season: who won, what each roster held, what it drafted.

    Why aggregate rather than dump rows: the raw join — every pick and every
    trade tagged with its league — is ~200 MB of JSON at full crawl scale, which
    is a database, not a repo file. So this mode answers the questions in the
    crawler and ships counters, the same trade `mode_signals` already makes.
    The cost is that a NEW question means re-crawling rather than re-querying;
    the questions baked in are the ones in ROW_FIELDS below.

    A chain is walked oldest-first so `drafted_by` accumulates forward: a 2025
    roster's homegrown share correctly counts a player it drafted in 2022.
    """
    sd = Path(args.state)
    progress = read_json_optional(sd / "progress.json", {})       # entry lid -> last ts
    rows = read_json_optional(sd / "rows.json", {})               # "lid|season" -> row
    pmeta = load_players_nfl(sd)                     # {pid: {exp, name, pos, dob}}
    tier_idx, franchise_from = tier_index(pmeta)     # season tiers + career flag
    print(f"[outcomes] tier index: {len(tier_idx)} player-seasons, "
          f"{len(franchise_from)} franchise careers", file=sys.stderr, flush=True)
    league_list = read_json_optional(ROOT / args.leagues_out, {}).get("leagues", [])
    mine = [lid for lid in league_list
            if shard_of(lid, args.nshards) == args.shard
            and not fresh(progress.get(lid), args.cooldown_days)]
    n_done = 0
    counters = lambda: {"shard": f"{args.shard}/{args.nshards}",
                        "todo": len(mine) - n_done, "done": n_done,
                        "league_seasons": len(rows)}
    hb = make_heartbeat(t0, counters)
    print(f"[outcomes] shard {args.shard}/{args.nshards}: {len(mine)} leagues due "
          f"of {len(league_list)}", file=sys.stderr, flush=True)

    def flush():
        jdump(sd / "progress.json", progress)
        jdump(sd / "rows.json", rows)
        jdump(ROOT / (args.outcomes_out.replace(".json", f"_{args.shard}.json")),
              {"generated": datetime.date.today().isoformat(), "shard": args.shard,
               "nshards": args.nshards, "rows": list(rows.values())})
        jdump(ROOT / (args.outcome_signals_out.replace(".json", f"_{args.shard}.json")),
              summarize_outcomes(rows.values(), args.shard, args.nshards))
        return len(rows)

    deadline = t0 + args.max_minutes * 60 if args.max_minutes else None
    last_log = t0
    rate_limited = None
    for lid in mine:
        if deadline and time.time() >= deadline:
            break
        try:
            # walk back to the founding league, newest first, then reverse
            chain, guard, node = [], set(), lid
            while node and node not in guard and len(chain) < MAX_CHAIN:
                guard.add(node)
                lg = get(f"/league/{node}")
                if not lg:
                    break
                chain.append((node, lg))
                if int(lg.get("season") or 0) <= FIRST_CLASS:
                    break
                node = lg.get("previous_league_id")
            # The FRANCHISE key. A league_id is one season, so a chain's seasons
            # all carry different ids — grouping rows by `lid` gives one season
            # per group and no cross-season sequence can ever form (this is why
            # the first trial reported zero turnarounds in a league that had a
            # 12th-to-1st). The founding id is the oldest node: stable across
            # seasons and across runs, since a new season prepends to the chain.
            founding = chain[-1][0] if chain else lid
            drafted_by = {}                          # pid -> roster_id, chain-wide
            for node, lg in reversed(chain):
                season = int(lg.get("season") or 0)
                # harvest drafts first: they feed this season AND later ones
                for d in (get(f"/league/{node}/drafts") or []):
                    did = d.get("draft_id")
                    if not did or d.get("status") != "complete":
                        continue
                    for pk in (get(f"/draft/{did}/picks") or []):
                        pid, rid = pk.get("player_id"), pk.get("roster_id")
                        if pid and rid:
                            drafted_by.setdefault(pid, rid)
                if lg.get("status") != "complete":
                    continue                         # in-progress: no outcome yet
                rosters = get(f"/league/{node}/rosters") or []
                if not rosters:
                    continue
                rids = [r.get("roster_id") for r in rosters if r.get("roster_id")]
                bracket = get(f"/league/{node}/winners_bracket")
                cw, cl = champ_of(bracket)
                # how many teams made the playoffs, from the bracket's own
                # participants. Needed to say whether a roster made it, which
                # `place` alone cannot: 6th is in a 6-team field and out of a 4.
                n_playoff = len({r for g in (bracket or [])
                                 for r in (g.get("t1"), g.get("t2")) if r})
                rec = {r.get("roster_id"): (r.get("settings") or {}) for r in rosters}
                # A tie is half a win, matching build_site_data's `standing` —
                # the two rankings must agree or crawl placements drift from
                # the published `finish`.
                ranked = sorted(rids, key=lambda i: (-((rec[i].get("wins") or 0)
                                                       + 0.5 * (rec[i].get("ties") or 0)),
                                                     -float(rec[i].get("fpts") or 0)))
                place = placements_of(bracket, ranked)
                held, sold1 = pick_holdings(
                    rids, get(f"/league/{node}/traded_picks"), season + 1)
                out = []
                for r in rosters:
                    rid = r.get("roster_id")
                    if not rid:
                        continue
                    st = r.get("settings") or {}
                    players = [p for p in (r.get("players") or [])]
                    own = sum(1 for p in players if drafted_by.get(p) == rid)
                    h = held.get(rid, {})
                    # roster construction: shape and age, both from the cached
                    # player map, so they cost no extra calls
                    pos = defaultdict(int)
                    start = defaultdict(int)
                    elite = defaultdict(int)
                    fran = defaultdict(int)
                    exp_sum = exp_n = 0
                    for p in players:
                        m = pmeta.get(p) or {}
                        if m.get("pos"):
                            pos[m["pos"]] += 1
                        if m.get("exp") is not None:
                            exp_sum += m["exp"]
                            exp_n += 1
                        # THIS season: starter-grade, and elite within that
                        t = tier_idx.get((season, p))
                        if t:
                            tp, w = t
                            if w >= FRANCHISE_BAR[tp]:
                                start[tp] += 1
                                if w >= ELITE_BAR[tp]:
                                    elite[tp] += 1
                        # CAREER: three qualifying seasons, as of this season
                        fs = franchise_from.get(p)
                        if fs is not None and fs <= season and m.get("pos"):
                            fran[m["pos"]] += 1
                    slots = slot_wars(players, tier_idx, season)
                    out.append([rid, st.get("wins", 0), st.get("losses", 0),
                                round(float(st.get("fpts", 0) or 0)),
                                h.get(1, 0), h.get(2, 0), h.get(3, 0), h.get(4, 0),
                                0 if sold1.get(rid) else 1, own, len(players),
                                place.get(rid, 0),
                                pos["QB"], pos["RB"], pos["WR"], pos["TE"],
                                exp_sum, exp_n,
                                start["QB"], start["RB"], start["WR"], start["TE"],
                                elite["QB"], elite["RB"], elite["WR"], elite["TE"],
                                fran["QB"], fran["RB"], fran["WR"], fran["TE"],
                                *slots])
                rows[f"{node}|{season}"] = {
                    "lid": node, "chain": founding, "season": season,
                    "teams": lg.get("total_rosters"),
                    "playoff_teams": n_playoff,
                    "sf": is_superflex(lg), "champ": cw, "runner": cl,
                    "rosters": out,
                }
            progress[lid] = time.time()
            n_done += 1
            if n_done % CHECKPOINT_EVERY == 0:
                flush()
        except RuntimeError as e:
            # see mode_signals: flush + exit 0, or the CI cache save is lost
            rate_limited = e
            break
        except Exception as e:
            print(f"  skip {lid}: {e}", file=sys.stderr, flush=True)
        if time.time() - last_log >= args.log_every:
            hb(); last_log = time.time()
    flush()
    if rate_limited:
        print(f"[outcomes] stopped early: {rate_limited}", file=sys.stderr, flush=True)
    hb("done")
    print(f"[outcomes] shard {args.shard}: {n_done} leagues, {len(rows)} league-seasons",
          file=sys.stderr, flush=True)


# ROW_FIELDS / SLOT_FIELDS / LINEUP_SLOTS / LEAGUE_YEAR_CAP now live in
# crawl_schema.py, imported at the top and re-exported by that import: every
# consumer of this corpus reads the layout from one file instead of restating it.
ELITE_CAP = 3            # 3 means "3 or more" — deeper buckets are too thin
F = {name: i for i, name in enumerate(ROW_FIELDS)}
TURN_HORIZON = 5          # seasons to look ahead from a bottom-third finish


def summarize_outcomes(rows, shard, nshards):
    """The benchmark answers, small enough to commit.

    EVERYTHING here is a count or a sum, never a rate. The four shards are
    merged by adding their counters, and a mean of means is not a mean — so a
    consumer divides at the end. `<x>_sum` over `<x>_n` is the pattern.

    Grouping by league is shard-safe: shard_of() keys on league_id, so every
    season of a league lands in the same shard and no cross-season sequence is
    ever split across two files.
    """
    agg = defaultdict(int)
    # Keyed on the FRANCHISE chain, never `lid` — one league_id is one season.
    by_league = defaultdict(dict)          # chain -> {season: {rid: row}}
    champ_of_season, playoff_teams = {}, {}
    for row in rows:
        rs = row.get("rosters") or []
        champ = row.get("champ")
        # Rows written before a column was added are the wrong width, and
        # indexing one by F[...] reads a neighbouring field or raises. The
        # crawler's state and the CI cache both outlive a schema change, so
        # drop stale rows rather than trusting their shape; the league is
        # re-crawled on its next cooldown and comes back at full width.
        rs = [r for r in rs if len(r) == len(ROW_FIELDS)]
        if not rs:
            continue
        chain = row.get("chain") or row.get("lid")
        by_league[chain][row.get("season")] = {r[F["rid"]]: r for r in rs}
        champ_of_season[(chain, row.get("season"))] = champ
        playoff_teams[(chain, row.get("season"))] = row.get("playoff_teams")
        if champ is None:
            continue
        agg["league_seasons"] += 1
        c = {r[F["rid"]]: r for r in rs}.get(champ)
        if not c:
            continue
        agg["champs"] += 1
        # THE FIELD IS THE REST OF THE PLAYOFF BRACKET — not the league, and not
        # the league including the champion. It used to be `rs`, every roster,
        # champion included, which answered "how does a title team compare to a
        # random team" when the question being asked is "what beat the teams it
        # actually had to beat". Including the champion in its own comparison
        # also damps every edge toward zero, and the damping is worst in the
        # small-slot figures where one roster is a meaningful share of the mean.
        # `place` orders playoff teams first (see placements_of), so a roster
        # made the bracket iff place <= playoff_teams — `place` alone cannot say
        # it, since 6th is in a 6-team field and out of a 4.
        n_pt = playoff_teams.get((chain, row.get("season"))) or 0
        # An empty field (no bracket recorded) contributes nothing to the field
        # counters, but must NOT skip the champion or the position-stacking
        # denominators below — those are league-wide questions.
        field = [r for r in rs
                 if r[F["rid"]] != champ and n_pt and r[F["place"]] <= n_pt]
        agg["champ_kept_own_1st"] += c[F["kept_own_1st"]]
        agg["champ_r1_held"] += c[F["held_r1"]]
        agg["field_r1_held"] += sum(r[F["held_r1"]] for r in field)
        agg["field_rosters"] += len(field)
        picks = sum(c[F["held_r1"]:F["held_r4"] + 1])
        agg["champ_net_picks"] += picks - 4
        agg["champ_bought"] += 1 if picks > 4 else 0
        agg["champ_sold"] += 1 if picks < 4 else 0
        # --- does stacking a position win? -----------------------------------
        # P(champion | k elite players at a position) needs both halves of the
        # fraction, so every roster contributes to a denominator and only the
        # champion to a numerator. Bucketed at ELITE_CAP because "4 elite RBs"
        # is a handful of rosters league-wide.
        for r in rs:
            for tier in ("start", "elite", "fran"):
                for p in ("qb", "rb", "wr", "te"):
                    k = min(r[F[f"{tier}_{p}"]], ELITE_CAP)
                    agg[f"{p}_{tier}{k}_rosters"] += 1
                    if r[F["rid"]] == champ:
                        agg[f"{p}_{tier}{k}_champs"] += 1
        # --- what a title lineup was worth, slot by slot ----------------------
        # Sums and counts so shards add; the consumer divides. Champion and
        # field share the denominator convention so the two are comparable.
        for tag, group in (("champ", [c]), ("field", field)):
            for r in group:
                for i, key in enumerate(SLOT_FIELDS):
                    agg[f"{tag}_{key}_sum"] += round(r[F[key]] * 1000)
                agg[f"{tag}_slot_n"] += 1
        # --- roster construction: champion vs the field it beat ---------------
        for tag, group in (("champ", [c]), ("field", field)):
            for r in group:
                agg[f"{tag}_roster_sum"] += r[F["roster_n"]]
                agg[f"{tag}_roster_n"] += 1
                agg[f"{tag}_homegrown_sum"] += r[F["homegrown_n"]]
                for p in ("qb", "rb", "wr", "te"):
                    agg[f"{tag}_{p}_sum"] += r[F[p]]
                agg[f"{tag}_exp_sum"] += r[F["exp_sum"]]
                agg[f"{tag}_exp_n"] += r[F["exp_n"]]
    # --- league year, playoff persistence, and how rosters are built ---------
    # `chain` groups a franchise's seasons, so year 1 is the founding season.
    # Dynasty rosters start fully drafted (a startup draft) and are traded away
    # from that over time, so the drafted share is only meaningful against the
    # league's OWN age, not the calendar.
    for chain, seasons in by_league.items():
        yrs = sorted(seasons)
        for i, y in enumerate(yrs):
            year = min(i + 1, LEAGUE_YEAR_CAP)
            champ = champ_of_season.get((chain, y))
            pt = playoff_teams.get((chain, y)) or 0
            # Same "field" as the slot and construction blocks above: the rest
            # of the bracket. The Insights table puts these two columns side by
            # side as champion-vs-field, so they have to mean the same thing in
            # both. A season with no bracket contributes neither column.
            for rid, r in seasons[y].items():
                if rid == champ:
                    tag = "champ"
                elif pt and r[F["place"]] <= pt:
                    tag = "field"
                else:
                    continue
                agg[f"y{year}_{tag}_homegrown_sum"] += r[F["homegrown_n"]]
                agg[f"y{year}_{tag}_roster_sum"] += r[F["roster_n"]]
                agg[f"y{year}_{tag}_n"] += 1
            agg[f"y{year}_league_seasons"] += 1
            # playoff persistence needs the NEXT season to exist
            if i + 1 >= len(yrs) or not pt:
                continue
            nxt_pt = playoff_teams.get((chain, yrs[i + 1])) or 0
            if not nxt_pt:
                continue
            for rid, r in seasons[y].items():
                nxt = seasons[yrs[i + 1]].get(rid)
                if not nxt or not r[F["place"]] or not nxt[F["place"]]:
                    continue
                was = r[F["place"]] <= pt
                now = nxt[F["place"]] <= nxt_pt
                agg["made_playoffs" if was else "missed_playoffs"] += 1
                if was and now:
                    agg["playoff_stayed"] += 1
                elif not was and now:
                    agg["missed_then_made"] += 1
                    # how the climbers were built, vs those who stayed out
                    agg["climber_homegrown_sum"] += nxt[F["homegrown_n"]]
                    agg["climber_roster_sum"] += nxt[F["roster_n"]]
                    agg["climber_n"] += 1
                elif not was and not now:
                    agg["stuck_homegrown_sum"] += nxt[F["homegrown_n"]]
                    agg["stuck_roster_sum"] += nxt[F["roster_n"]]
                    agg["stuck_n"] += 1

    # --- turnaround: how long from the bottom third to the top ---------------
    # For every roster-season finishing in the bottom third, look forward up to
    # TURN_HORIZON seasons and record when it first reached a title / the top
    # third. A run that never gets there inside the horizon is censored, not
    # zero — counted separately so a consumer can report "x% within n years"
    # instead of silently averaging away the failures.
    for lid, seasons in by_league.items():
        yrs = sorted(seasons)
        n_teams = max((len(seasons[y]) for y in yrs), default=0)
        # Thirds are meaningless below four teams, so the bottom-third analysis
        # is skipped there — but place movement is not, and used to be skipped
        # with it because both sat under the same guard.
        bottom, top = ((n_teams - n_teams // 3, n_teams // 3) if n_teams >= 4
                       else (n_teams + 1, 0))
        for i, y in enumerate(yrs):
            # How many future seasons this finish actually HAS. Without this the
            # denominator is a lie: in a 34-chain sample, 136 of 348 bottom
            # finishes were the newest season of their league and could not
            # recover even in principle, and only 4 had a full five years ahead.
            # Counting those as failures reported 6% when the answer was
            # unknown. Everything below is keyed by room so a consumer divides
            # like-for-like: rate at k years = to_title_within_<k> / room_<k>.
            room = min(TURN_HORIZON, len(yrs) - 1 - i)
            for rid, r in seasons[y].items():
                pl = r[F["place"]]
                if not pl or pl <= bottom:
                    continue
                agg["bottom_finishes"] += 1
                if not room:
                    agg["bottom_no_room"] += 1
                    continue
                won = topped = 0
                for k in range(1, room + 1):
                    nxt = seasons[yrs[i + k]].get(rid)
                    if not nxt or not nxt[F["place"]]:
                        continue
                    if not topped and nxt[F["place"]] <= top:
                        topped = k
                    if not won and nxt[F["place"]] == 1:
                        won = k
                    if won:
                        break
                for k in range(1, room + 1):
                    agg[f"room_{k}"] += 1
                    if won and won <= k:
                        agg[f"to_title_within_{k}"] += 1
                    if topped and topped <= k:
                        agg[f"to_top_within_{k}"] += 1
                if won:
                    agg["bottom_to_title"] += 1
                    agg["bottom_to_title_years"] += won
                    if won == 1:
                        agg["last_to_first"] += 1
                else:
                    agg["bottom_to_title_censored"] += 1
                if topped:
                    agg["bottom_to_top"] += 1
                    agg["bottom_to_top_years"] += topped
                else:
                    agg["bottom_to_top_censored"] += 1
        # one-year place movement, for the distribution of ordinary swings
        for i in range(len(yrs) - 1):
            a, b = seasons[yrs[i]], seasons[yrs[i + 1]]
            for rid, r in a.items():
                nxt = b.get(rid)
                if not nxt or not r[F["place"]] or not nxt[F["place"]]:
                    continue
                agg["move_n"] += 1
                agg["move_abs_sum"] += abs(r[F["place"]] - nxt[F["place"]])
                agg["move_up_sum"] += max(0, r[F["place"]] - nxt[F["place"]])
    return {
        "generated": datetime.date.today().isoformat(),
        "shard": shard, "nshards": nshards,
        "horizon": TURN_HORIZON,
        "counts": dict(agg),
        "row_fields": ROW_FIELDS,
        "note": "counts and sums only — merge shards by adding, divide last",
    }


def main():
    ap = argparse.ArgumentParser(description="stateful sharded dynasty crawler")
    ap.add_argument("--mode", choices=["signals", "trades", "drafts", "outcomes"],
                    required=True)
    ap.add_argument("--state", required=True, help="state dir (persisted via CI cache)")
    ap.add_argument("seeds", nargs="*", help="signals: seed league_ids (default: Big Dog chain)")
    ap.add_argument("--season")
    ap.add_argument("--cooldown-days", type=float, default=7.0)
    ap.add_argument("--max-leagues", type=int, default=1000000, help="signals: visit cap per run")
    ap.add_argument("--max-minutes", type=float, default=0, help="self-stop budget (0 = none)")
    ap.add_argument("--teams", type=int, default=12, help="signals: only count N-team leagues (0=any)")
    ap.add_argument("--any-qb", action="store_true", help="signals: also count non-superflex")
    ap.add_argument("--league-type", choices=["dynasty", "redraft"], default="dynasty",
                    help="signals: which league population to crawl. redraft "
                         "(settings.type 0) exists to give CVI win-now roster%%/"
                         "start%% uncontaminated by dynasty stashing; it keeps "
                         "the same 12-team superflex format filter and writes "
                         "to the *_redraft.json outputs by default")
    ap.add_argument("--trade-weeks", type=int, default=18)
    ap.add_argument("--trade-retain-days", type=float, default=30.0,
                    help="trades: drop trades older than this from the state and "
                         "the corpus (0 keeps everything). dynasty_movers reads a "
                         "trailing 7 days, so this must stay above its --window-days")
    ap.add_argument("--shard", type=int, default=0, help="trades: this shard index")
    ap.add_argument("--nshards", type=int, default=1, help="trades: total shards")
    ap.add_argument("--commit-every", type=int, default=0,
                    help="signals/drafts: git commit+push outputs every N counted "
                         "leagues (0 = only at end)")
    ap.add_argument("--start-backfill", action="store_true",
                    help="signals: REBUILD the season's start%% from week 1. Clears "
                         "the accumulator and re-reads every finished week of every "
                         "counted league (about nine calls a league mid-season). "
                         "Does nothing once the accumulator already starts at week 1.")
    ap.add_argument("--log-every", type=float, default=10.0)
    ap.add_argument("--signals-out", default="data/league_signals.json")
    ap.add_argument("--leagues-out", default="data/crawl_leagues.json")
    ap.add_argument("--trades-out", default="data/trade_corpus.json")
    ap.add_argument("--drafts-out", default="data/draft_signals.json")
    ap.add_argument("--draft-index-out", default="data/draft_index.json",
                    help="drafts: draft_id -> [league_id, season, kind]")
    # raw rows are artifact-only (large); the signals file is the committed one
    ap.add_argument("--outcomes-out", default="data/outcome_corpus.json")
    ap.add_argument("--outcome-signals-out", default="data/outcome_signals.json")
    # separate flag so a bounded trial run can write somewhere harmless instead
    # of overwriting the committed corpus with a partial sample
    ap.add_argument("--rookie-out", default="data/rookie_pick_corpus.json")
    args = ap.parse_args()
    if args.league_type == "redraft":
        # Only the signals lane has a redraft meaning today. The trades/drafts/
        # outcomes corpora price DYNASTY assets; feeding them redraft leagues
        # would silently pollute committed corpora, so refuse rather than allow.
        if args.mode != "signals":
            sys.exit("--league-type redraft is signals-only (the other corpora are dynasty-priced)")
        # Retarget the DEFAULT outputs so a redraft lane can never clobber the
        # dynasty files by omission. Explicit --signals-out/--leagues-out still win.
        if args.signals_out == "data/league_signals.json":
            args.signals_out = "data/league_signals_redraft.json"
        if args.leagues_out == "data/crawl_leagues.json":
            args.leagues_out = "data/crawl_leagues_redraft.json"
    state = get("/state/nfl") or {}
    args.season = args.season or state.get("season")
    args.season_type = state.get("season_type")     # only "regular" feeds start%
    args.week = (state.get("week") if args.season_type == "regular" else 0) or 0
    if not args.season:
        sys.exit("could not resolve season; pass --season")
    t0 = time.time()
    {"signals": mode_signals, "trades": mode_trades, "drafts": mode_drafts,
     "outcomes": mode_outcomes}[args.mode](args, t0)


if __name__ == "__main__":
    main()
