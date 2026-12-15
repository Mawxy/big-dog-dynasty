#!/usr/bin/env python3
"""
scripts/add_insights.py: the insight-update packer.

What these pin is the VERSIONING contract, because that is what the script is
for: a new file is a new version, a re-run with no edit changes nothing, an
edited re-run replaces that one version and bumps its rev, and no other
version is ever touched. Plus the parse: paragraphs survive as blank-line
breaks, and a non-legacy file is held to the house style.

  python -m unittest discover -s tests
"""
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "scripts"))

from add_insights import pack, parse            # noqa: E402

MD = """# Insight update: 2026-12-15
*Big Dog Dynasty · 2026 · after Week 14*

note: written from the board

## 2 · Bijan al-Gaib
### A Headline
> 10-4 · 1 seed

First paragraph,
wrapped.

Second paragraph.

## 8 · St. Brown Catholic Church
### Another Headline
> 9-5 · 2 seed

Only paragraph.
"""


class Parse(unittest.TestCase):
    def test_fields_and_paragraphs(self):
        e = parse(MD)
        self.assertEqual((e["id"], e["season"], e["label"]), ("2026-12-15", 2026, "after Week 14"))
        self.assertEqual(list(e["teams"]), ["2", "8"])
        t = e["teams"]["2"]
        self.assertEqual(t["name"], "Bijan al-Gaib")
        self.assertEqual(t["headline"], "A Headline")
        self.assertEqual(t["head"], "10-4 · 1 seed")
        self.assertEqual(t["text"], "First paragraph, wrapped.\n\nSecond paragraph.")

    def test_house_style_is_enforced(self):
        with self.assertRaises(SystemExit):
            parse(MD.replace("Only paragraph.", "Only — paragraph."))
        with self.assertRaises(SystemExit):
            parse(MD.replace("### Another Headline\n", ""))

    def test_legacy_skips_house_style(self):
        md = MD.replace("note: written from the board", "note: written from the board\nlegacy: yes")
        e = parse(md.replace("Only paragraph.", "Only — paragraph.").replace("### Another Headline\n", ""))
        self.assertEqual(e["teams"]["8"]["headline"], "")

    def test_duplicate_roster_is_refused(self):
        with self.assertRaises(SystemExit):
            parse(MD.replace("## 8 · St. Brown Catholic Church", "## 2 · Bijan al-Gaib"))


class Versions(unittest.TestCase):
    def test_add_rerun_replace(self):
        vs = []
        self.assertEqual(pack(parse(MD), vs), "added")
        self.assertEqual(vs[0]["rev"], 1)
        self.assertEqual(pack(parse(MD), vs), "unchanged")
        self.assertEqual((len(vs), vs[0]["rev"]), (1, 1))
        self.assertEqual(pack(parse(MD.replace("Only paragraph.", "Fixed paragraph.")), vs), "replaced (rev 2)")
        self.assertEqual((len(vs), vs[0]["rev"]), (1, 2))
        self.assertEqual(vs[0]["teams"]["8"]["text"], "Fixed paragraph.")

    def test_newest_first_and_others_untouched(self):
        vs = []
        pack(parse(MD), vs)
        old = parse(MD.replace("2026-12-15", "2026-12-02").replace("after Week 14", "after Week 12"))
        pack(old, vs)
        self.assertEqual([v["id"] for v in vs], ["2026-12-15", "2026-12-02"])
        before = dict(vs[1])
        pack(parse(MD.replace("Only paragraph.", "Fixed paragraph.")), vs)
        self.assertEqual(vs[1], before)


if __name__ == "__main__":
    unittest.main()
