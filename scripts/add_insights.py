#!/usr/bin/env python3
"""
Publish an insight update (the per-team written outlooks) as a new VERSION.

    python scripts/add_insights.py insights/2026-12-15.md
    python scripts/add_insights.py --rebuild        # repack every insights/*.md

The markdown file is the source of truth and lives under insights/ in the
repo, one file per update, named for the day it was written. Nothing is ever
overwritten in place any more: a new update is a new file, and the old ones
stay where they are.

    # Insight update: 2026-12-15
    *Big Dog Dynasty · 2026 · after Week 14*

    note: one line saying what it was written from

    ## 2 · Bijan al-Gaib
    ### The headline, flashy, playing on the team's name
    > 10-4 · 1 seed, bye · Elo 1673 (3rd) · lineup WAR +8.22 (2nd) · title 39%

    First paragraph.

    Second paragraph.

    ## 8 · St. Brown Catholic Church
    ...

  `## <roster_id> · <team name as it was that day>`   one per team, all of them
  `### <headline>`                                     required unless legacy
  `> <head>`                                           the one-line figures strip
  everything after that, up to the next `##`           the outlook, in paragraphs

This packs two files under data/leagues/<key>/:

  insights_history.json  every version, newest first:
      {schema, versions: [{id, generated, rev, season, label, note, teams}]}
      teams[rid] = {name, head, headline, text}; text keeps its paragraph
      breaks as blank lines. The team page fetches this only when someone opens
      "Past outlooks".
  insights.json          the newest version alone, in the shape the site has
      always read ({meta, teams}), plus meta.version / rev / label / versions.

VERSIONING. A version's id is its date. Re-running the same file replaces that
version and bumps `rev` only if the content changed, so a corrected outlook is
an edit and a re-run, and a re-run with no edit changes nothing. Adding a file
never touches any other version.

`legacy: yes` in the header marks an update written before this script
(backfilled from git): no headline is required and the house style checks
(no em or en dashes, no double quotes) are skipped, because those are archived
as they were published.
"""
import argparse, json, re, sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DEFAULT_KEY = "814608002207334400"   # Big Dog Dynasty's founding league_id
SRC = ROOT / "insights"
SCHEMA = 1

TITLE = re.compile(r"^#\s+Insight update:\s*(\d{4}-\d{2}-\d{2})\s*$")
SUB = re.compile(r"^\*.*?·\s*(\d{4})\s*·\s*(.+?)\s*\*$")
TEAM = re.compile(r"^##\s+(\d+)\s*·\s*(.+?)\s*$")
KV = re.compile(r"^(note|legacy):\s*(.*)$")


def parse(md: str, src: str = "<file>"):
    def die(msg):
        sys.exit(f"{src}: {msg}")

    lines = md.replace("\r\n", "\n").split("\n")
    i = 0

    def skip_blank():
        nonlocal i
        while i < len(lines) and not lines[i].strip():
            i += 1

    skip_blank()
    m = TITLE.match(lines[i]) if i < len(lines) else None
    if not m:
        die("first line must be '# Insight update: YYYY-MM-DD'")
    generated = m.group(1)
    i += 1
    skip_blank()
    s = SUB.match(lines[i].strip()) if i < len(lines) else None
    if not s:
        die("second line must be '*Big Dog Dynasty · <season> · <label>*'")
    season, label = int(s.group(1)), s.group(2)
    i += 1

    head_kv = {}
    while i < len(lines) and not lines[i].startswith("## "):
        k = KV.match(lines[i].strip())
        if k:
            head_kv[k.group(1)] = k.group(2).strip()
        elif lines[i].strip():
            die(f"unexpected line before the first team: {lines[i]!r}")
        i += 1
    legacy = head_kv.get("legacy", "").lower() in ("yes", "true", "1")
    note = head_kv.get("note", "")
    if not note:
        die("missing 'note:' line")

    teams, order = {}, []
    while i < len(lines):
        t = TEAM.match(lines[i])
        if not t:
            die(f"expected '## <roster_id> · <team>', got {lines[i]!r}")
        rid, name = t.group(1), t.group(2)
        if rid in teams:
            die(f"roster {rid} appears twice")
        i += 1
        block = []
        while i < len(lines) and not lines[i].startswith("## "):
            block.append(lines[i])
            i += 1
        headline, head, body = "", "", []
        for ln in block:
            if ln.startswith("### ") and not headline and not body:
                headline = ln[4:].strip()
            elif ln.startswith("> ") and not head and not body:
                head = ln[2:].strip()
            else:
                body.append(ln)
        paras = [" ".join(p.split()) for p in re.split(r"\n\s*\n", "\n".join(body)) if p.strip()]
        if not head:
            die(f"roster {rid} ({name}): missing '> <head>' line")
        if not paras:
            die(f"roster {rid} ({name}): no outlook text")
        if not legacy:
            if not headline:
                die(f"roster {rid} ({name}): missing '### <headline>'")
            blob = headline + head + "".join(paras)
            for bad, what in (("—", "an em dash"), ("–", "an en dash"), ('"', "a double quote")):
                if bad in blob:
                    die(f"roster {rid} ({name}): contains {what}")
        teams[rid] = {"name": name, "head": head, "headline": headline, "text": "\n\n".join(paras)}
        order.append(rid)

    if not teams:
        die("no teams")
    return {"id": generated, "generated": generated, "season": season, "label": label,
            "note": note, "legacy": legacy, "teams": {r: teams[r] for r in order}}


def content_key(v):
    return json.dumps({k: v[k] for k in ("season", "label", "note", "teams")}, sort_keys=True, ensure_ascii=False)


def pack(entry, versions):
    """fold one parsed file into the version list (newest first); returns what happened"""
    old = next((v for v in versions if v["id"] == entry["id"]), None)
    new = {k: entry[k] for k in ("id", "generated", "season", "label", "note", "teams")}
    if old is None:
        new["rev"] = 1
        versions.append(new)
        what = "added"
    elif content_key(old) == content_key(new):
        return "unchanged"
    else:
        new["rev"] = int(old.get("rev", 1)) + 1
        versions[versions.index(old)] = new
        what = f"replaced (rev {new['rev']})"
    versions.sort(key=lambda v: v["id"], reverse=True)
    return what


def write_json(path: Path, obj):
    # sort_keys is off on purpose: teams keep the order they were written in
    with open(path, "w", encoding="utf-8", newline="\n") as f:
        f.write(json.dumps(obj, indent=2, ensure_ascii=False) + "\n")


def main():
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("file", nargs="?", help="insights/<YYYY-MM-DD>.md")
    ap.add_argument("--rebuild", action="store_true", help="repack every insights/*.md")
    ap.add_argument("--league", default=DEFAULT_KEY)
    ap.add_argument("--out", type=Path, default=None,
                    help="data/leagues/<key> directory (default: derived from --league)")
    a = ap.parse_args()
    if bool(a.file) == a.rebuild:
        ap.error("give one file, or --rebuild")

    out = a.out or ROOT / "data" / "leagues" / a.league
    hist_p, cur_p = out / "insights_history.json", out / "insights.json"
    versions = []
    if hist_p.exists():
        versions = json.loads(hist_p.read_text(encoding="utf-8")).get("versions", [])

    files = sorted(SRC.glob("*.md")) if a.rebuild else [Path(a.file)]
    if not files:
        sys.exit("no insights/*.md files")
    want = None
    if versions:
        want = set(versions[0]["teams"])
    for fp in files:
        entry = parse(fp.read_text(encoding="utf-8"), str(fp))
        if fp.stem != entry["id"]:
            sys.exit(f"{fp}: file is named {fp.stem} but its title says {entry['id']}")
        if want is not None and set(entry["teams"]) != want:
            sys.exit(f"{fp}: roster ids {sorted(entry['teams'], key=int)} do not match the "
                     f"archive's {sorted(want, key=int)}")
        want = set(entry["teams"])
        print(f"{entry['id']}: {pack(entry, versions)}")

    write_json(hist_p, {"schema": SCHEMA, "versions": versions})
    top = versions[0]
    write_json(cur_p, {
        "meta": {"generated": top["generated"], "season": top["season"], "note": top["note"],
                 "version": top["id"], "rev": top["rev"], "label": top["label"],
                 "versions": len(versions)},
        "teams": top["teams"],
    })
    print(f"{hist_p.relative_to(ROOT) if hist_p.is_relative_to(ROOT) else hist_p}: {len(versions)} versions, "
          f"newest {top['id']} rev {top['rev']}")


if __name__ == "__main__":
    main()
