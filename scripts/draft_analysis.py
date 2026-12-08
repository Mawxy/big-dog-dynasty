#!/usr/bin/env python3
"""
draft_analysis.py — per-franchise rookie-draft results with hit/miss analysis.

For every rookie pick a franchise has made:
  * who they took and what that pick has produced (career WAR since drafted)
  * WAR earned while the player was actually on their roster
  * how that stacks up against the EXPECTED WAR for that draft slot
    (from data/pick_values.json — Bridge A). Compared over the same elapsed
    window: a 2024 pick with 2 seasons played is measured against the slot's
    expected years 1-2, so it's apples-to-apples.
  * who they could have taken instead — players drafted LATER in that same
    rookie draft who out-produced the actual pick (realistic alternatives only)

Inputs (all local): sleeper_data/<season>/drafts.json + draft_<id>_picks.json,
data/<season>/summary.json (player season WAR), data/<season>/teams.json
(roster membership), data/pick_values.json (expected WAR by slot).

Output: data/drafts.json  -> { roster_id: [pick records, newest draft first] }

Usage: python scripts/draft_analysis.py
"""
import sys
from pathlib import Path
from ioutil import read_json, read_json_optional, write_json
from leaguepaths import DataDir


from draft_slots import build_slot_maps
from seasons import completed_seasons

ROOT = Path(__file__).resolve().parent.parent
DATA = DataDir(ROOT / "data")
RAW = ROOT / "sleeper_data"
TOP_ALTS = 3          # how many "could have had" names to keep
EXP_YEARS_FALLBACK = 3   # only used if pick_values.json omits years_published


def last_finished(data_dir, seasons, latest):
    """The newest finished season at or before `latest`, on seasons.py's rule: a
    decided champion. A season with neither a bracket nor a first-place finish
    is not finished. Anything after it (the in-progress season) has only partial
    WAR, so it must NOT be scored against a full-year expectation, or the whole
    current rookie class reads as misses until the season ends."""
    return max((y for y in completed_seasons(data_dir, seasons) if y <= latest),
               default=latest)


def main():
    if not RAW.exists():
        # sleeper_data/ is gitignored and often absent locally — running
        # without it would overwrite committed drafts.json with an empty one
        sys.exit(f"{RAW} not found — run sleeper_pull.py first; "
                 "refusing to rebuild data/drafts.json")
    meta = read_json(DATA / "meta.json")
    seasons = [int(s) for s in meta["seasons"]]
    latest = int(meta.get("latest") or max(seasons))

    # player season WAR, and roster membership per season
    war = {}                      # pid -> {season: war}
    roster = {}                   # season -> {roster_id: set(pids)}
    for s in seasons:
        # build_site_data writes both for every season in meta.json, the step
        # before this one — a missing file is a broken build, not an empty season
        for row in read_json(DATA / str(s) / "summary.json"):
            war.setdefault(row[0], {})[s] = float(row[6])
        roster[s] = {t["roster_id"]: set(t["players"] or [])
                     for t in read_json(DATA / str(s) / "teams.json")}

    # expected WAR by slot, e.g. "1.05" -> {"1": .., "2": .., "3": ..}
    pvj = read_json(DATA / "pick_values.json")     # pick_value.py, the step before
    pv = {b["bucket"]: b.get("raw", {}) for b in pvj.get("picks", [])}
    # How deep the comparison can go is whatever Bridge A actually publishes.
    # pick_value.py unlocks a year once every slot has enough observations, so
    # this widens on its own — a pick with 4 finished seasons starts being
    # measured over 4 the moment year 4 is published, with no change here.
    published = (pvj.get("meta") or {}).get("years_published") or []
    exp_years = max(published) if published else EXP_YEARS_FALLBACK

    last_complete = last_finished(DATA, seasons, latest)

    # roster -> draft slot, and what was selected at each (round, slot);
    # lets us list picks a franchise originally owned but traded away.
    slot_of, sel_at = build_slot_maps(seasons, RAW)

    out = {}
    for s in seasons:
        drafts = read_json_optional(RAW / str(s) / "drafts.json") or []
        if not drafts:
            continue
        # Every Big Dog season has had exactly one draft, which is why reading
        # drafts[0] has been fine. A supplemental or re-run draft would land here
        # as a second entry and be dropped without a word — its picks simply
        # absent from the Draft page — so say so rather than silently pick one.
        if len(drafts) > 1:
            print(f"  !! {s}: {len(drafts)} drafts in drafts.json; using only "
                  f"{drafts[0].get('draft_id')} ({drafts[0].get('type')}). Picks "
                  f"from {', '.join(str(d.get('draft_id')) for d in drafts[1:])} "
                  "are NOT analyzed.", file=sys.stderr)
        did = drafts[0].get("draft_id")
        picks = read_json_optional(RAW / str(s) / f"draft_{did}_picks.json") or []
        if not picks:
            continue
        elapsed = [y for y in seasons if s <= y <= latest]      # seasons since drafted
        # expected comparison counts only FULLY FINISHED seasons; the raw career
        # display can still include the in-progress season's partial WAR.
        elapsed_done = [y for y in elapsed if y <= last_complete]
        n_exp = min(len(elapsed_done), exp_years)

        def career(pid):
            return round(sum(war.get(pid, {}).get(y, 0.0) for y in elapsed), 3)

        def window(pid):     # WAR over the first n_exp FINISHED seasons (for expected compare)
            return round(sum(war.get(pid, {}).get(y, 0.0) for y in elapsed_done[:n_exp]), 3)

        board = sorted(picks, key=lambda p: p["pick_no"])
        # the inaugural season is a full startup draft (many rounds of vets);
        # every later year is a 4-round rookie draft, which is what pick_values prices
        kind = "rookie" if max(p["round"] for p in board) <= 6 else "startup"
        for p in board:
            pid, rid = p.get("player_id"), p.get("roster_id")
            if not pid or rid is None:
                continue
            md = p.get("metadata") or {}
            slot = f"{p['round']}.{p.get('draft_slot', 0):02d}"
            # pick_values prices ROOKIE slots. A startup's 1.05 is a veteran
            # pick that shares the label, not that slot's expectation.
            exp = pv.get(slot, {}) if kind == "rookie" else {}
            # None (not 0.0) when no season has fully elapsed yet — a not-yet-
            # scored pick must not read as a zero-expected, zero-diff hit.
            expected = round(sum(float(exp.get(str(y), 0.0)) for y in range(1, n_exp + 1)), 3) \
                if exp and n_exp else None
            on_roster = round(sum(war.get(pid, {}).get(y, 0.0)
                                  for y in elapsed if pid in roster.get(y, {}).get(rid, set())), 3)
            actual_win = window(pid)
            # realistic alternatives: taken later in this same draft, better career WAR
            mine = career(pid)
            alts = [{"pid": q["player_id"], "name": f"{(q.get('metadata') or {}).get('first_name','')} "
                                                    f"{(q.get('metadata') or {}).get('last_name','')}".strip(),
                     "pick_no": q["pick_no"], "war": career(q["player_id"])}
                    for q in board
                    if q["pick_no"] > p["pick_no"] and q.get("player_id")
                    and career(q["player_id"]) > mine]
            alts.sort(key=lambda a: -a["war"])
            out.setdefault(str(rid), []).append({
                "season": str(s), "kind": kind, "round": p["round"], "pick_no": p["pick_no"], "slot": slot,
                "pid": pid, "name": f"{md.get('first_name','')} {md.get('last_name','')}".strip(),
                "pos": md.get("position") or "?",
                "war": mine, "war_roster": on_roster,
                "expected": expected, "years": n_exp,
                "diff": round(actual_win - expected, 3) if expected is not None else None,
                "alts": alts[:TOP_ALTS],
                "traded": False,
            })

        # Picks this franchise originally owned but dealt away. Listed for
        # awareness only — informational, never scored: no expected, no diff,
        # no roster WAR, and the site leaves them out of season subtotals.
        # Applies to the startup too: it snaked, but a franchise still owns its
        # draft slot's pick in every round, so the same slot test finds the
        # in-draft trades. (This was gated to rookie drafts until 2026-07-31,
        # which is why the startup board showed no traded picks.)
        made = {(p["round"], p.get("draft_slot")) for p in board}
        rounds = sorted({p["round"] for p in board})
        for rid, my_slot in (slot_of.get(s) or {}).items():
            for rnd in rounds:
                if (rnd, my_slot) not in made:
                    continue
                sel = sel_at.get((s, rnd, my_slot))
                if not sel or sel.get("roster_id") == rid:
                    continue                      # kept it, already listed
                pid = sel.get("player_id")
                if not pid:
                    continue
                md = sel.get("metadata") or {}
                out.setdefault(str(rid), []).append({
                    "season": str(s), "kind": kind, "round": rnd,
                    "pick_no": sel["pick_no"], "slot": f"{rnd}.{my_slot:02d}",
                    "pid": pid,
                    "name": f"{md.get('first_name','')} {md.get('last_name','')}".strip(),
                    "pos": md.get("position") or "?",
                    "war": career(pid), "war_roster": None,
                    "expected": None, "years": n_exp, "diff": None,
                    "alts": [],
                    "traded": True, "drafted_by": sel.get("roster_id"),
                })

    for rid in out:                                  # newest draft first
        out[rid].sort(key=lambda r: (r["season"], r["pick_no"]), reverse=True)
    if not out and read_json_optional(DATA / "drafts.json"):
        sys.exit(f"built 0 picks but {DATA / 'drafts.json'} is non-empty — "
                 "draft dumps missing? refusing to overwrite")
    write_json(DATA / "drafts.json", out, separators=(",", ":"))
    n = sum(len(v) for v in out.values())
    print(f"wrote {DATA/'drafts.json'} — {n} picks across {len(out)} franchises")


if __name__ == "__main__":
    main()
