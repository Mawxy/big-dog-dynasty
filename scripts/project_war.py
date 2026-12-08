#!/usr/bin/env python3
"""
project_war.py — project players' WAR forward 3 seasons using the model fit
by aging_curves.py (per-13 rate + capital priors + availability). Population:
every rostered player, plus free agents whose Sleeper year-1 projection clears
FA_PTS13_FLOOR (waiver-wire relevance; below it WAR reads N/A on the site).

For each player:
  1. LEVEL = recency/games-weighted per-13 rate over the last 3 seasons.
  2. Shrink toward the player's draft-capital prior by resume depth: a rookie
     leans on pedigree, a proven vet ignores it (this also encodes experience).
        level_used = w*realized + (1-w)*prior,  w = depth/(depth + K)
  3. Age forward: next_rate = a + b*level_used per position/age bucket, rolling
     the projected rate back into the level each year (so the prior fades as
     projected seasons accrue and the player ages into new buckets).
  4. Report three streams, plus p20/p80 bands:
       natural   — the rate, i.e. a full healthy 13-game season
       composite — natural blended with Sleeper's year-1 projection aged along
                   the natural path's decay shape (90/10 yr1, 50/50 yr2,
                   10/90 yr3); falls back to pure natural if no projection
       expected  — natural x availability, i.e. discounted for injury
     Composite carries NO injury discount; only `expected` does.

Everything is per-13 (a full healthy season). Inputs are all committed.

Usage: python scripts/project_war.py [--horizon 3]
Output: data/projections.json + diagnostics.
"""
import argparse, csv, datetime, json, math, statistics
from collections import defaultdict
from pathlib import Path
from ioutil import atomic_write
from leaguepaths import DataDir
# one nickname table for the whole repo — it had drifted between here and
# pick_value.py, which is a join that works in one file and not the other
from names import NICK, norm_words as norm   # one definition; see names.py
# and one definition of "last completed season", for the same reason
from seasons import last_completed_season


ROOT = Path(__file__).resolve().parent.parent
DATA = DataDir(ROOT / "data")
RECENCY = [0.5, 0.4, 0.1]            # recency weights (rate over volume; not games-weighted)
BLEND_W = [0.9, 0.5, 0.1]            # composite: projected weight by year (math = 1 - this)
                                     # Deliberately steep. Sleeper knows THIS year's
                                     # role and knows nothing about 2028, so year 1 is
                                     # handed to it almost whole and year 3 almost not
                                     # at all. There is no separate Sleeper stream: the
                                     # near-year composite IS the points read.
ELITE_WAR = 1.2                      # a season at/above this counts toward durability
DUR_STEP = 0.15                     # durability pull per elite season beyond 3
DUR_MAX = 0.30                      # cap: proven perennials (4+ elite yrs, ~84% retention
                                    # vs ~74%) regress less; pulls projection toward level
DECAY_DAMP = 0.6                    # anti-compounding: fraction pulled back toward the
                                    # anchor level when rolling a projection forward, so a
                                    # player regresses ONCE then ages gently (matches the
                                    # gradual ~62% QB / ~52% 3-yr retention, not ~47%)
FULL_GP = 13
MIN_GP = 4
# Free agents enter the projection population when Sleeper's year-1 projection
# clears this floor (league points per 13 games; ~7.7 PPG — startable-adjacent).
# Below it a player is priced by the markets only and his WAR reads N/A.
FA_PTS13_FLOOR = 100.0
def prior_weight(exp, level):
    """Weight on the draft-capital prior. Fades two ways:
      - years since draft: ~0.5 yr1, 0.33 yr2, 0.17 yr3, 0 from yr4 on;
      - proven production: once a player has shown a high level, pedigree is
        irrelevant (day-3 gems retain just like R1 studs), so the prior is shed
        as demonstrated level rises (gone by ~1.2).
    Unknown experience -> ignore the prior."""
    if exp is None:
        return 0.0
    base = max(0.0, min(0.5, (4 - exp) / 6.0))
    proven = max(0.0, min(1.0, (level - 0.5) / 0.7))
    return base * (1 - proven)
DEFAULT_AGE = {"QB": 28, "RB": 25, "WR": 26, "TE": 27}
ROOKIE_AGE = 22                     # typical age on Sep 1 of a player's draft year;
                                    # used when birthdate is unknown but draft class is


def age_on_sep1(birth, season):
    return season - birth.year - (1 if (birth.month, birth.day) > (9, 1) else 0)


def build_meta_index():
    idx = defaultdict(list)
    for r in csv.DictReader(open(ROOT / 'nfl_history' / 'players_meta.csv', encoding='utf-8')):
        n = norm(r['name'])
        c = norm(r.get('common') or '')
        rec = (
            n,
            datetime.date.fromisoformat(r['birth_date']) if r['birth_date'] else None,
            int(r['draft_season']) if r['draft_season'] else None,
            int(r['draft_pick']) if r['draft_pick'] else 999,
            r['gsis_id'],
            c)      # the name people say; match_meta's tie-break, never returned
        idx[(n.split()[-1], r['pos'])].append(rec)
        # `common` is the name people say, and it is what Sleeper prints: "Jaylen
        # Warren" is Derrell Warren under `name`. It gets its OWN key rather than
        # joining the (last, pos) lists, because a second entry in one of those
        # would change what the singleton and tie-break paths in match_meta pick
        # for players who already match.
        if c and c != n:
            idx[('common', c, r['pos'])].append(rec)
    return idx


# Sleeper display name -> nflverse LEGAL name (2026-07-20). nflverse indexes
# some players by legal first name, beyond what nickname/prefix matching can
# bridge. Every entry was verified against the player's real draft slot.
MANUAL_NAMES = {
    'DK Metcalf': 'DeKaylin Metcalf', 'CeeDee Lamb': 'Cedarian Lamb',
    'A.J. Brown': 'Arthur Brown', 'Tee Higgins': 'Tamurice Higgins',
    'Geno Smith': 'Eugene Smith', 'J.J. McCarthy': 'Jonathan McCarthy',
    'Mac Jones': 'Michael Jones', 'Chris Godwin': 'Rod Godwin',
    'Zay Flowers': 'Xavien Flowers', 'Deebo Samuel': 'Tyshun Samuel',
    'Ladd McConkey': 'Andrew McConkey', 'Jauan Jennings': 'Bennie Jennings',
    'DJ Moore': 'Denniston Moore', "Tre' Harris": 'Cleveland Harris',
    'RJ Harvey': 'Robert Harvey', 'Parker Washington': 'Christopher Washington',
    'Malachi Fields': 'Steven Fields', 'Jaylin Lane': 'Joshua Lane',
    'Ray Davis': "Re'Mahn Davis",
}
# Looked up through norm(), because Sleeper's display name moves: 'Chris Godwin'
# became 'Chris Godwin Jr.' and 'Deebo Samuel' became 'Deebo Samuel Sr.', and an
# exact-string key then stops matching without anything saying so.
MANUAL_BY_NORM = {norm(k): v for k, v in MANUAL_NAMES.items()}


def _best(recs, said):
    """One record out of several that tie on the legal name.

    THE COMMON NAME BREAKS THE TIE FIRST (2026-12-08), then the youngest birth
    date. nflverse lists three WRs whose legal name is Michael Thomas — common
    names Mike (b. 1987), Michael (b. 1993, the Saints one) and Mike (b. 1994) —
    and Sleeper carries the last two as "Michael Thomas" and "Mike Thomas".
    Youngest-wins alone sent BOTH to the 1994 player: the Saints receiver was
    projected off another man's birth date, draft slot and career, and the two
    Sleeper ids then raced for one usage row, won by whichever happened to come
    first in players_min.json that night. `said` is the name as Sleeper prints
    it; a record that goes by exactly that name is the one being asked for.
    When none does, or several do, the old rule decides among them."""
    named = [r for r in recs if r[5] == said]
    return max(named or recs, key=lambda r: r[1] or datetime.date.min)[1:5]


def match_meta(name, pos, idx):
    said = norm(name)                 # before MANUAL rewrites it to the legal name
    name = MANUAL_BY_NORM.get(said, name)
    n = norm(name); first, last = n.split()[0], n.split()[-1]
    cands = idx.get((last, pos), [])
    if len(cands) == 1:
        return cands[0][1:5]
    # Tiered: exact full name > exact first name > nickname > 3-letter prefix.
    # The old single loose pass returned the FIRST prefix hit, which matched
    # Jameson Williams to a 1978-born "James Williams" (age 47 in projections,
    # 2026-07-20). Within a tier, ties break to the YOUNGEST birth date —
    # nflverse history is full of decades-old namesakes (Marvin Harrison Sr,
    # a 1970s Cedric Tillman) and the roster player is essentially always the
    # recent one. Prefix stays as a last resort for nickname-ish spellings.
    for test in (lambda cf, cn: cn == n,
                 lambda cf, cn: cf == first,
                 lambda cf, cn: NICK.get(first) == cf,
                 lambda cf, cn: cf.startswith(first[:3])):
        hits = [r for r in cands if test(r[0].split()[0], r[0])]
        if hits:
            return _best(hits, said)
    # Nothing under the legal name, so try the common one, exact only. It runs
    # last so that it can only fill a miss and never move an existing match.
    hits = idx.get(('common', n, pos), [])
    if hits:
        return _best(hits, said)
    return None


def sleeper_players(doc, year):
    """proj_sleeper.json's players, if its lines are for `year`; else nothing.

    Year 1 takes 90% of its composite from this file, so it has to be the season
    year 1 IS. From the title game until Sleeper publishes next year's lines, the
    seed has rolled forward and the file still holds the season just finished, and
    year 1 was being priced off lines for a year that is over. Answering with no
    players takes the path a missing file takes: composite = natural, proj_ext
    null, no floor-clearing free agents. A file with no season stamp has nothing
    to compare, so it is read as before.
    """
    season = (doc.get('meta') or {}).get('season')
    if season is not None and int(season) != year:
        print(f"::warning title=Sleeper lines ignored::proj_sleeper.json holds "
              f"{season} lines but year 1 of this projection is {year}: composite "
              f"falls back to natural until Sleeper publishes {year}.")
        return {}
    return doc['players']


def composite_path(natural, ext, decay=None, w0=None):
    """Blend a natural path with a year-1 external read, aged forward.

    THE ONE DEFINITION OF A COMPOSITE. project_matrix.py imports this rather
    than carrying its own copy: it used to have one, and the two drifted — the
    matrix applied a corpus->league rescale to the Sleeper leg and this file did
    not, so the same player read 1.502 on his page and 1.547 on the value board.
    Two implementations of one formula will always end up answering differently;
    the fix is that there is only one.

    natural  the path being blended toward
    ext      the year-1 external number (Sleeper, via pts_to_war)
    decay    whose SHAPE ages `ext` forward. Defaults to `natural`. The matrix
             passes the scalar path when blending the analog, because a curve
             whose level you distrust is not a curve whose shape you should
             borrow — aging along the analog's own steps put McCaffrey's year-2
             composite below every input that produced it.
    w0       year-1 weight, defaulting to BLEND_W[0]. Later years scale by
             BLEND_W[i]/BLEND_W[0], so the horizon decay is preserved whatever
             the caller starts from.

    Additive, never the ratio decay[i]/decay[0] — a signed or near-zero first
    year makes that ratio sign-flip and amplify (Brooks yr3 went +0.294).
    """
    decay = natural if decay is None else decay
    out = []
    for i, nat in enumerate(natural):
        w = BLEND_W[i] if i < len(BLEND_W) else 0.0
        if w0 is not None:
            w = w0 * (BLEND_W[i] / BLEND_W[0]) if i < len(BLEND_W) else 0.0
        out.append(round(w * (ext + (decay[i] - decay[0])) + (1 - w) * nat, 3))
    return out


def curve_at(model, pos, age, lvl, use_grid=True):
    """next_rate and its 80% band at THIS player's own level.

    Prefers `curve_grid` — a local fit over age x LEVEL — and falls back to the
    age bucket's global line when the grid is absent or does not cover the
    query. The bucket line conditions on the wrong variable: it splits age
    exactly and then assumes one straight line across every LEVEL in the cell,
    so a sub-replacement backup helps set where the line sits for a starter.
    Returns (rate, p20, p80).
    """
    grid = model.get('curve_grid') if use_grid else None
    g = grid.get(pos) if grid else None
    if g:
        m = grid['meta']
        ages, levels = m['ages'], m['levels']
        ai = min(range(len(ages)), key=lambda i: abs(ages[i] - age))
        # linear interpolation ALONG LEVEL: the grid step is 0.1 and the curve
        # is smooth in it, so nearest-neighbour would quantise every projection
        # onto a 0.1-wide staircase.
        lo = max(0, min(len(levels) - 2,
                        int((lvl - levels[0]) / (levels[1] - levels[0]))))
        x0, x1 = levels[lo], levels[lo + 1]
        t = 0.0 if x1 == x0 else max(0.0, min(1.0, (lvl - x0) / (x1 - x0)))

        def at(key):
            a, b = g[key][ai][lo], g[key][ai][lo + 1]
            if a is None or b is None:
                return None
            return a + (b - a) * t
        r, q20, q80 = at('pred'), at('p20'), at('p80')
        if r is not None and q20 is not None and q80 is not None:
            return r, q20, q80
    b = group_for(model['curves'].get(pos) or [], age)
    if not b:
        return 0.0, 0.0, 0.0
    return b['a'] + b['b'] * lvl, b['p20'], b['p80']


def group_for(groups, age):
    for g in groups:
        if g['min_age'] <= age <= g['max_age']:
            return g
    return groups[-1] if groups else None


def wlevel(rates, gps, upto):
    """recency-weighted per-13 rate over upto, upto-1, upto-2, softened by
    sqrt(games): short seasons count less than full ones, but rate dominates."""
    num = den = 0.0
    for k, rw in enumerate(RECENCY):
        rt = rates.get(upto - k)
        if rt is None:
            continue
        w = rw * min(gps.get(upto - k, 0), FULL_GP) ** 0.5
        num += w * rt; den += w
    return (num / den, den) if den else (None, 0.0)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--horizon', type=int, default=3)
    # OPT-IN, not default. The LEVEL-local grid fixes a real defect in the
    # curve — see build_grid in aging_curves.py — but it does NOT improve the
    # model end to end, because project_war's durability and shrinkage terms
    # were fitted with the biased curve in place and had already absorbed it.
    # Four rolling holdout seasons, de-biased per season, n=856: bucket mae
    # 0.476, grid 0.485, and QB (the position the defect is worst in) is where
    # the grid loses most, 0.543 vs 0.574. Shipping it would mean re-fitting
    # durability against it first.
    ap.add_argument('--grid', action='store_true',
                    help='use curve_grid (LEVEL-local) instead of the age-bucket '
                         'lines. Experimental — see the note above.')
    ap.add_argument('--out', default='projections.json')
    # Backtest hooks. Projecting from an earlier seed with curves fit only
    # through that seed is the only way to score this model out of sample —
    # the shipped curves are fit through the season you would be predicting.
    ap.add_argument('--seed', type=int, default=None,
                    help='pretend this is the last completed season '
                         '(default: the last season whose title game was played)')
    ap.add_argument('--curves', default=None,
                    help='path to an aging_curves.json (default nfl_history/)')
    args = ap.parse_args()
    H = args.horizon

    meta = json.load(open(DATA / 'meta.json', encoding='utf-8'))
    seasons = sorted(int(s) for s in meta['seasons'])
    # THE SEED IS THE LAST COMPLETED SEASON, NOT meta.latest (2026-09-21).
    #
    # `latest` is the newest season with any summary data at all, so it flipped
    # to 2026 the moment week 1 froze and this model started projecting FROM a
    # one-game season: seed_season 2025 / years [2026, 2027, 2028] on 09-14
    # became seed_season 2026 / years [2027, 2028, 2029] on 09-15. Nothing else
    # moved with it — the analog arm seeds off the nfl_history corpus, the
    # points arm off the same corpus, pick_value off its CSVs — so the default
    # blend_composite curve was averaging a 2027 scalar year against a 2026
    # analog year, silently, under one column heading.
    #
    # Everything below is keyed on this: the recency window (seed-2..seed), the
    # durability history, `age = base_age + (frm - seed)`, the `war25` field and
    # the published year labels. One wrong seed moves all of them together,
    # which is exactly why it reads as a plausible model change rather than a
    # bug. seasons.py is the shared answer; --seed still overrides it for
    # backtests.
    seed = args.seed or last_completed_season(DATA, seasons)
    if seed is None:
        # no season has been played out yet (a league in its first year).
        # Fall back to the season before the roster one, as this did before.
        seed = seasons[-2] if len(seasons) > 1 else seasons[-1]
    roster_season = seasons[-1]

    # per-13 rate + gp per player for seed-2..seed
    rate_s, gp_s, pos_s, war_s = defaultdict(dict), defaultdict(dict), {}, defaultdict(dict)
    for yr in (seed - 2, seed - 1, seed):
        f = DATA / f'{yr}' / 'summary.json'
        if not f.exists():
            continue
        for row in json.load(open(f, encoding='utf-8')):
            pid, g, w = row[0], int(row[2]), float(row[6])
            gp_s[pid][yr] = g; war_s[pid][yr] = w
            if g >= MIN_GP:
                rate_s[pid][yr] = w / g * FULL_GP
            if yr == seed:
                pos_s[pid] = row[1]

    teams = json.load(open(DATA / f'{roster_season}' / 'teams.json', encoding='utf-8'))
    owner = {pid: t['team'] for t in teams for pid in t['players']}
    names = json.load(open(DATA / 'players_min.json', encoding='utf-8'))
    # NFL bye weeks for the roster season (team -> week), when published
    byes_f = DATA / f'{roster_season}' / 'byes.json'
    byes = json.load(open(byes_f, encoding='utf-8')) if byes_f.exists() else {}

    # ---- fantasy rookie-draft capital ------------------------------------
    # An incoming rookie has no league history and isn't in nflverse yet, so
    # the NFL-pick prior can't reach them. Their FANTASY rookie-draft slot is
    # known the moment they're drafted, and Bridge A already prices every slot
    # in realized WAR — so that's the seed. Sleeper's projection then carries
    # year 1 through the existing composite blend.
    fslot, slot_exp = {}, {}
    dfile = DATA / 'drafts.json'
    if dfile.exists():
        for picks in json.load(open(dfile, encoding='utf-8')).values():
            for p in picks:
                if p.get('kind') == 'rookie' and p.get('pid') and not p.get('traded'):
                    fslot[p['pid']] = (int(p['season']), p['slot'])
    pvfile = DATA / 'pick_values.json'
    if pvfile.exists():
        pv = json.load(open(pvfile, encoding='utf-8'))
        yrs = sorted(int(y) for y in (pv.get('meta') or {}).get('years_published') or [])
        slot_exp = {b['bucket']: [float(b.get('raw', {}).get(str(y), 0.0)) for y in yrs]
                    for b in pv.get('picks', [])}
    model = json.load(open(args.curves or (ROOT / 'nfl_history' / 'aging_curves.json'),
                           encoding='utf-8'))
    curves, avail, priors = model['curves'], model['availability'], model['capital_priors']
    UDFA_PICK = model['meta'].get('udfa_pick', 260)
    ptw = model.get('pts_to_war', {})
    proj_years = [seed + 1 + k for k in range(H)]
    sfile = DATA / 'proj_sleeper.json'
    sproj = (sleeper_players(json.load(open(sfile, encoding='utf-8')), proj_years[0])
             if sfile.exists() else {})
    idx = build_meta_index()

    # full-career WAR: real Big Dog WAR for league years, league-shaped NFL
    # history for earlier ones (for the projection chart's actual line)
    realwar = defaultdict(dict)
    for yr in seasons:
        if yr > seed:
            continue
        f = DATA / f'{yr}' / 'summary.json'
        if f.exists():
            for row in json.load(open(f, encoding='utf-8')):
                realwar[row[0]][yr] = float(row[6])
    histwar = defaultdict(dict)
    for yr in range(2012, seed + 1):
        f = ROOT / 'nfl_history' / f'waa_war_{yr}.csv'
        if f.exists():
            for r in csv.DictReader(open(f, encoding='utf-8')):
                histwar[r['player_id']][yr] = float(r['WAR'])

    def avail_for(pos, age):
        return group_for(avail[pos], age)['avail']

    # The population: every rostered player, PLUS any free agent Sleeper
    # projects above a relevance floor. The old `for pid in owner` made the
    # model blind to exactly the players a projection is most useful for —
    # waiver-wire pickups — and left the Value board unable to answer "is
    # there anything worth adding". The floor keeps the tail out: below it a
    # player still appears on the Value board via his market prices, with WAR
    # shown as N/A (settled with Max, 2026-08-31).
    population = set(owner) | {p for p, s in sproj.items()
                               if (s.get('pts13') or 0) >= FA_PTS13_FLOOR}
    rows, skipped, age_def, rookies = [], 0, 0, 0
    for pid in sorted(population):
        # a player with no league history is still projectable if we know his
        # fantasy draft capital — that's the whole point of the slot prior
        pos = (pos_s.get(pid) or (names.get(pid) or [None, None])[1]
               or (sproj.get(pid) or {}).get('pos'))
        if not pos or pos not in curves or not curves[pos]:
            if pid not in pos_s:
                skipped += 1
            continue
        nm = names.get(pid, [pid, pos, ''])[0]
        m = match_meta(nm, pos, idx)
        birth, draft_season, pick, gsis = (m if m else (None, None, 999, None))
        fs = fslot.get(pid)
        if draft_season is None and fs:
            draft_season = fs[0]          # fantasy class stands in for the NFL one
        if birth is None and draft_season is not None:
            # no birthdate, but we know the draft class — age from it rather than
            # slapping a veteran DEFAULT_AGE on a rookie (Travis Hunter was 26).
            base_age, asrc = ROOKIE_AGE + (seed - draft_season), 'class'; age_def += 1
        elif birth is None:
            base_age, asrc = DEFAULT_AGE.get(pos, 26), 'default'; age_def += 1
        else:
            base_age, asrc = age_on_sep1(birth, seed), 'matched'
        cf = priors[pos]
        pick_eff = pick if pick < 999 else UDFA_PICK
        prior = cf['a'] + cf['b'] * math.log(pick_eff)
        # Prefer the fantasy rookie slot when the NFL pick is unknown (nflverse
        # has no 2026 class yet). Bridge A's year-1 value is a realized WAR, so
        # divide out availability to get the per-13 RATE the model works in.
        if pick >= 999 and fs and fs[1] in slot_exp and slot_exp[fs[1]]:
            av0 = avail_for(pos, base_age) or 1.0
            prior = slot_exp[fs[1]][0] / av0
            rookies += 1

        rw = realwar.get(pid, {}); hw = histwar.get(gsis, {}) if gsis else {}
        career = [[y, round(rw.get(y, hw.get(y, 0.0)), 3)] for y in sorted(set(rw) | set(hw))]
        elite = sum(1 for _, w in career if w >= ELITE_WAR)
        dur = min(DUR_MAX, max(0.0, (elite - 3) * DUR_STEP))

        rates = dict(rate_s[pid]); gps = dict(gp_s[pid])

        # Personal durability (2026-07-20, fitted in aging_curves "durability"):
        # shift the pos x age availability baseline by the player's own recent
        # GP history. Feature + slope are per-position (QB best-2-of-3 with a
        # big slope, RB plain mean with a tiny one — matching how weakly each
        # position's injury history persists). 3 contributor seasons = full
        # weight, 2 = half weight (plain mean), fewer = baseline as-is.
        dcfg = model.get('durability', {}).get(pos)
        av_delta = 0.0
        if dcfg:
            hist = [min(gps[y], FULL_GP) / FULL_GP
                    for y in (seed - 2, seed - 1, seed) if gps.get(y)]
            if len(hist) >= 2:
                fname = dcfg['feature']
                if len(hist) == 3:
                    f = (statistics.mean(sorted(hist)[1:]) if fname == 'best2'
                         else statistics.mean(hist) if fname == 'mean3'
                         else 0.5 * hist[2] + 0.3 * hist[1] + 0.2 * hist[0])
                else:
                    f = statistics.mean(hist)
                av_delta = dcfg['b'] * (f - dcfg['feat_mean'])
                if fname == 'recency_sd' and len(hist) == 3:
                    av_delta += dcfg['b_sd'] * (statistics.pstdev(hist) - dcfg['sd_mean'])
                av_delta *= 1.0 if len(hist) == 3 else 0.5

        proj, expv = [], []
        nat_lo, nat_hi, adj_lo, adj_hi = [], [], [], []
        p20s, p80s = [], []
        anchor = None
        for fy in proj_years:
            frm = fy - 1
            L_real, _ = wlevel(rates, gps, frm)
            if L_real is None:
                L_real = prior
            pw = prior_weight((frm - draft_season + 1) if draft_season else None, L_real)
            L = (1 - pw) * L_real + pw * prior
            if anchor is None:
                anchor = L                    # true-talent anchor (year-1 level)
            age = base_age + (frm - seed)
            r, g_p20, g_p80 = curve_at(model, pos, age, L, args.grid)
            # pedigree hold (fitted in aging_curves): young early-pick
            # producers deviate from their bucket's pooled regression —
            # +0.08/yr for the Chase/Jefferson WR archetype, negative for
            # young workhorse RBs. Applied only while the player still fits
            # the cohort (ages out of it naturally as the stream advances).
            ped = model.get('pedigree_hold', {})
            pm = ped.get('meta', {})
            pc = ped.get(pos)
            if pc and age <= pm.get('max_age', 24) and pick <= pm.get('max_pick', 40) \
                    and L >= pm.get('min_level', 0.8):
                r += pc['bump']
            r = (1 - dur) * r + dur * L      # durability: proven perennials regress less
            av = min(1.0, max(0.35, avail_for(pos, age) + av_delta))
            e = r * av
            proj.append(round(r, 3)); expv.append(round(e, 3))
            # NO zero-floor on the pessimistic band: negative projections are
            # real, and a band that can't go below 0 renders ABOVE the line
            # for sub-replacement players (Darnell Washington bug, 2026-07-20)
            nat_lo.append(round(r + g_p20, 3))
            nat_hi.append(round(r + g_p80, 3))
            adj_lo.append(round((r + g_p20) * av, 3))
            adj_hi.append(round((r + g_p80) * av, 3))
            p20s.append(g_p20); p80s.append(g_p80)
            # roll forward WITHOUT re-regressing: feed a value dampened toward the
            # anchor so the level holds and aging (not compounding) drives the decline
            rates[fy] = r + DECAY_DAMP * (anchor - r)
            gps[fy] = FULL_GP
        # composite: blend the math path with a "projected path" (Sleeper's
        # year-1 number aged forward along the math's decay shape), weighting
        # the projection heavily near-term and handing off to the math:
        # yr1 90/10, yr2 50/50, yr3 10/90.  Falls back to pure math if no projection.
        sp = sproj.get(pid)
        # pts13 == 0 means Sleeper has no projection for this player (2542/3103
        # of the file); treat that as absent, not a real 0-point projection —
        # otherwise proj_ext collapses to the intercept and prices backups as
        # deeply negative assets.
        # `> 0`, not truthiness. A truthy test admits a NEGATIVE pts13, and
        # Sleeper emits one (-0.31): a forecast cannot be negative points, so
        # that is arithmetic residue from a partial stat line, not an opinion.
        # Every positive projection counts — see SLEEPER_GATE in
        # project_matrix.py for why there is no floor above that.
        if sp is not None and pos in ptw and (sp.get('pts13') or 0) > 0:
            proj_ext = round(ptw[pos]['a'] + ptw[pos]['b'] * sp['pts13'], 3)
            comp = composite_path(proj, proj_ext)
        else:
            proj_ext = None
            comp = list(proj)
        comp_lo = [round(comp[i] + p20s[i], 3) for i in range(len(comp))]
        comp_hi = [round(comp[i] + p80s[i], 3) for i in range(len(comp))]
        # PPG derived from OUR model, not Sleeper: invert the fitted
        # pts_to_war line (WAR = a + b*pts per 13) at the year-1 composite
        # rate, so leaderboard Pts/PPG and WAR come from one source.
        ppg = (round((comp[0] - ptw[pos]['a']) / ptw[pos]['b'] / FULL_GP, 2)
               if pos in ptw and ptw[pos]['b'] else None)
        L0, _ = wlevel(rate_s[pid], gp_s[pid], seed)
        # EXPERIENCE. Seasons since the draft class where one is known; an
        # undrafted player has no class (Ekeler, 2017 UDFA, read "0 seasons"
        # — Max, 2026-09-02), so his first season with a WAR line stands in.
        # Only the published figure, not the prior weight, which keeps the
        # projection math untouched for the drafted.
        first_yr = min((y for y, _ in career), default=None)
        exp0 = ((seed - draft_season + 1) if draft_season
                else (seed - first_yr + 1) if first_yr is not None else None)
        pw0 = prior_weight(exp0, L0 if L0 is not None else 0.0)
        rows.append({
            'pid': pid, 'name': nm, 'pos': pos, 'team': owner.get(pid, ''),
            # PUBLISHED age is the roster season's, not the seed's. base_age is
            # deliberately seed-anchored because the aging curve walks forward
            # from it (age = base_age + (frm - seed)), but the site renders this
            # field next to a 2026 roster, so shipping the 2025 number aged
            # every player on the team page a year young — Saquon Barkley
            # (b. 1997-02-09) read 28 through the 2026 offseason.
            'age': base_age + (roster_season - seed), 'age_src': asrc,
            'pick': pick, 'exp': exp0,
            # `war25` is the SEED season's realized WAR — the name is a frozen
            # 2025 artifact, the figure follows the seed. It must never be a
            # part-season: value_bridge fits its sanity curve against this.
            'elite': elite, 'war25': round(war_s[pid].get(seed, 0.0), 3), 'career': career,
            'availAdj': round(av_delta, 3),
            'level': round((1 - pw0) * (L0 if L0 is not None else prior) + pw0 * prior, 3),
            'proj': proj, 'nat_low': nat_lo, 'nat_high': nat_hi,
            'expected': expv, 'adj_low': adj_lo, 'adj_high': adj_hi,
            'composite': comp, 'comp_low': comp_lo, 'comp_high': comp_hi,
            'ppg': ppg, 'bye': byes.get((names.get(pid) or [None, None, None])[2]),
            'proj_ext': proj_ext,
            'total': round(sum(proj), 3), 'total_exp': round(sum(expv), 3),
            'total_comp': round(sum(comp), 3),
        })

    # projected positional finish per year (composite stream): lets the UI say
    # "WAR declines but he's still WR6" — ranks fall far slower than raw WAR
    # because the whole position ages together. Ranked among ALL projected
    # players (rostered + floor-clearing FAs), same convention as the
    # leaderboard pos ranks.
    for y in range(H):
        for ps in {r['pos'] for r in rows}:
            grp = sorted((r for r in rows if r['pos'] == ps),
                         key=lambda r: -(r['composite'][y] if y < len(r['composite']) else -9))
            for i, r in enumerate(grp):
                r.setdefault('posFin', [0] * H)[y] = i + 1

    rows.sort(key=lambda r: r['total'], reverse=True)
    out = {'meta': {
        'generated': datetime.date.today().isoformat(),
        'seed_season': seed, 'roster_season': roster_season,
        'horizon': H, 'years': proj_years, 'players': len(rows),
        'model': 'per-13 rate + capital-shrinkage + availability; three streams: '
                 'natural(if healthy) / composite(natural blended with Sleeper '
                 'projection, 90/50/10 by year) / expected(natural x availability)',
    }, 'players': rows}
    # compact separators: the site fetches this on the landing page and
    # indentation was 40% of its bytes
    atomic_write(DATA / args.out, json.dumps(out, separators=(',', ':')))

    print(f"seed {seed}  rosters {roster_season}  projected {len(rows)}  "
          f"skipped no-history {skipped}  age-default {age_def}  "
          f"seeded from fantasy draft slot {rookies}")
    print(f"\n{'name':21s} {'pos':3s} {'ag':>2s} {'pick':>4s} {'lvl':>5s} | "
          f"3-yr totals: healthy / composite / injury")
    for r in rows[:22]:
        print(f"{r['name'][:21]:21s} {r['pos']:3s} {r['age']:>2d} {r['pick']:>4d} {r['level']:>5.2f} | "
              f"{r['total']:>5.2f}  {r['total_comp']:>5.2f}  {r['total_exp']:>5.2f}")
    print(f"\nwrote data/{args.out}")


if __name__ == '__main__':
    main()
