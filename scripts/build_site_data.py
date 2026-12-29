#!/usr/bin/env python3
"""
build_site_data.py — turn a sleeper_pull.py dump (+ sleeper_war.py analysis)
into the compact JSON files the website reads. Run AFTER those two scripts.

  python scripts/build_site_data.py --data sleeper_data --out data

Outputs:
  data/meta.json                seasons list, league name, updated timestamp
  data/players_min.json         player_id -> [name, pos, NFL team, espn_id?] (only ids used)
  data/<season>/summary.json    season table: WAR/WAA/gp/pts/ppg per player
  data/<season>/teams.json      fantasy teams: manager, record, roster
  data/<season>/weekly.json     player_id -> [[week, pts, pAA, pAR, WAA, WAR], ...]
"""
import argparse, csv, json, re, statistics, sys, time
from pathlib import Path

from crawl_schema import tep_class
from ioutil import atomic_write, read_json, read_json_optional
from sleeper_war import FLEX_ORDER, FLEX_SLOTS, NON_STARTING_SLOTS, core_position

ALLOW_EMPTY = False   # set by --allow-empty

# Hand-assigned URL aliases, keyed by founding league_id. Set one here to
# override the name-derived default; leave a league out and it gets
# "<slugified-name>-<last 4 of key>".
ALIASES = {
    "814608002207334400": "big-dog",           # Big Dog Dynasty
    "1001613650664165376": "pineapple-pizza",  # Pineapple Pizza FFL (redraft)
}

# Sleeper settings.type -> what kind of league this is. The site keys real
# behavior off this (redraft hides market values, franchises key by owner),
# so it is derived from the league itself, never hand-set.
LEAGUE_KIND = {0: "redraft", 1: "keeper", 2: "dynasty"}

def slugify(s):
    return re.sub(r"-+", "-", re.sub(r"[^a-z0-9]+", "-", (s or "").lower())).strip("-") or "league"

def site_pos(p):
    """The position the site files a player-map record under: the WAR engine's
    rule, so a DB/WR or an FB/RB carries the position he accrues WAR at, and
    the raw `position` (K, DEF, a pure defender) when no core one applies.
    week_odds.py's pos_of reads this column out of players_min.json."""
    return core_position(p) or p.get("position")

def future_pick_seasons(newest, farthest, drafts):
    """The draft classes picks_owned.json lists, oldest first.

    The newest season's own class is still a tradeable pick until that season's
    draft has run. Starting at newest+1 made the next class vanish between the
    rollover and the rookie draft, the same Feb-May gap trade_analysis.py's
    `drafted_seasons` guards."""
    drafted = any(d.get("status") == "complete" for d in drafts or [])
    return list(range(int(newest) + (1 if drafted else 0), int(farthest) + 1))

def call_bracket(br, pts_of, ps_start):
    """Sleeper's bracket with the games it has not called yet called from the
    final scores. Returns (games, called): `games` are copies in Sleeper's own
    shape, `called` lists (week, t1, t2, winner) for each one decided here.

    WHY (Max, 2026-12-29). Sleeper scores a week and marks its bracket games
    decided in two separate steps, a day or so apart. On the Tuesday after a
    playoff week the frozen week dump is final while `w` is still null, so the
    site had a finished semifinal with no winner and a title game with no
    teams, and playoff_wpa.py tripped its efficiency assert on a game that had
    a score and no result. The scores are in hand, so the game is called here.

    The rule is the one playoffTree.ts and week_odds.scored_playoff_games
    already use, so the three agree:

      * a game is called only when BOTH sides have points for its week.
        `pts_of` reads the frozen week dumps, and sleeper_pull freezes a week
        only once all of it is played, so a live week is never called;
      * the higher score wins. Level on points is NOT called: Sleeper's
        tiebreak decides that one and its bracket will say;
      * an empty side is filled from `t1_from` / `t2_from` once the game it
        points at is decided, which is how the final gets its two teams;
      * anything Sleeper HAS published is kept as is. A game is only ever
        called while its `w` is null, so when Sleeper posts a result (a stat
        correction that flips a close one included) the next build takes
        Sleeper's.

    Checked against every finished season on file: blanking 2022-2025 and
    calling all 56 winners- and losers-bracket games from scores alone
    reproduces Sleeper's own brackets exactly."""
    games = [dict(m) for m in br or []]
    by_m = {g.get("m"): g for g in games}
    called = []
    for g in sorted(games, key=lambda g: (g["r"], g["m"])):
        for side in ("t1", "t2"):
            src = g.get(side + "_from")
            if g.get(side) is None and isinstance(src, dict):
                for key in ("w", "l"):
                    feeder = by_m.get(src.get(key))
                    if feeder and feeder.get(key) is not None:
                        g[side] = feeder[key]
        if g.get("w") is not None:
            continue
        t1, t2 = g.get("t1"), g.get("t2")
        if not isinstance(t1, int) or not isinstance(t2, int):
            continue
        wk = ps_start + g["r"] - 1
        a, b = pts_of(t1, wk), pts_of(t2, wk)
        if a is None or b is None or a == b:
            continue
        g["w"], g["l"] = (t1, t2) if a > b else (t2, t1)
        called.append((wk, t1, t2, g["w"]))
    return games, called

def guard_write(path, obj, content=None):
    """Write JSON, but refuse to replace a non-empty committed file with empty
    output — that's how a run against a missing/partial dump silently empties
    the site (it has happened). `content` overrides what emptiness is judged
    on when the written object is a wrapper. --allow-empty skips the check."""
    gauge = obj if content is None else content
    if not gauge and not ALLOW_EMPTY and Path(path).exists():
        try:
            old = json.loads(Path(path).read_text(encoding="utf-8"))
        except (ValueError, OSError):
            old = None
        if old:
            raise SystemExit(
                f"refusing to overwrite non-empty {path} with empty output — "
                "did sleeper_pull.py / sleeper_war.py run against this --data "
                "dir? (--allow-empty to override)")
    # compact separators everywhere: these files are fetched by the site, and
    # the default ", "/": " separators were 10-14% of their bytes
    atomic_write(path, json.dumps(obj, separators=(",", ":")))

def read_registry(root_out):
    """data/leagues.json, or {} when there is none yet (the first league ever
    built). A registry that EXISTS and does not parse raises.

    It used to read as {} as well, and that is the one way the merge below
    deletes a league: with no entries to carry forward, the file was rewritten
    holding only the league being built, `default` reassigned to it — and
    guard_write let it through, because the output was not empty."""
    return read_json_optional(Path(root_out) / "leagues.json", {})


def main():
    global ALLOW_EMPTY
    ap = argparse.ArgumentParser()
    ap.add_argument("--data", default="sleeper_data")
    ap.add_argument("--out", default="data")
    ap.add_argument("--allow-empty", action="store_true",
                    help="permit overwriting non-empty outputs with empty ones "
                         "(deliberate resets only)")
    args = ap.parse_args()
    ALLOW_EMPTY = args.allow_empty
    root, root_out = Path(args.data), Path(args.out)
    root_out.mkdir(parents=True, exist_ok=True)
    # `out` is the LEAGUE directory. The founding id isn't known until the
    # seasons are walked, so it starts flat and is repointed below, before
    # anything is written.
    out = root_out

    players = read_json(root / "players.json")
    used_ids, seasons, league_name = set(), [], "League"
    roster_positions, taxi_slots, league_tep = [], 0, ""
    league_kind = "dynasty"       # overwritten from settings.type per season
    latest_with_data = None
    chain = {}            # season -> league_id
    prev_of = {}          # league_id -> previous_league_id (None at the founder)
    commissioners = []    # [{user_id, name}] from the newest season
    members = []          # every user_id in the newest season
    pts_min, pts_max = 0.0, 0.0   # league-wide extremes of any single weekly score
    own = {}          # player_id -> [(sortkey, season, week, text), ...]
    # (league_id, roster_id) whose Sleeper owner had no team/display name that
    # year. Keyed by the SEASON's league_id, not the season string — a second
    # league's 2023 roster 9 is a different team and must not inherit this.
    name_override = {("916360462835634176", 9): "PicklesPapa"}   # Big Dog 2023
    # Franchise identity is LEAGUE-KIND dependent (settled with Max,
    # 2026-08-31, after Pineapple Pizza's all-time board credited departed
    # owners' records to whoever holds their roster slot now):
    #
    #   dynasty  franchise = the roster slot. A dynasty team outlives its
    #            manager — key by roster_id, exactly as before.
    #   redraft/keeper  franchise = the PERSON. Owners churn and a new owner
    #            inheriting roster 7 is a new franchise — key by owner user_id
    #            (falling back to "r<rid>" for a season with no owner on file).
    #
    # Every season entry records the rid held THAT year, so per-season joins
    # (matchups, drafts, trades) survive both keyings.
    franchises = {}   # fkey -> {seasons:[...], tx:[...]}
    def fr(key):
        return franchises.setdefault(str(key), {"seasons": [], "tx": []})

    season_dirs = sorted(d for d in root.iterdir()
                         if d.is_dir() and (d / "league.json").exists())
    # pre-flight, before ANY write: a season with scored matchup weeks must
    # have its analysis CSV, or summary/weekly would come out empty mid-run
    if not ALLOW_EMPTY:
        for sdir in season_dirs:
            sn = read_json(sdir / "league.json")["season"]
            has_weeks = (sdir / "matchups").exists() and \
                any((sdir / "matchups").glob("week_*.json"))
            if has_weeks and not (root / "analysis" / f"waa_war_{sn}.csv").exists():
                raise SystemExit(
                    f"{sdir} has scored matchup weeks but {root}/analysis/"
                    f"waa_war_{sn}.csv is missing — run sleeper_war.py first "
                    "(--allow-empty to override)")

    # League identity, resolved before ANY write. Sleeper mints a new league_id
    # each season and chains them backward; the founder (previous_league_id is
    # null) is the only id that never moves, so it keys the directory.
    for sdir in season_dirs:
        lg = read_json(sdir / "league.json")
        chain[lg["season"]] = lg["league_id"]
        prev_of[lg["league_id"]] = lg.get("previous_league_id")
    founder = next((lid for lid, prev in prev_of.items() if not prev), None)
    if founder is None:
        # No season on disk is the founding one, so the key below is a GUESS —
        # and the wrong guess mints a second data/leagues/<id>/ tree plus a
        # duplicate registry entry for a league that already exists. Legitimate
        # for a --no-history or partial dump, which is why it isn't fatal, but
        # it must never happen quietly in the pipeline.
        founder = chain[min(chain)] if chain else ""
        if founder:
            print(f"!! WARNING: no season has a null previous_league_id — "
                  f"falling back to the earliest dumped season ({min(chain)}, "
                  f"league {founder}) as the founder key. Output lands under "
                  f"data/leagues/{founder}/ and registers as a SEPARATE league. "
                  f"Expected only for --no-history / a partial dump; a full "
                  f"pull must reach the founding season.", file=sys.stderr)
    if founder:
        out = root_out / "leagues" / founder
        out.mkdir(parents=True, exist_ok=True)
    # kind is resolved BEFORE the season walk because franchise keying depends
    # on it (see `franchises` above) — the newest season's settings.type wins,
    # so a league that converts is judged by what it is now.
    if season_dirs:
        newest = read_json(season_dirs[-1] / "league.json")
        league_kind = LEAGUE_KIND.get((newest.get("settings") or {}).get("type"), league_kind)

    for sdir in season_dirs:
        league = read_json(sdir / "league.json")
        season = league["season"]
        league_name = league.get("name", league_name)
        # newest season's lineup shape wins — the site uses it to build an
        # optimal-lineup view (starters vs bench) from roster WAR
        roster_positions = league.get("roster_positions") or roster_positions
        taxi_slots = (league.get("settings") or {}).get("taxi_slots", taxi_slots)
        # newest season's scoring wins too: which KTC column prices this league
        league_tep = tep_class(league)
        sout = out / season
        sout.mkdir(exist_ok=True)

        # --- teams ---
        # sleeper_pull require()s both non-null before it saves them
        rosters = read_json(sdir / "rosters.json")
        user_list = read_json(sdir / "users.json")
        users = {u["user_id"]: u for u in user_list}
        commissioners = [{"user_id": u["user_id"],
                          "name": u.get("display_name") or "?"}
                         for u in user_list if u.get("is_owner")] or commissioners
        # every member, not just commissioners: these are the anchors
        # sleeper_pull uses to notice a rollover, and any one of them can see
        # the new league. Keeping all twelve means the walk survives the
        # commissioner handing over or leaving.
        members = [u["user_id"] for u in user_list if u.get("user_id")] or members
        # this season's franchise key per roster slot (see `franchises` above)
        fkey_of = {r["roster_id"]: (str(r.get("owner_id") or f"r{r['roster_id']}")
                                    if league_kind != "dynasty" else str(r["roster_id"]))
                   for r in rosters}
        teams = []
        for r in rosters:
            u = users.get(r.get("owner_id") or "", {})
            meta = u.get("metadata") or {}
            st = r.get("settings") or {}
            plist = r.get("players") or []
            used_ids.update(plist)
            teams.append({
                "roster_id": r["roster_id"],
                # the franchise this roster belongs to THIS season — what a
                # link to /franchise/<key> must carry, since a redraft rid is
                # not an identity
                "fkey": fkey_of[r["roster_id"]],
                "team": name_override.get((league["league_id"], r["roster_id"])) or meta.get("team_name")
                        or u.get("display_name") or f"Team {r['roster_id']}",
                "manager": name_override.get((league["league_id"], r["roster_id"]), u.get("display_name", "?")),
                # THE TEAM'S PICTURE (Max, 2026-09-08): the custom team logo
                # Sleeper keeps as a full URL in the user's league metadata,
                # falling back to the user's own avatar on Sleeper's CDN. None
                # when the owner has neither (or the slot is orphaned), and the
                # front end draws nothing rather than a placeholder.
                "avatar": meta.get("avatar")
                          or (f"https://sleepercdn.com/avatars/thumbs/{u['avatar']}"
                              if u.get("avatar") else None),
                "wins": st.get("wins", 0), "losses": st.get("losses", 0), "ties": st.get("ties", 0),
                "fpts": round(st.get("fpts", 0) + st.get("fpts_decimal", 0) / 100, 1),
                # MAX PF (Max, 2026-09-09): Sleeper's potential points — what
                # the roster would have scored with its best lineup every
                # week. Absent from older seasons' settings; null then.
                "ppts": (round(st["ppts"] + st.get("ppts_decimal", 0) / 100, 1)
                         if st.get("ppts") is not None else None),
                "players": plist,
                "starters": r.get("starters") or [],
                "taxi": r.get("taxi") or [], "reserve": r.get("reserve") or [],
            })
        guard_write(sout / "teams.json", teams)

        # --- summary + weekly (only exist for seasons with scored weeks) ---
        acsv = root / "analysis" / f"waa_war_{season}.csv"
        summary = []
        vowp_of = {}          # pid -> season VoWP (blank/absent for pre-VoWP dumps)
        if acsv.exists():
            with open(acsv, encoding="utf-8") as f:
                for row in csv.DictReader(f):
                    used_ids.add(row["player_id"])
                    summary.append([row["player_id"], row["pos"], int(row["gp"]),
                                    float(row["pts"]), float(row["ppg"]),
                                    float(row["WAA"]), float(row["WAR"])])
                    vw = row.get("VoWP")
                    if vw not in (None, ""):
                        vowp_of[row["player_id"]] = float(vw)
        wcsv = root / "analysis" / f"weekly_detail_{season}.csv"
        weekly = {}
        if wcsv.exists():
            with open(wcsv, encoding="utf-8") as f:
                for row in csv.DictReader(f):
                    weekly.setdefault(row["player_id"], []).append(
                        [int(row["week"]), float(row["pts"]),
                         float(row["pts_above_avg"]), float(row["pts_above_repl"]),
                         float(row["WAA_week"]), float(row["WAR_week"])])
        guard_write(sout / "weekly.json", weekly)
        for rows_w in weekly.values():
            for w in rows_w:
                if w[1] < pts_min: pts_min = w[1]
                if w[1] > pts_max: pts_max = w[1]

        # --- weekly matchups: points, opponent, starters per team ---
        mws = {}
        mdir = sdir / "matchups"
        if mdir.exists():
            for wf in sorted(mdir.glob("week_*.json")):
                wk = int(wf.stem.split("_")[1])
                teamsw = read_json(wf) or []
                pts = {t["roster_id"]: t.get("points") or 0 for t in teamsw}
                if not any(pts.values()):
                    continue
                bym = {}
                for t in teamsw:
                    if t.get("matchup_id") is not None:
                        bym.setdefault(t["matchup_id"], []).append(t["roster_id"])
                opp = {}
                for rids in bym.values():
                    if len(rids) == 2:
                        opp[rids[0]], opp[rids[1]] = rids[1], rids[0]
                for t in teamsw:
                    rid = t["roster_id"]
                    o = opp.get(rid)
                    # bench = rostered that week minus started. Carried so the
                    # site can show what was left on the bench and the optimal
                    # score — neither is recoverable later, because teams.json
                    # is the END-of-season roster, not the week's.
                    st = t.get("starters") or []
                    bench = [p for p in (t.get("players") or []) if p not in st]
                    ent = [wk, round(pts.get(rid, 0), 2), o,
                           round(pts.get(o, 0), 2) if o else None,
                           st, bench]
                    # PLAYOFF WEEKS CARRY EVERY MAN'S POINTS (Max, 2026-09-29).
                    # weekly.json scores the regular season only and
                    # bracket.json's `stars` only winners-bracket starters, so
                    # a playoff week's bench — and a consolation lineup — had
                    # no points anywhere and read "no bench recorded". Sleeper's
                    # own players_points fills it: starters as scored, bench
                    # men only when they scored (a 0 there is usually a man
                    # who did not play, which the regular season leaves out).
                    if wk >= (league.get("settings") or {}).get("playoff_week_start", 15):
                        pp = t.get("players_points") or {}
                        ent.append({p: round(float(pp[p]), 2) for p in (st + bench)
                                    if p and p != "0" and pp.get(p) is not None
                                    and (p in st or pp[p])})
                    mws.setdefault(str(rid), []).append(ent)
        # NFL bye weeks (team -> week), derived by sleeper_pull from the NFL
        # schedule feed; project_war attaches each player's bye to projections
        bf = sdir / "byes.json"
        if bf.exists():
            atomic_write(sout / "byes.json", bf.read_text(encoding="utf-8"))

        # future-week pairings (sleeper_pull's schedule/ dir): lets the site
        # project records against the real schedule before any games are scored
        sched = {}
        scdir = sdir / "schedule"
        if scdir.exists():
            scored_wks = {e[0] for lst in mws.values() for e in lst}
            for wf in sorted(scdir.glob("week_*.json")):
                wk = int(wf.stem.split("_")[1])
                if wk in scored_wks:
                    continue
                pairs = read_json(wf) or []
                if pairs:
                    sched[str(wk)] = pairs
        mpayload = {"playoff_start": league.get("settings", {}).get("playoff_week_start", 15),
                    "teams": mws}
        if sched:
            mpayload["schedule"] = sched
        # The live week's SET lineups, saved by sleeper_pull for the current
        # unscored week only: its matchup projection prices the lineup as
        # managers actually set it; future weeks stay best-projected. The
        # newest unscored lineups file wins (a stale one from a week that has
        # since scored is superseded by the real result in `mws`).
        ldir = sdir / "lineups"
        if ldir.exists():
            for lf in sorted(ldir.glob("week_*.json"), reverse=True):
                lwk = int(lf.stem.split("_")[1])
                if any(e[0] == lwk for rows_m in mws.values() for e in rows_m):
                    continue          # already scored — the set lineup is history
                starters = read_json(lf) or {}
                if starters:
                    mpayload["set"] = {"week": lwk, "starters": starters}
                break
        atomic_write(sout / "matchups.json", json.dumps(mpayload, separators=(",", ":")))

        # --- absences: label each missing regular-season week BYE / DNP / NR ---
        ps_wk = league.get("settings", {}).get("playoff_week_start", 15)
        played_maps = {}
        pdir = sdir / "played"
        if pdir.exists():
            for pf in sorted(pdir.glob("week_*.json")):
                wk = int(pf.stem.split("_")[1])
                if wk >= ps_wk:
                    continue
                pm = read_json(pf)
                # old dumps stored a bare list (no teams); tolerate both shapes
                played_maps[wk] = pm if isinstance(pm, dict) else {x: "" for x in (pm or [])}
        absence = {}
        if played_maps:
            all_teams = {t for m in played_maps.values() for t in m.values() if t}
            byes = {wk: all_teams - {t for t in m.values() if t} for wk, m in played_maps.items()}
            wks_sorted = sorted(played_maps)
            for pid, wrows in weekly.items():
                have = {r[0] for r in wrows}
                ab = {}
                for w in wks_sorted:
                    if w in have:
                        continue
                    if pid in played_maps[w]:
                        ab[w] = "NR"        # played in the NFL, wasn't on a league roster
                        continue
                    team = None             # infer his team from the nearest played week
                    for dist in range(1, 20):
                        for cand in (w - dist, w + dist):
                            t = played_maps.get(cand, {}).get(pid)
                            if t:
                                team = t
                                break
                        if team:
                            break
                    ab[w] = "BYE" if team and team in byes.get(w, set()) else "DNP"
                if ab:
                    absence[pid] = ab
        guard_write(sout / "absence.json", absence)

        # --- NFL team AT THE TIME, per season: pid -> modal team across his
        # played weeks (tie -> the later week's club, so a midseason trade
        # settles on the destination). players_min.json only knows the CURRENT
        # club, which is wrong for past seasons and blank for the retired —
        # Derek Carr's 2024 line is a Saints line no matter where he isn't
        # playing today. Only league-relevant pids (the summary population);
        # seasons before played files carried teams simply publish nothing.
        nfl_teams = {}
        if played_maps:
            wks_sorted = sorted(played_maps)
            for pid in weekly:
                cnt = {}
                for w in wks_sorted:
                    t = played_maps[w].get(pid)
                    if t:
                        cnt[t] = cnt.get(t, 0) + 1
                if cnt:
                    best = max(cnt.values())
                    nfl_teams[pid] = [t for w in wks_sorted
                                      if (t := played_maps[w].get(pid))
                                      and cnt[t] == best][-1]
        guard_write(sout / "nfl_teams.json", nfl_teams)
        for row in summary:                      # append point st-dev, then VoWP
            v = [w[1] for w in weekly.get(row[0], [])]
            row.append(round(statistics.stdev(v), 2) if len(v) > 1 else 0.0)  # [7] sdv
            row.append(vowp_of.get(row[0]))                                   # [8] VoWP (or null)
        guard_write(sout / "summary.json", summary)
        if summary:
            latest_with_data = season

        # --- ownership history: drafts + transactions ---
        tname = {t["roster_id"]: t["team"] for t in teams}
        for df in sorted(sdir.glob("draft_*_picks.json")):
            if df.name.endswith("_traded_picks.json"):
                continue
            for pk in read_json(df) or []:
                pid = pk.get("player_id")
                if not pid:
                    continue          # unmade pick: a None key serializes to "null"
                rid = pk.get("roster_id")
                try:
                    rid = int(rid)
                except (TypeError, ValueError):
                    rid = None
                team = tname.get(rid, "?")
                txt = f"drafted {pk.get('round','?')}.{pk.get('draft_slot','?')} by {team}"
                own.setdefault(pid, []).append(((season, 0, pk.get("pick_no", 0)), season, 0, txt))
                used_ids.add(pid)
        def pname(pid):
            pl = players.get(pid)
            return f"{pl.get('first_name','')} {pl.get('last_name','')}".strip() if pl else f"#{pid}"
        ORD = {1: "1st", 2: "2nd", 3: "3rd"}
        for tf in sorted((sdir / "transactions").glob("week_*.json")) if (sdir / "transactions").exists() else []:
            for tx in read_json(tf) or []:
                if tx.get("status") != "complete":
                    continue
                typ, wk, ts = tx.get("type"), tx.get("leg", 0), tx.get("created", 0)
                adds, drops = tx.get("adds") or {}, tx.get("drops") or {}
                trade_note = ""
                if typ == "trade":
                    got = {}   # roster_id -> assets received in this deal
                    for pid, rid in adds.items():
                        got.setdefault(rid, []).append(pname(pid))
                    for pk in tx.get("draft_picks") or []:
                        r = pk.get("round")
                        got.setdefault(pk.get("owner_id"), []).append(
                            f"{pk.get('season')} {ORD.get(r, str(r) + 'th')}")
                    for wb in tx.get("waiver_budget") or []:
                        got.setdefault(wb.get("receiver"), []).append(f"${wb.get('amount')} FAAB")
                    trade_note = "; ".join(
                        f"{tname.get(rid, '?')} get {', '.join(a)}" for rid, a in got.items())
                # franchise transaction log (one entry per roster involved)
                #
                # KNOWN LIMITATION, display only. Sleeper's `adds` records who
                # RECEIVED each asset and nothing about who sent it — there is no
                # giver attribution in the payload at all. In a two-team trade
                # that is enough, because everything the other side received came
                # from you. In a THREE-team trade it is not: `gave` below is
                # "everything every other roster received", so roster A's entry
                # lists B<->C assets that were never A's. The `got` side and the
                # `with` list are correct; only `gave` over-reports, and only for
                # 3+ team trades. Fixing it needs the giver, which would mean
                # reconstructing ownership at the transaction timestamp from the
                # full history — not worth it for a label.
                if typ == "trade":
                    for rid_g, assets in got.items():
                        others = [o for o in got if o != rid_g]
                        fr(fkey_of.get(rid_g, f"r{rid_g}"))["tx"].append({
                            "season": season, "week": wk, "ts": ts, "type": "trade",
                            "with": [tname.get(o, "?") for o in others],
                            "got": assets, "gave": [a for o in others for a in got[o]]})
                else:
                    per = {}
                    for pid, rid in adds.items():
                        per.setdefault(rid, {"adds": [], "drops": []})["adds"].append(pname(pid))
                    for pid, rid in drops.items():
                        if pid not in adds:
                            per.setdefault(rid, {"adds": [], "drops": []})["drops"].append(pname(pid))
                    for rid, ad in per.items():
                        fr(fkey_of.get(rid, f"r{rid}"))["tx"].append(
                            {"season": season, "week": wk, "ts": ts, "type": typ, **ad})
                for pid, rid in adds.items():
                    team = tname.get(rid, "?")
                    txt = {"trade": f"traded to {team}" + (f" — {trade_note}" if trade_note else ""),
                           "waiver": f"waiver claim by {team}",
                           "free_agent": f"signed by {team}"}.get(typ, f"{typ} to {team}")
                    own.setdefault(pid, []).append(((season, 1, ts), season, wk, txt))
                    used_ids.add(pid)
                for pid, rid in drops.items():
                    if pid in adds:
                        continue
                    team = tname.get(rid, "?")
                    own.setdefault(pid, []).append(((season, 1, ts), season, wk, f"dropped by {team}"))
                    used_ids.add(pid)
        # --- franchise year-by-year: record, team WAR, seed, playoff finish ---
        war_idx = {}
        for pid, rows_w in weekly.items():
            for w in rows_w:
                war_idx[(pid, w[0])] = w[5]          # WAR_week
        team_war, team_top, team_low = {}, {}, {}
        # MAX WAR (Max, 2026-09-29): the WAR the franchise would have banked
        # with perfect start/sit every regular-season week — the best legal
        # lineup out of that week's own roster (starters + bench, as carried in
        # matchups.json), priced on the same weekly WAR team_war sums. A player
        # with no row that week (bye, inactive) is worth 0.0 there too, so the
        # two figures are on one scale and max_war >= war for any lineup that
        # filled its seats. Seats: dedicated first, then flex narrowest-first,
        # best WAR down — sleeper_war.py's rule, exact for nested flex sets.
        seats = [s for s in (league.get("roster_positions") or []) if s not in NON_STARTING_SLOTS]
        def best_week(pids, wk):
            pool = []
            for p in set(pids):
                if not p or p == "0":
                    continue
                pos = site_pos(players.get(p) or {})
                if pos:
                    pool.append((war_idx.get((p, wk), 0.0), pos))
            pool.sort(key=lambda x: -x[0])
            open_ = {}
            for s in seats:
                open_[s] = open_.get(s, 0) + 1
            total, left = 0.0, []
            for w, pos in pool:
                if open_.get(pos, 0) > 0:
                    open_[pos] -= 1; total += w
                else:
                    left.append((w, pos))
            for w, pos in left:
                for s in FLEX_ORDER:
                    if pos in FLEX_SLOTS[s] and open_.get(s, 0) > 0:
                        open_[s] -= 1; total += w
                        break
            return total
        team_max = {}
        for rid_str, ents in mws.items():
            tw = 0.0
            mx = 0.0
            pstats = {}                              # pid -> [WAR while starting, starts]
            for e in ents:
                if e[0] >= ps_wk:                    # regular season only
                    continue
                mx += best_week(list(e[4]) + list(e[5] if len(e) > 5 else []), e[0])
                for p in e[4]:                       # starters
                    w = war_idx.get((p, e[0]), 0.0)
                    tw += w
                    s = pstats.setdefault(p, [0.0, 0]); s[0] += w; s[1] += 1
            rid = int(rid_str)
            team_war[rid] = round(tw, 3)
            team_max[rid] = round(mx, 3)
            if pstats:
                tp = max(pstats.items(), key=lambda kv: kv[1][0])
                team_top[rid] = {"pid": tp[0], "war": round(tp[1][0], 2)}
                regs = [kv for kv in pstats.items() if kv[1][1] > 6]   # >6 starts = a starter
                if regs:
                    lo = min(regs, key=lambda kv: kv[1][0])
                    team_low[rid] = {"pid": lo[0], "war": round(lo[1][0], 2), "starts": lo[1][1]}
        # A TIE IS HALF A WIN. Sorting on `wins` alone counted a tie as nothing,
        # so a 7-6-1 team seeded level with a 7-7-0 one and behind on points
        # only. This key feeds `seed` AND the non-playoff half of `finish`.
        standing = sorted(teams, key=lambda t: (-(t["wins"] + 0.5 * t["ties"]),
                                                -t["fpts"]))
        seed = {t["roster_id"]: i + 1 for i, t in enumerate(standing)}
        finish = {}                                  # roster_id -> final placement
        # sleeper_pull writes brackets only when Sleeper returns one — absent
        # is normal for a season whose bracket hasn't been generated yet
        wbf, lbf = sdir / "winners_bracket.json", sdir / "losers_bracket.json"
        # a bracket is only saved once Sleeper has one, so absent is "none yet"
        wb = read_json_optional(wbf, [])
        lb = read_json_optional(lbf, [])
        ps_start = league.get("settings", {}).get("playoff_week_start", 15)

        def _pts(rid, wk):
            for e in mws.get(str(rid), []):
                if e[0] == wk:
                    return e[1]
            return None

        # Sleeper posts a playoff game's winner a day or so after its score is
        # final. Call those games from the score now, so the placings below,
        # bracket.json and everything that reads it move the morning the week
        # is frozen. See call_bracket().
        wb, called_w = call_bracket(wb, _pts, ps_start)
        lb, called_l = call_bracket(lb, _pts, ps_start)
        for wk, a, b, w in called_w + called_l:
            print(f"  {season}: week {wk} playoff game {a} v {b} called for "
                  f"roster {w} from final scores (Sleeper has not posted it)")
        n_playoff = len({r for m in wb for r in (m.get("t1"), m.get("t2")) if r})
        for m in wb:                                 # winners bracket: places 1..N
            if m.get("p") and m.get("w") and m.get("l"):
                finish[m["w"]] = m["p"]; finish[m["l"]] = m["p"] + 1
        # PLACES N+1.. ARE THE REGULAR-SEASON STANDINGS, NOT THE LOSERS BRACKET.
        #
        # The consolation bracket is a tournament a bad team can win, and in 2025
        # one did: it placed Baby Billys (1-13, 90.9 ppg) 8th and Cam Skattebo
        # (7-7, 118.3) 10th. Nobody reads that column as "who won three
        # meaningless games in December" — they read 8th as the eighth best team
        # of the season, and a 1-13 roster is not that.
        #
        # So the two halves of this column answer two different questions on
        # purpose. A team that made the playoffs is placed by the playoffs,
        # because that is what the playoffs are for. A team that missed them
        # never got that chance and is placed by the season it actually played.
        # The toilet bowl still renders on the Playoffs tab — it just no longer
        # decides anyone's final placing.
        #
        # Gated on a DECIDED winners-bracket game for the same reason the bracket
        # file is: Sleeper seeds a bracket months ahead, and an undecided one must
        # not hand out placings for a season nobody has played. `lb` is still read
        # above for bracket.json.
        if any(m.get("w") for m in wb):
            in_playoffs = {r for m in wb for r in (m.get("t1"), m.get("t2")) if r}
            # `standing` is already -(wins + ties/2) then -fpts, so this ranks
            # the teams that missed among themselves. From the standings rather than
            # `seed` directly so it stays right if the playoff field is ever not
            # simply the top N seeds.
            missed = [t["roster_id"] for t in standing
                      if t["roster_id"] not in in_playoffs]
            for i, mrid in enumerate(missed):
                finish[mrid] = n_playoff + i + 1

        # --- the playoff bracket, self-contained for the site's Playoffs tab:
        #     each game carries its week (playoff_start + round - 1), both
        #     scores from the matchup rows, plus this season's seeds and team
        #     names so the page needs no second fetch. Absent bracket = no file.
        #
        #     Sleeper seeds a bracket months before the season starts, so a
        #     bracket existing does not mean a postseason happened — those
        #     placeholder games carry no `w`. Ship the file only once some game
        #     has been decided, or the site renders a phantom bracket (real
        #     roster ids, no scores) for a season nobody has played.
        if any(m.get("w") for m in wb):
            def _games(br):
                gs = []
                for m in sorted(br, key=lambda g: (g["r"], g["m"])):
                    t1, t2 = m.get("t1"), m.get("t2")
                    wk = ps_start + m["r"] - 1
                    gs.append({"r": m["r"], "week": wk, "p": m.get("p"),
                               "t1": t1, "t2": t2,
                               "w": m.get("w"), "l": m.get("l"),
                               "t1_pts": _pts(t1, wk) if t1 else None,
                               "t2_pts": _pts(t2, wk) if t2 else None})
                return gs

            # Per-starter fantasy points for every winners-bracket game, from
            # the raw week dumps. WAR stops at the regular season (weekly.json
            # has no playoff weeks), so points are the playoff-MVP currency.
            wgames = _games(wb)
            stars = {}                 # pid -> {rid, wk: {week: pts while starting}}
            for g in wgames:
                # An upcoming season has a bracket but no played weeks, so the
                # dump has no week file. Unplayed game = no starter points.
                # :02d — sleeper_pull writes week_01.json, and every other
                # reader here globs week_*.json rather than naming one. This
                # only ever worked because the playoffs start in week 15;
                # a league with an earlier bracket found no file at all.
                mf = sdir / "matchups" / f"week_{g['week']:02d}.json"
                if not mf.exists():
                    continue
                wf = read_json(mf) or []
                by_rid = {t.get("roster_id"): t for t in wf}
                for rid in (g["t1"], g["t2"]):
                    t = by_rid.get(rid)
                    if not t:
                        continue
                    pp = t.get("players_points") or {}
                    for pid in (t.get("starters") or []):
                        if not pid or str(pid) == "0":
                            continue     # Sleeper's empty-slot placeholder
                        rec = stars.setdefault(str(pid), {"rid": rid, "wk": {}})
                        rec["rid"] = rid
                        rec["wk"][str(g["week"])] = round(float(pp.get(str(pid), 0.0)), 2)

            atomic_write(sout / "bracket.json", json.dumps({
                "playoff_start": ps_start,
                "seeds": {str(t["roster_id"]): seed.get(t["roster_id"]) for t in teams},
                "names": {str(t["roster_id"]): t["team"] for t in teams},
                "winners": wgames, "losers": _games(lb),
                "stars": stars}, separators=(",", ":")))
        for t in teams:
            rid = t["roster_id"]
            g = t["wins"] + t["losses"] + t["ties"]
            fr(fkey_of.get(rid, f"r{rid}"))["seasons"].append({
                "season": season, "rid": rid,
                "name": t["team"], "manager": t["manager"],
                "wins": t["wins"], "losses": t["losses"], "ties": t["ties"],
                "fpts": t["fpts"], "ppg": round(t["fpts"] / g, 1) if g else 0,
                # Max PF, for the all-time standings (Max, 2026-09-09)
                "ppts": t.get("ppts"),
                "war": team_war.get(rid, 0.0), "max_war": team_max.get(rid),
                "seed": seed.get(rid),
                "finish": finish.get(rid),
                "top": team_top.get(rid), "low": team_low.get(rid),
            })
        seasons.append(season)

    # players_min also names players the league has never rostered but the
    # Value board now lists: anyone with a market price (values.json), an ECR
    # rank, or a Sleeper projection. Only ids the Sleeper map knows are added —
    # a row reading "#12345 · ?" helps nobody. `used_ids` stays the base so
    # nothing that used to resolve stops resolving.
    for extra, keyer in ((root_out / "values.json", "players"),
                         (root_out / "ecr.json", "players"),
                         (out / "proj_sleeper.json", "players")):
        if extra.exists():
            for pid in (read_json(extra).get(keyer) or {}):
                if pid in players:
                    used_ids.add(pid)

    # ESPN ids for headshots (scripts/espn_ids.py -> data/espn_ids.json, built
    # from nflverse, which covers the pool Sleeper's own espn_id field does not).
    # Sleeper's field is the fallback for anyone the file lacks.
    espn_file = root_out / "espn_ids.json"
    espn_ids = read_json_optional(espn_file, {})

    pmin = {}
    # sorted: `used_ids` is a set, so this file used to come out in a different
    # order every night. Anything downstream that keeps the first of two rows
    # then changed its answer with the order, and the nightly diff of this file
    # was the whole file.
    for pid in sorted(used_ids):
        p = players.get(pid)
        if p:
            pmin[pid] = [f"{p.get('first_name','')} {p.get('last_name','')}".strip(),
                         site_pos(p) or "?", p.get("team") or ""]
            # Appended rather than always present so the row shape stays
            # [name, pos, team] for everyone without one.
            espn = espn_ids.get(pid) or p.get("espn_id")
            if espn:
                pmin[pid].append(int(espn))
        else:
            pmin[pid] = [f"#{pid}", "?", ""]   # team defenses etc.
    guard_write(out / "players_min.json", pmin)
    guard_write(out / "ownership.json",
                {pid: [[sn, wk, txt] for _, sn, wk, txt in sorted(evts)]
                 for pid, evts in own.items()})
    guard_write(out / "franchises.json", franchises)

    # --- future draft-pick ownership (trade calculator's team postures) ------
    # Every roster owns its own pick for the next drafts unless traded_picks
    # says otherwise. THE HORIZON IS SLEEPER'S, not ours (Max, 2026-09-02):
    # Sleeper's API publishes no "owned picks" and no horizon setting — only
    # the picks that have changed hands, with untraded ones implicit — so the
    # farthest season it tracks cannot be read off the feed while nobody has
    # traded that year. Sleeper's own rule is that picks trade three drafts
    # ahead (a platform constant, not a league setting), so that is the floor;
    # any season traded_picks names beyond it extends the horizon, so the data
    # leads wherever it goes further. The market ladder may not price the
    # farthest year yet; those rows carry the pick and read — until it does.
    if seasons:
        newest = max(seasons)
        tp = read_json(root / newest / "traded_picks.json")
        rosters = read_json(root / newest / "rosters.json")
        rids = [r["roster_id"] for r in rosters]
        # rookie-draft rounds from the league's own settings, not a constant
        lg_now = read_json(root / newest / "league.json")
        rounds = int((lg_now.get("settings") or {}).get("draft_rounds") or 4)
        SLEEPER_PICK_HORIZON = 3
        farthest = max([int(newest) + SLEEPER_PICK_HORIZON]
                       + [int(t["season"]) for t in tp if int(t["season"]) > int(newest)])
        drafts_f = root / newest / "drafts.json"
        fut = future_pick_seasons(newest, farthest,
                                  read_json_optional(drafts_f, []))
        owner = {(int(s), rnd, rid): rid for s in fut for rnd in range(1, rounds + 1) for rid in rids}
        for t in tp:
            k = (int(t["season"]), t["round"], t["roster_id"])
            if k in owner:
                owner[k] = t["owner_id"]
        owned = {}
        for (s, rnd, orig), holder in sorted(owner.items()):
            owned.setdefault(str(holder), []).append({"season": s, "round": rnd, "orig": orig})
        guard_write(out / "picks_owned.json",
                    {"meta": {"seasons": fut, "as_of": newest}, "owned": owned},
                    content=owned)
    # --- league registry -----------------------------------------------------
    # A league is keyed by its FOUNDING league_id, permanently. Sleeper issues a
    # new id every season, so keying on the current one would move every data
    # path and URL annually; the founder is the only id that never changes.
    #
    # The alias is data, not a derived value read at request time. If two
    # leagues would claim the same alias, the second simply doesn't get one and
    # falls back to its id — a visible condition in this file rather than an
    # algorithm that silently reassigns URLs. Full ids always resolve, so an
    # alias is never load-bearing.
    # MERGE into the registry, never overwrite it. Each run of this script
    # builds ONE league from one --data dump; the registry holds them all, so
    # writing a single-league object here is how adding a league deletes every
    # other one from the site. This league's entry is replaced in place (or
    # appended); everyone else's rides through untouched. The default stays
    # whatever it already is — the first league ever written claims it, and
    # changing it after that is an edit to the file, not a side effect of
    # whichever league happened to build last.
    if seasons and founder:
        alias = ALIASES.get(founder) or f"{slugify(league_name)}-{founder[-4:]}"
        reg = read_registry(root_out)
        entries = [e for e in (reg.get("leagues") or []) if e.get("key")]
        # an alias collision falls back to the id (see docstring above) —
        # checked against the OTHER leagues, not our own previous entry
        if any(e.get("alias") == alias and e.get("key") != founder for e in entries):
            alias = founder
        entry = {
            "key": founder,
            "alias": alias,
            "name": league_name,
            # dynasty | keeper | redraft, from settings.type — gates market
            # display and franchise keying downstream
            "kind": league_kind,
            "seasons": seasons,
            # `latest` is the newest season with games played; `rosterSeason`
            # is whose rosters are live. They differ all offseason, and
            # conflating them is what showed the rookie class as unowned.
            "latest": latest_with_data,
            "rosterSeason": max(seasons),
            "currentLeagueId": chain[max(seasons)],
            "chain": chain,
            "commissioners": commissioners,
            "members": members,
        }
        idx = next((i for i, e in enumerate(entries) if e["key"] == founder), None)
        if idx is None:
            entries.append(entry)
        else:
            entries[idx] = entry
        guard_write(root_out / "leagues.json", {
            "default": reg.get("default") or founder,
            "leagues": entries,
        }, content=founder)

    # gauge meta on `latest`: regressing it to null means no season produced
    # summary data, which for this league is always a broken run
    #
    # `latest` and `rosterSeason` answer different questions and drift apart
    # every offseason. `latest` is the newest season with games played, and is
    # what the stats views default to. `rosterSeason` is whose rosters are live
    # right now. In July 2026 those are 2025 and 2026 — reading `latest` for
    # ownership showed all 68 players added since the 2025 rosters closed, the
    # whole rookie class included, as free agents.
    guard_write(out / "meta.json", {
        "league": league_name, "seasons": seasons, "latest": latest_with_data,
        "rosterSeason": max(seasons) if seasons else None,
        "kind": league_kind,
        "rosterPositions": roster_positions, "taxiSlots": taxi_slots,
        # TE-premium class (crawl_schema.tep_class): "" | tep | tepp | teppp.
        # The site reads KTC through lib/values.ktcOf(), which maps this to
        # the matching value column.
        "tep": league_tep,
        "ptsRange": [round(pts_min, 1), round(pts_max, 1)],
        "updated": time.strftime("%Y-%m-%d %H:%M UTC", time.gmtime()),
    }, content=latest_with_data)
    print(f"site data written to {out}/ for seasons: {', '.join(seasons)}")

if __name__ == "__main__":
    main()
