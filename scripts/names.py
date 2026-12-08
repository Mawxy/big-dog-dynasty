#!/usr/bin/env python3
"""Name-matching pieces shared across the joins.

NICK is the one table that is genuinely the same question everywhere: Sleeper
carries the name a player goes by, nflverse carries the one on the birth
certificate, and matching them needs the expansion. It lived in two scripts and
they had already drifted — project_war.py knew 'chig' and pick_value.py did not,
so the same player joined in one file and not the other.

The per-script MANUAL / ALIASES override tables are deliberately NOT here. Those
solve different joins (pick_value's is Sleeper->gsis, fetch_ecr's is
FantasyPros->Sleeper) and merging them would mean each script carrying
corrections for a source it never reads.

There are two normalizers with two SHAPES, and they stay two functions:
fetch_values.norm strips every non-letter so "Marvin Harrison Jr." becomes one
token, while the word-boundary shape keeps the spaces and strips the suffix as
a trailing WORD. They must strip the SAME SUFFIX SET, which tests/test_names.py
pins, but they are not the same function.

The word-boundary shape IS one function, though, and it is norm_words() below.
pick_value.py, project_war.py and sleeper_crawl.py each carried a copy of the
same two lines — byte-identical, held together by that test — which is exactly
how fetch_values' suffix set drifted in the first place.
"""
import re

# short first name -> the legal one nflverse files him under
NICK = {'cam': 'cameron', 'tank': 'nathaniel', 'joe': 'joseph',
        'trevor': 'william', 'matt': 'matthew', 'josh': 'joshua',
        'ken': 'kenneth', 'mike': 'michael', 'gabe': 'gabriel',
        'chig': 'chigoziem'}


def norm_words(s):
    """Lower-case, punctuation dropped, hyphens to spaces, a trailing
    generational suffix (jr, sr, ii, iii, iv, v) removed. Word boundaries are
    KEPT — "Marvin Harrison Jr." -> "marvin harrison" — which is what lets a
    caller take the surname as the last word."""
    s = s.lower().replace('.', '').replace("'", '').replace('-', ' ')
    return re.sub(r'\s+(jr|sr|ii|iii|iv|v)$', '', s.strip())
