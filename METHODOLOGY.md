# How every number on the WAR Board is calculated

One page for every figure the site publishes: what it measures, how it is
built, what it deliberately ignores, and where it breaks down. Each section
names the script that owns it — the script's docstring is the deeper reference,
and this file is the map.

Everything starts from one input: `players_points` in Sleeper's weekly matchup
dumps, which are already scored with the league's exact ruleset (PPR, TE
premium, superflex). No figure here re-scores anything by hand.

**Paths.** League-scoped files live under `data/leagues/<founding_league_id>/`
(Big Dog is `814608002207334400`); `scripts/leaguepaths.py` decides which files
are global (`data/values.json`, `data/benchmarks.json`, the crawl corpora) and
which are per-league. Paths below are written relative to the league directory
unless they start with `data/`.

**Contents**

| Figure | Question it answers | Script |
|---|---|---|
| [WAA / WAR](#waa-and-war) | How many wins was he worth over a season? | `sleeper_war.py` |
| [VoWP](#vowp) | How much better than the waiver wire? | `sleeper_war.py` |
| [Team win probability](#team-win-probability) | Who was favored in this matchup? | `week_odds.py` |
| [Projected records](#projected-records) | Where does this roster finish? | `week_odds.py` + `src/lib/projRecord.ts` |
| [Playoff WPA](#playoff-wpa) | How much did he swing a playoff game? | `playoff_wpa.py` |
| [Win share](#win-share) | How much of a playoff win was his? | `playoff_wpa.py` |
| [MVP and MVP+](#mvp-and-mvp) | Who won the postseason, and how great was it? | `playoff_wpa.py` |
| [Playoff WAR](#playoff-war) | Who produced in the playoffs, win or lose? | `playoff_war.py` |
| [Finish](#finish) | What place did a team take? | `build_site_data.py` |
| [Team Elo](#team-elo) | How strong is this team right now, carried across seasons? | `team_elo.py` |
| [Scalar projections](#scalar-projections) | What will he be worth over 3 years? | `project_war.py`, `aging_curves.py` |
| [Analog projections](#analog-projections) | What did players like him do next? | `project_war_knn.py` |
| [Points-first projections](#points-first-projections) | What will he score, and what is that worth? (hand-run, not published) | `project_points.py` |
| [The six-curve matrix](#the-six-curve-matrix) | Which model, and is Sleeper's read folded in? | `project_matrix.py`, `curves.py` |
| [In-season outlook](#in-season-outlook) | What will this season finish at, from here? | `inseason.py`, `src/lib/outlook.ts` |
| [DVI](#dvi-dynasty-value-index) | What is he worth in a dynasty trade? | `blend_values.py` via `index_models.py` |
| [CVI](#cvi-contender-value-index) | What is he worth for THIS season? | `contender_index.py` via `index_models.py` |
| [Bridge A / Bridge B](#pick-values-bridge-a-and-bridge-b) | What is a draft pick worth? | `pick_value.py`, `value_bridge.py` |
| [Draft results](#draft-results) | Did that pick beat its slot? | `draft_analysis.py` |
| [Trade machine](#trade-machine) | Is this offer fair, in each currency? | `src/lib/tradeModel.ts` |
| [Trade ledger](#trade-ledger) | What did each side actually get? | `trade_analysis.py` |
| [Dynasty movers](#dynasty-movers) | Who is going over or under value across leagues? | `dynasty_movers.py` |
| [Benchmarks](#benchmarks) | What does a champion look like, across leagues? | `sleeper_crawl.py`, `benchmarks.py` |
| [Slot values](#slot-values) | What is a lineup slot worth? | `slot_value.py` |
| [Franchise players](#franchise-players) | Who was a real starter, repeatedly? | `franchise_players.py` |
| [Honors](#honors) | What marks does a career carry? | `src/lib/honors.ts` |

---

## WAA and WAR

**Owner:** `scripts/sleeper_war.py` · **Scope:** regular season only

The foundational figure. WAR is *wins above replacement*: how many wins a
player added compared to the best player who was freely available.

**1. The startable pool.** Each week, every rostered player (plus every scored
NFL player from the stats feed, so free agents count) is ranked by points and
slotted into the league's total starting lineup — for a 12-team
QB/2RB/3WR/TE/FLEX/SF league that is 12 QB, 24 RB, 36 WR, 12 TE dedicated
slots, then the best remaining fill 12 SUPER_FLEX and 12 FLEX by actual points.
So "is WR48 better than RB25?" is settled by the data each week, not by a rule.

**2. Two baselines, per position, per week.**

- *Average starter* — the mean points of everyone who made the pool at that position.
- *Replacement* — the best player at that position who was left **out** of the
  pool. The genuine next man up once every flex is filled.

**3. Points become wins, week by week.** Adding X points to an average team
changes its win probability by `Φ(X / (σ_week·√2)) − 0.5`, where `σ_week` is
the spread of team scores *in that week*. The opponent is an independent draw
from the same distribution. This is why a 30-point game in a low-scoring week
is worth more wins than the same game in a shootout.

```
WAA = Σ weekly win shift vs the average starter at his position
WAR = Σ weekly win shift vs replacement level
```

**4. Played, or absent.** A week counts only if the player *dressed*: any
stats-feed record beyond the bare `gms_active` placeholder (`gp`, snap counts,
team snap counts, or a real stat line). A dressed player who scored nothing
takes a real 0.00 and the negative WAR that comes with it. Byes, game-day
inactives, IR, NFI and practice squad are absences and count for nothing. The
rule is position-independent (settled 2026-08-07; the earlier QB carve-out is
retired — WAR measures production, not opportunity) and locked by
`tests/test_war_engine.py::TestPlayedRule`.

**What it deliberately ignores.** Whether the player was actually started, and
whether his team won. WAR is production against a market-wide baseline, not
credit for outcomes.

**Where it breaks down.** It needs a full season of league-wide scoring to
build honest baselines, which is exactly why it does not extend to the
postseason — see [Playoff WAR](#playoff-war).

**Historical WAR (2012–present)** is the same engine run on nflverse data
shaped like a Sleeper dump by `scripts/nfl_history.py`: 12 synthetic teams,
14-week seasons, the league's frozen scoring, weekly σ calibrated so matched
2022–25 player-seasons ratio 1.0 against the real league (`SIGMA_COEF =
0.160`). Position is current-state for a whole career, with `POS_OVERRIDE`
corrections — see [Franchise players](#franchise-players). The corpus must
start at 2012 or earlier: nflverse has no snap counts before then, so a rebuild
that starts later splices two played rules. `war-history.yml` defaults to 1999
through the newest finished season and files 1999–2011 WAR (and 1999–2013 skill
features) under `nfl_history/early/`, which only `project_points.py` reads; every
other reader globs the snap era. It runs every January 15 and then refits the
aging curves. A season counts as finished from January 15 of the following year,
after week 18; the job refuses any later `end`, because a partial
`waa_war_<yr>.csv` would be fitted as a full season.

## VoWP

**Owner:** `scripts/sleeper_war.py`

Value over *waiver* player: the same win-shift conversion, but the baseline is
the 3rd-best unrostered player at the position (`WAIVER_RANK = 3`) rather than
replacement level. It answers "how much better than what I could have just
picked up?" — a harsher bar than WAR in a shallow league, softer in a deep one.

Blank for seasons pulled before the full-NFL stats feed existed, because
without it the unrostered pool cannot be seen at all.

---

## Team win probability

**Owner:** `scripts/week_odds.py` · **Output:** `<season>/odds.json`

The pregame line for every matchup, played or upcoming.

Each starter is modeled as a normal distribution. Team score is the sum of
nine independent starters, so

```
P(A beats B) = Φ( (μA − μB) / √(σ²A + σ²B) )
```

**The mean is form shrunk toward his projection.** A starter's mean is his own
weekly scoring so far, pulled toward *his Sleeper projection* — not toward his
position's average — at a rate set by how many games he has played
(`shrink()`, prior strength 4 games). Week 1 is pure projection, roughly half
and half by week 4, mostly form by week 10.

An upcoming week prices its starters the same way, off that week's Sleeper line,
so the line of record holds when the week flips to played. The line alone picks a
best-projected lineup, and a starter with no line for the week (a bye, an absence)
is zero whatever his form. The player rows on a matchup page are Sleeper's lines,
so they don't add up to the team total, and a live card prices what is left of a
game off those lines too, so its projection can step at kickoff.

That ordering was measured against 2022–25, not assumed. With a perfect
projection standing in (each player's true season average — a ceiling no real
projection reaches):

| Weeks | Form only | Projection as prior |
|---|---|---|
| 1–4 | log loss 0.678, acc 51.0% | 0.637, **58.3%** |
| 5–9 | 0.629, 65.0% | 0.618, 65.0% |
| 10–14 | 0.552, 71.7% | 0.536, 73.3% |

The entire gain is early — four games of history is mostly noise, and a
form-only model was a coin flip through week 4. Variance always comes from
positional form, because a projection is a point estimate with no spread. An
unknown starter arrives with `DEFAULT_SD = 8.0` — deliberately wide.

**Strictly pregame.** Week W uses weeks 1..W−1 only, positional priors
included. A team that went on to win week 9 does not get to have known that in
week 9's line. This is what makes an upset legible after the fact.

**Calibration**, 2022–25: favorites win 64.4%; predicted 30% came in at 29%,
60% at 61%, 70% at 71%.

**Where it breaks down.** Sleeper only serves *current* projections, so pricing
a past week needs the projections as they stood then. `--snapshot` archives
them weekly into `<season>/proj_history.json`; seasons before that existed fall
back to a positional prior, and week 1 of those seasons is left unpriced
entirely rather than printing a meaningless 50%.

**Sleeper projections themselves** come from `scripts/fetch_projections.py`,
which sums the *weekly* projection lines (weeks 1–18) rather than the season
endpoint — the season product is a coarser rotowire feed with an availability
discount baked in, and it drifts from what the Sleeper app displays (settled
2026-08-31). `pts13 = mean projected week × 13`, full participation; injury
discounting lives in the projection's `expected` stream, not here.

## Projected records

**Owners:** `scripts/week_odds.py` for the per-game lines;
`src/lib/projRecord.ts` for the record built out of them.

A roster season's projected record is the **banked** W-L-T plus the sum of the
pregame win probabilities over the regular-season weeks that have not been
played — expected wins in tenths. One module owns that arithmetic since
2026-09-21, because two screens were computing it differently: the League home
page summed a normal CDF over `matchups.schedule`, which carries only the weeks
still to come, so a fourteen-game projection shrank by a game a week and banked
wins were never added at all.

An unplayed week counts only once it carries a **win probability**: week 1
without a projection snapshot is deliberately left unpriced, and counting it
would have contributed a full projected loss for a week nobody had priced.
Ties are a third figure and stay one — losses are the played losses plus the
unplayed weeks' complement, never `games − wins`, which folds every tie into
the loss column. Byes are ignored. Projected figures are dimmed on the
standings board so a 9.4–4.6 never reads as a played record.

---

## Playoff WPA

**Owner:** `scripts/playoff_wpa.py` · **Scope:** elimination games only

WAR does not extend to the postseason: it needs a replacement baseline from
league-wide weekly scoring and wins that are fungible across a long schedule.
Three single-elimination weeks have neither, and half the league is in a
consolation bracket where lineups stop being set.

WPA sidesteps all of it by working **inside one matchup**, never needing a
league-wide anything.

**1. Pregame distribution.** Each starter's mean and sd from his regular-season
weeks, shrunk toward a positional prior.

**2. The baseline.** The opponent's *final score* is taken as known, and we ask:
given these nine starters' form, what was the chance of clearing that number?
Conditioning on the opponent's actual score is what makes the allocation exact
— with the opponent left as a distribution, the values sum to the wrong total
and need a rescale that explodes when the total is small.

**3. Shapley allocation.** A player's WPA is his Shapley value on that win
probability: averaged over every order the nine results could have arrived in,
how much did revealing his score move the number? Exact, not sampled — nine
starters is 2⁸ = 256 subsets each.

**Why Shapley.** It is *efficient*: every player's WPA in a game sums exactly
to `(1 if won else 0) − pregame P(win)`. The game's entire swing is allocated
to the players who caused it. Nothing invented, nothing lost. Asserted in code,
not assumed.

**Two things fall out for free.** Position neutrality — a superflex QB's 25
points is expected and adds almost nothing, while a TE's 25 is a huge residual,
so the award stops going to quarterbacks by construction. And leverage — 30
points in a blowout adds ~0 because the win was already banked.

**Where it breaks down.** WPA can only hand out what was in doubt. A side that
led a rout from the first snap has almost no probability left to allocate, so a
dominant line in a blowout earns close to nothing — which is precisely why
[win share](#win-share) exists.

## Win share

**Owner:** `scripts/playoff_wpa.py`

Playoff value in **units of wins**. Each elimination game hands out exactly
**1.0** to the side that won it and **0.0** to the loser, so a player's total
reads literally — "he accounted for 1.4 of his team's 3 playoff wins" — and a
champion's nine starters sum to exactly the number of games they won: 3.0 when
they came through the quarterfinals, 2.0 when a bye carried them to the
semifinal. Asserted in code, per season.

**How the 1.0 is divided** — half by *leverage*, half by *production*
(`PRODUCTION_BLEND = 0.5`):

- **Leverage** — each starter's positive Shapley WPA.
- **Production** — each starter's points over positional replacement, the same
  baseline [Playoff WAR](#playoff-war) uses.

Pure leverage under-credits a rout, for the reason above. Pure production
overcorrects: with leverage gone, a comfortable win and a one-point semifinal
miracle pay the same, and the 2023 race collapsed to a dead tie. Half and half
keeps both claims live.

Both components use positive values only. A negative contribution cannot be a
negative share *of a win that still happened*, so those players take 0.0 rather
than a debt — their negative WPA is reported separately. If nobody was positive
(every starter under water, carried by the opponent's collapse), the win splits
evenly, because it still has to land somewhere.

## MVP and MVP+

**Owner:** `scripts/playoff_wpa.py`

Both are the round-weighted win share, on two different scales.

**Round weights.** A bye means the top seeds play one fewer game, and a
championship is not a quarterfinal:

```
quarterfinal 1.0    semifinal 4/3    final 2.0
```

The final is worth double a quarterfinal and half again a semifinal. An earlier,
flatter set (1 / 1.25 / 1.5) produced a 2023 MVP who never played in the final.

**Two scales, because one number cannot answer both questions.**

```
MVP  = 100 × weighted win share / THAT SEASON'S best run
MVP+ = 100 × weighted win share / the AVERAGE MVP-winning run
```

- **MVP** is within-year. The season's winner is always 100 and everyone else
  is a share of him. This is what makes the per-week MVP points readable —
  they are points out of a shared 100, and they sum exactly to the season score
  (the total is computed *as* their sum, so the row always adds up).
- **MVP+** is across-year, on the OPS+ pattern. 100 is a typical MVP-winning
  run, so 122 beat the average champion's best player and 72 was a thin year.

A single historical scale forced the season figure to lie about one of the two
— a thin year's winner reading 44 when he did, in fact, win it. Splitting them
lets both be true.

| Year | MVP winner | MVP | MVP+ |
|---|---|---|---|
| 2022 | George Kittle | 100.0 | 80 |
| 2023 | James Conner | 100.0 | ≈122 |
| 2024 | Brian Thomas | 100.0 | 72 |
| 2025 | Bijan Robinson | 100.0 | 126 |

(MVP+ rebases as seasons are added; `bracket.json` is the authority.)

**Where it breaks down.** Neither figure can go negative, because win share
cannot. The "who cost them" ranking reads raw WPA instead, which is signed. And
MVP+ rebases as seasons are added — a future run that beats the current best
rescales the history.

## Playoff WAR

**Owner:** `scripts/playoff_war.py`

The one playoff figure **not** conditioned on the result: points above what a
replacement-level player at the same position scored that week, converted to
wins. Credited win or lose.

It exists because every other playoff figure pays a loss nothing. Davante Adams
put up the biggest single contribution in the 2023 final and scores zero win
share, because his team lost it. In 2023, Breece Hall and Josh Allen produced
real WAR with 0.00 win share — their team lost every game it played.

This is the true analogue of basketball's Win Shares (production against a
replacement baseline, converted to wins by an exchange rate), where the other
playoff figures are closer to WPA.

**Two departures from the regular-season engine:**

1. **Sigma is imported from the regular season.** The points-per-win rate comes
   from the spread of team scores, and in playoff weeks the consolation
   bracket's unset lineups score low and inflate that spread — which quietly
   makes every marginal point worth *fewer* wins. Measured: 2025 week 15 read
   σ 41.4 against a regular-season 29.3, so an in-week rate would have
   discounted every quarterfinal by roughly a third.
2. **Elimination games only.** No placement games, no consolation bracket.

**Replacement level needs no correction** — `build_week` reads the player pool
and never anyone's lineup, so a team benching its stars cannot move it.

## Finish

**Owner:** `scripts/build_site_data.py`

Final placing is a **split column**. Places 1..N come from the winners
bracket; places N+1.. are the regular-season standings, *not* the consolation
bracket. The toilet bowl is a tournament a bad team can win, and in 2025 one
did: it would have placed a 1-13 / 90.9 ppg roster 8th and a 7-7 / 118.3 roster
10th. A team that made the playoffs is placed by the playoffs; a team that
missed never got that chance and is placed by the season it played. Gated on a
decided winners-bracket game, so an unplayed season has no placings.

---

## Team Elo

**Owner:** `scripts/team_elo.py` → `data/leagues/<key>/elo.json`

A running strength rating for every franchise, chess-style, built on
**all-play** results rather than head-to-head ones. Each regular-season week a
team's score is set against every other team's score that week, so a week is
eleven results instead of one and the rating measures the roster, not the
schedule.

- **Start:** every franchise at **1500** in the league's first season.
- **Carry-over:** ratings move from one season to the next untouched.
- **K:** `1.5 × (40 + 40 / week)` — 120 in week 1, 90 in week 2, 75 in week 4,
  about 64 by week 14 — and it **resets every season**, which is what lets a
  summer of trades and rookies show up quickly without a manual regression.
- **Update:** once per team per week,
  `K × (all-play win share − expected all-play win share)`, where expected is
  the mean Elo win probability against the other teams, from the ratings as
  they stood before the week. Ties count half. Every week is zero-sum.
- **Scope:** regular season only. Playoff and consolation weeks are ignored.

The constants were tuned against this league's 2022–2026 history so a mature
season ends with the top team roughly a **90% favorite** over the bottom one
(about a 380-point gap). Weaker settings left the best and worst teams about
80/20, when the best all-play team out-scored the worst in 52 of 56 regular
season weeks in 2022–25. The cost is weekly moves of up to about 80 points.

Because the input is all-play, Elo rewards **consistency** over raw volume: a
170-point week and a 145-point week can both be 11-0, while one 90-point dud
costs a lot.

## Scalar projections

**Owner:** `scripts/project_war.py` · **Model fit:** `scripts/aging_curves.py`
· **Output:** `projections.json`

Three-year forward WAR per rostered player, seeded from the **last completed
season** — `seasons.last_completed_season`, a season with a decided champion,
never `meta.latest` (which flips the moment a new season's week 1 freezes).
Everything below keys on that seed: the recency window, the durability history,
`age = base_age + (frm − seed)` and the published year labels.

1. **Level** — a recency- and games-weighted per-13 rate over the last three
   seasons (`RECENCY = [0.5, 0.4, 0.1]`).
2. **Shrink to draft capital** — `level = w·realized + (1−w)·prior`, with
   `w = depth/(depth+K)`. A rookie leans on pedigree; a proven veteran ignores
   it. The prior is shed entirely by a level of ~1.2 WAR.
3. **Age forward** — `next_rate = a + b·level` per position/age bucket, rolling
   each projected rate back into the level so the prior fades as seasons
   accrue. Durability (`DUR_STEP 0.15`, `DUR_MAX 0.30`) pulls proven perennials
   toward their own level.

**The curve fit weights by production.** Each (season → next season)
transition in the 2012+ corpus is weighted by `min(pts / the position's median
full season, 1)`. The played rule made `gp` mean "games dressed", which
silently disabled the old `MIN_GP` gate: QB buckets roughly doubled and half of
each became players at a level near −1.0, and least squares set the line where
the starters are too. Production weighting removes them from the fit without
leaving a hole in the support. Validated on four rolling holdouts (starters'
MAE 0.385 → 0.373; QB 0.543 → 0.534). A level-local grid alternative was
measured and rejected (worse end to end, because durability was fitted against
the biased line). Locked by `tests/test_aging_curves.py`.

**Three streams**, each with p20/p80 bands:

- **Natural** — the rate, i.e. a full healthy 13-game season.
- **Composite** — natural blended with Sleeper's year-1 projection aged along
  the natural decay shape. **Sleeper's weight is `BLEND_W = [0.9, 0.5, 0.1]`**
  — 90 % of year 1, 50 % of year 2, 10 % of year 3. Deliberately steep: Sleeper
  is the only input that knows this season's depth charts, and knows nothing
  about the ones after it.
- **Expected** — natural × availability, i.e. discounted for injury.

Composite carries **no** injury discount; only `expected` does.

**No Sleeper gate.** Every positive Sleeper projection counts at full weight
(`SLEEPER_GATE = "none"` in `project_matrix.py`; a 25-point floor was tried
and removed). Both arguments for a floor were measured and found wrong: the
pts→WAR line is fitted *on* the low-projection population (620 of 1041 QB
seasons sit below its zero crossing and track it), and a low projection does
not encode missed games because `gp` counts dressed games. Projected WAR is
production, not worth — a backup QB's optionality is priced by the market and
by DVI/CVI, not here.

## Analog projections

**Owner:** `scripts/project_war_knn.py` · **Output:** `projections_knn_hybrid.json`

A second, independent projection: find the players in the 2012+ corpus whose
last three seasons look most like this player's, and report what *they* did
over the next three years.

- **Distance** over a standardized feature vector — per-13 rate and points for
  each of the last three seasons (`SEASON_W = [1.0, 0.80, 0.60]`), age
  (`AGE_W 0.30`), experience (`EXP_W 0.45`), games (`GP_W 0.60`), a missing
  season penalised (`MISSING_PEN 0.50`). Z-scored against the position's own
  distribution, so age is priced in position terms.
- **Cohort** is everyone inside `MAX_DIST = 1.0954`, between `MIN_COHORT 12`
  and `MAX_COHORT 100`; cohort size is an outcome, not a parameter (Joe Milton
  has ~190 analogs, Josh Allen 11, Bijan Robinson 2 — then padded).
- **Projection** is the gaussian-kernel-weighted **median** of the cohort's
  realized WAR (`KERNEL_H = 0.5` × median cohort distance), with p20/p80 from
  the cohort itself. Median, because one Malik Willis cannot carry a projection.
- **A vanished analog is a zero, not a gap.** The players who fall out of the
  league are the answer to "what happens to players like him".
- **Closest comparables** ship with each projection: `TOP_N = 3`, with a 0–100
  match score (50 at `MAX_DIST`).

**No corpus→league rescale.** A fitted ratio of 0.9645 was removed: on the
honest sample size (four seasons, ratios 1.065 / 0.933 / 1.008 / 0.866) it is
indistinguishable from 1.0.

**Where it breaks down.** Rookies cannot be projected — the model seeds from
played seasons. Accuracy is no better than the scalar model (MAE ~0.63 either
way); the point is that it disagrees in *legible* ways — shape, and "didn't
play" as a state — which the scalar model cannot express.

## Points-first projections

**Owner:** `scripts/project_points.py` · **Outputs:** `projections_points.json`,
and under `--site` a rewritten `projections.json` plus `projections_scalar.json`

**Not a published figure.** No curve, index or screen reads this model. It is run
by hand and by the `backtest_curves.py` harness, where its natural curve trails
blend natural at every horizon among startable players.

**Why points first (Max, 2026-09-10).** WAR is points over the position's
replacement level *that season*, so projecting WAR directly projects two things
at once: what the player produces, and where the replacement line happens to
sit — which moves when a dozen other players at his position have a good year
and has nothing to do with him. A WAR model can therefore mark a man as
regressing when he did not regress.

So: project **points per game** and **games**, then hand every projected season
to the WAR engine's own pool logic, which sets that season's replacement level
from the projections themselves (the same greedy 108-slot lineup
`sleeper_war.build_week` fills). A player's WAR then moves only when his points
move.

**The model.** Gradient-boosted trees (`HistGradientBoostingRegressor`), one
per position per horizon year per target, with missing values left missing so a
rookie with no history and a veteran with no feature row fit the same model.
Inputs: three seasons of era-normalized ppg and games from
`nfl_history/waa_war_<yr>.csv` (including `nfl_history/early/`, 1999+), the
usage / expected-points columns of `features_<yr>.csv` for those seasons plus
their three-year means, availability (weeks lost to injury, weeks dressed
without a touch), age, draft round and pick, and experience. Bands are the p20 /
p80 of holdout residuals per position. `--backtest` scores it against a naive
"last season" baseline.

**The rookie arm.** A rookie has no NFL season, so his arm is fitted on the one
thing known the day he is drafted: draft capital. Per position, trees over every
class since 1999 — overall pick, round, age at the draft — to that class's
year-1/2/3 ppg and games, same targets, same era normalization, same WAR from
the pool. An undrafted rookie is priced at pick 260. Rows are flagged
`src: "rookie"`; veterans `src: "points"`; a row neither arm could read keeps
its scalar streams as `src: "scalar"`.

**`--site` overwrites the scalar model's file, so it is not run against published
data.** It reads the scalar model's `projections.json`, parks a copy at
`projections_scalar.json`, and rewrites `projections.json` in the same schema
(`proj` = WAR over a full 13 at the projected ppg, `expected` = WAR over the
projected games,
`composite` = the ppg blended with Sleeper **in points space** at
`BLEND_W = 0.9 / 0.5 / 0.1` and then priced through the *natural* pool's
replacement line — Sleeper's read adjusts a player's own number, never the line
he is measured against). It stamps `meta.engine: "points-first"` and exits
non-zero if it rewrote nothing.

**Where it breaks down.** `war_from_points` prices the pool over players
projected for at least one game; `pool_war`, the path that recomputes with
rookies in, does not filter — so veteran and rookie WAR are not measured
against quite the same pool (open, PROJECT_NOTES caveat 11).

## The six-curve matrix

**Owners:** `scripts/project_matrix.py`, `scripts/curves.py` · **Output:**
`projections_matrix.json`, and `blend_w` inside each player shard

Three models × two streams:

| | natural | composite |
|---|---|---|
| **scalar** | the aging-curve rate | + Sleeper at 0.9 / 0.5 / 0.1 |
| **analog** | the cohort median | + Sleeper, weighted by *trust* |
| **blend** | trust-weighted mix of the two naturals | + Sleeper at 0.9 / 0.5 / 0.1 |

**One seed for every arm.** Each arm must project *forward from the same
season*, and that season is the last one with a **decided champion**
(`scripts/seasons.py` — the same test `build_site_data.py` gates FINISH on),
never `meta.latest`, which flips the moment a new season's week 1 freezes. The
matrix refuses to publish when the scalar arm seeded past the last completed
season or the corpus is ahead of the league; an analog corpus merely a year
behind is a loud warning, not a refusal. `check_projection_coherence` in
`validate_data.py` repeats the check at the gate.

**Trust** measures how tight the analog cohort is relative to the position's
own median tightness: `trust = 1 / (1 + (d_med / d_ref[pos])⁴)`, halved when
the cohort was padded. Sleeper's year-1 weight on the analog composite is
`0.25 + 0.65·(1 − trust)` — a tight cohort keeps its own opinion, a loose one
defers to Sleeper. Without this the two composites agree to 0.02 WAR and the
scalar/analog/blend curves collapse from six to four. Sleeper's leg is always
aged along the *scalar* path: distrusting a curve's level while borrowing its
shape is incoherent.

**One owner per number.** `composite_path()` lives in `project_war.py`; the
matrix imports it and reads the scalar columns rather than deriving them, and
`remaining_frac` likewise comes from `inseason.py`. Tests lock both — the
matrix must not re-grow a composite formula or its own week arithmetic, and its
scalar columns must equal the scalar model's own file exactly.

**The published default is `blend_composite`** (`curves.DEFAULT_CURVE`,
mirrored by `DEFAULT_CURVE` in `src/lib/model.ts`). Blend over scalar because
the analog arm is a real second opinion; composite over natural because
Sleeper is the only input that sees this season's depth chart.

**Which file a curve falls back to.** Every curve falls back to
**`projections.json`**, the scalar model, for a player the matrix does not carry:
a `*_natural` curve to its `proj` stream and a `*_composite` curve to its
`composite`, so a fallback never folds Sleeper into a natural.
`--curve scalar_composite` therefore still reproduces the pre-matrix numbers
exactly (393/393, locked by a test).

**The model is a site-wide control.** The masthead's model picker (two
controls: which model; whether Sleeper is folded in) switches DVI, CVI and
projected WAR everywhere at once. The URL carries it as `?m=<curve>` so a
shared link shows the sender's numbers; localStorage only remembers it
between sessions; the default is the absence of the param.

**Staleness.** The scalar arm advances nightly; the analog corpus
(`nfl_history/*.csv`) rebuilds only on the `war-history` job, every January 15.
A SEED warning from the matrix means the two arms are reading different
histories. That is expected from the title game until the 15th; after that, run
`war-history`. A DATE warning means the nightly analog step broke. A seed
*past* the last completed season is not a warning at all: it exits non-zero,
and the nightly restores yesterday's matrix rather than publishing curves that
disagree about what year one is.

## In-season outlook

**Owners:** `scripts/inseason.py` and `src/lib/outlook.ts` (one formula, two
languages, kept in lockstep) · **Published in:** `projections_matrix.json`
`meta.inseason` and each row's `banked` / `gp`, copied onto every player shard

Year 1 of every curve above is a **full-season** figure for the roster season.
That is the right thing to feed a model and the wrong thing to show a reader in
week 4, when four of those weeks are settled fact with a realized WAR attached.
So the displayed season figure splits at today (Max, 2026-09-21):

```
outlook        = banked + year1 × remaining_frac
remaining_frac = (reg_weeks − weeks_played) / reg_weeks
```

`banked` is his realized regular-season WAR so far — `<season>/summary.json`,
the same column the stats page prints. `reg_weeks` is the **league's** regular
season, `playoff_start − 1` (14 for Big Dog), and `weeks_played` the number of
scored regular-season weeks in that season's `matchups.json`; `build_site_data`
writes a week into that file only once it has points, so those weeks *are* the
played weeks and a week in progress is correctly not one of them. Week 0: the
factor is 1.0 and the outlook IS the projection. Week 14: the factor is 0.0 and
the outlook IS the banked season.

**The pipeline publishes facts; the browser does the arithmetic.** The block
appears only while year 1 is the roster season and that season is underway but
unfinished — so the offseason is untouched, and a projection that has already
rolled forward is never prorated.

**Nothing here re-prices a player.** DVI, CVI, the value bridge, the pick tiers
and the trade machine all keep reading the un-prorated year-1 WAR: banked WAR
has no trade value, and an index that shrank to it by week 14 would price every
asset at nothing in December and jump in January. The outlook is a presentation
of the season and is labelled as one — "2026 outlook · 4 wks banked".

## DVI (Dynasty Value Index)

**Owner:** `scripts/blend_values.py`, run by `scripts/index_models.py` ·
**Output:** `dvi.json`, and all six curves in `index_models.json`

An ensemble trade rating in the spirit of passer rating: each signal is clamped
into a meaningful range (below a floor earns no credit, above a ceiling earns
no extra), then weighted and summed — so no single flawed signal dominates and
separation comes from excelling across all of them.

```
DVI = 0.50 × market  +  0.50 × non-market
      market     = KTC + FantasyCalc
      non-market = projected WAR (1.0), roster% (1.0), start% (1.2)
```

`MARKET_SHARE = 0.50` makes it a genuine second opinion rather than a KTC echo.
The KTC figure is the ladder that prices *this* league's TE premium
(`ktcTep` for Big Dog), falling back down the ladder to base `ktc`.

**A market price lasts 30 days past its source's last quote.** Through a missed
day or a brief delisting the last price carries forward; after 30 days it is
dropped, and a player left with no price from either source leaves `values.json`.

**Projected WAR is the year-1 figure of the selected curve** (default
`blend_composite`). Year 1 is inherited from the pre-matrix index, and is the
odd part of a *dynasty* index — left alone deliberately, because changing the
horizon moves every published figure and is a separate argument from changing
the model.

**start% is the subtle one.** It blends the crawl's season average with the
most recent week on a schedule that trusts the recent week early (when data is
thin) and shifts to the season average by week 8, so one injured week never
tanks a value. Injured-flagged players skip the start component entirely while
the recent week still dominates.

Both halves are read from **finished weeks** (since 2026-11-14): each league's
lineups as they were actually set for a week that is over, joined to who played
it. A roster's week is left out when nobody was plainly setting that lineup: it
started a player on bye, left a slot empty, or started someone who had not
played in two straight games. An abandoned roster still starts its week-1
studs and benches whoever broke out after the draft, so counting it understated
exactly the players a usage signal exists to find. The verdict is per roster,
per week. The "most recent week" is the latest finished one, not the lineup as
it stands mid-week, which before Sunday is mostly last week's.

**Six curves, one file.** `index_models.py` computes DVI and CVI under every
curve from one load and writes them together (~180 KB) so a model flip is free
and no two screens can disagree. `--curve scalar_composite` reproduces the
pre-matrix numbers exactly (393/393, locked by a test) — that equivalence is
what makes any future diff readable.

**`has_analog` / `has_sleeper` are claims about the projection, never about
the figure.** 65 players have no analog cohort; their WAR is identical across
curves in all 65 cases and their DVI in only 4, because the index clamps on
percentiles of the whole field and changing the model reprices everyone around
them. Read them as "no second opinion was measured for him", never as "this
number won't move".

## CVI (Contender Value Index)

**Owner:** `scripts/contender_index.py`, run by `scripts/index_models.py` ·
**Output:** `cvi.json`, and all six curves in `index_models.json`

DVI's opposite number: what a player is worth over **one** season.

```
CVI = 0.50 × FantasyPros ECR  +  0.50 × non-market
      non-market = projected WAR (1.0), roster% (0.4), start% (1.4)
```

ECR is a *redraft* consensus and therefore already scoped to this year.
Roster% and start% come from the dynasty crawl until the redraft crawl covers
`REDRAFT_SIGNALS_MIN = 250` leagues, at which point CVI switches to redraft
signals — a win-now roster rate is the honest input for a win-now index.

**The consequence that matters: no age channel.** DVI inherits a youth premium
through KTC and FantasyCalc; CVI has no way to see a birthdate. A 29-year-old
who is a top-5 player this season reads like a top-5 player.

**Known open question.** Team-level CVI barely differs from team-level DVI —
the two diverge sharply per player but rank *teams* almost identically.

## Pick values: Bridge A and Bridge B

**Owners:** `scripts/pick_value.py`, `scripts/value_bridge.py` · **Outputs:**
`pick_values.json`, `value_bridge.json`

Two independent routes to what a rookie pick is worth, blended by sample
confidence and pick maturity.

**Bridge A — empirical.** What picks at each slot have *actually* returned: the
league's own rookie drafts plus millions of pick observations across a crawled
corpus of 12-team superflex leagues (classes 2019 onward,
`data/rookie_pick_corpus.json` — its meta carries the current count), every
season calibrated to this league's WAR scale. The crawl's weight is capped
(`CRAWL_BUDGET = 40` per slot, largest-remainder allocated) so one famous pick
cannot own a slot's median. A player-season with no source is skipped, not
zeroed — but a player who is out of the league is a real 0.0.

- `picks` — every slot 1.01–4.12 individually.
- `bands` — Early/Mid/Late tiers per round (picks 1–4 / 5–8 / 9–12), larger samples.
- `hit_rate` — share of picks returning ≥ 1.0 WAR over their first three seasons.
- `out_rate` — share out of the NFL **for good** by year k (no trace in year k
  or any later observed season, so it's cumulative). Published only for years
  ≥ 4 draft classes deep; deeper years are class-thin survivor noise.

A year-since-draft column publishes only once *every* slot clears its round's
observation bar, so a published column is honest everywhere on the board.

**Bridge B — market-implied.** An isotonic (monotone) regression fit from
market value to projected 3-year composite WAR, applied to the market's own
pick values. The pick curve is position-agnostic on purpose: picks have no
position, so the bridge must not either. A per-position fit (`fits_by_pos`)
exists only for player-level implied WAR, because the global curve put 93 % of
QBs on one side of it.

**A pick's net option value** (`src/lib/rosterModel.ts`) is Bridge A's band
stream with outcomes clamped at 0, the Late-4th band subtracted as the
waiver-dart baseline, and a monotone pass so 3-year totals never rise down the
board.

## Draft results

**Owner:** `scripts/draft_analysis.py` · **Output:** `drafts.json`

Every league rookie pick against its slot. Expected WAR is compared over the
*same elapsed window* — a 2024 pick with two seasons played is measured against
the slot's expected years 1–2 — and the "should have taken" alternatives are
restricted to players drafted *later* in that same draft. Realistic
alternatives only. A traded pick names the original owner's roster, not a board
position; `draft_slots.py` resolves the slot (with `SLOT_FIX` for the 2023
roster whose owner Sleeper lost).

---

## Trade machine

**Owner:** `src/lib/tradeModel.ts` · locked by `tests/tradeModel.test.ts`

One pinned outgoing basket, priced against many competing offers, so every row
of the comparison shares a denominator. Each side is scored in three
currencies — **market** (KTC), **DVI**, **CVI** — plus 3-year projected WAR,
and deltas are signed on both sides *per currency*, never combined. DVI and CVI
answer different questions and routinely point at different sides; refusing a
single verdict is the point.

**Consolidation.** Two 4500s are not a 9000: a roster has 108 starting jobs
(12 × 9) and a lesser asset spends weeks on the bench. Each asset's value is
scaled by its expected *utilization*, a logistic in its value:

```
s(v) = u_min + (1 − u_min) / (1 + exp(−(v − v50) / τ))      u_min = 0.10
market  v50 3400, τ 1200     dvi  v50 34, τ 24     cvi  v50 72, τ 9
```

`v50` sits near the 108th asset in each currency. A package's *effective*
value is `Σ v·s(v)`; the difference from face value is the consolidation
adjustment, shown as its own ledger row and never folded into a total. WAR
gets no adjustment — `s(v)` is defined in market and index points, and a WAR
sum is in neither space. `dynasty_movers.py` carries the market curve's
constants and must stay in lockstep.

**Picks carry an index.** A pick has no DVI or CVI of its own; the machine
estimates one from its market price through a monotone KTC→index fit over the
loaded player field, then shapes it by timing: `value_bridge.json`'s per-band
per-year stream under a CVI kernel `[1, 0.35, 0.10]` (a 2028 pick is nearly
worthless to a contender) or a DVI kernel that decays ~5 % a year. Estimates
print with `≈`; anything the estimator declines prints `—`, never 0.

## Trade ledger

**Owner:** `scripts/trade_analysis.py` · **Outputs:** `trades.json`,
`trade_snapshots.json`

Every trade in league history with what each side actually got.

**Realized WAR** counts only while the acquired player was *starting for the
acquiring team*, from the trade week onward; one hop only (a re-traded player
is not chased). Picks resolve to the player selected. Multi-year streams
collapse to one number with the per-team discount `δ = 0.7` (year 1 in full,
year 2 at δ, year 3 at δ²; Max's settled range is 0.6–0.8) and a lag for picks
that cannot produce yet.

**The live season is counted once** (2026-09-21). A side's `total` is
`war + future`, and in-season those two overlap: `war` accrues week by week
while `future`'s first term is a full 13-game projection for the season being
played. After week 1 of 2026 the overlap was already 13/14 of every held
player's year one; by the end of the regular season it would have been all of
it. So year 1 of the unrealized stream — and only year 1 — is prorated by the
fraction of the roster season's regular season still to come:

```
remaining = (reg_weeks − weeks_played) / reg_weeks        # inseason.py
```

the same fraction the in-season outlook uses, derived from the same
`matchups.json`. Later years and `δ` are untouched, and `δ` still discounts by
*year* (1, δ, δ²). Out of season the factor is exactly 1.0 and the ledger is
bit-for-bit what it was: before kickoff `weeks_played` is 0, and after the title
game the projection's year one is already next season, with none of it played. A
pick for a future season is
deferred by its lag and so is never prorated. `trades.json` carries the factor
as `meta.year1_remaining`.

**The at-trade snapshot is frozen.** When a trade first appears, its
projection, KTC and FantasyCalc values are written once and never overwritten,
so "projected then" cannot be rewritten by tonight's projection. Merging is
enrich-only; the single exception backfills a pick's market value that froze as
null before picks were priced. A guard refuses to write a ledger whose newest
trade predates the committed one — a rebuild rode a feature push on 2026-08-21
and clobbered three August trades.

The snapshot inherits the proration, and should: a trade made in week 5 handed
the acquirer nine weeks, not fourteen. **Two snapshots predate it** — the
trades dated 2026-09-09 and 2026-09-10, whose `exp` froze un-prorated. Frozen
means frozen, so they read a little rich against every later in-season trade.

The Ledger view colors nothing: it records a settled fact. The trade machine
evaluates a hypothetical and is allowed to say who gains.

## Dynasty movers

**Owner:** `scripts/dynasty_movers.py` · **Output:** `data/dynasty_movers.json`

Who is going for **more** than their value, and who for **less**, across the
crawled corpus of dynasty-league trades (trailing 7 days, anchored at the
corpus's newest trade).

- **Centerpiece attribution.** For a two-sided trade, each side's package
  delta is assigned to that side's highest-valued asset, when that asset is a
  player: `delta(P on side A) = value(side B) − value(side A)`. A side whose
  centerpiece is a pick contributes no mover.
- **A player's own value is never deflated.** The consolidation curve enters
  only as a package-level adjustment — the best asset at face, lesser assets
  scaled by `s(v)` — so a 1-for-1 reads in pure KTC.
- Each trade is priced on the KTC ladder matching *its* league's TE premium,
  fetched live for leagues the signals crawl has not classified.
- Picks are KTC's generic mid value for the (season, round); FAAB is 0.
- Floors: value ≥ 2000 (a 900-point scrub overpaid by 90 % is trivia), and an
  adaptive minimum trade count `max(3, 0.08·√trades_scored)`.

## Benchmarks

**Owners:** `scripts/sleeper_crawl.py --mode outcomes`, `scripts/benchmarks.py`
· **Output:** `data/benchmarks.json` · **Site:** Insights

What a championship roster looks like, measured over every 12-team superflex
dynasty league the crawl can reach (~170k league-seasons, ~875k rosters as of
2026-09): the average championship lineup by slot, drafted-vs-acquired share by
league year, champions' draft capital, playoff persistence, and turnaround
rates from the bottom third. Four crawl shards emit *counts and sums only*
(a rate cannot be added); `benchmarks.py` merges and divides once, and every
published rate carries its denominator. Below `MIN_N = 20` a rate is null and
the site prints `—` with `n` in the tooltip. `LEAGUE_YEAR_CAP = 8` bounds the
league-year axis.

## Slot values

**Owner:** `scripts/slot_value.py` · **Output:** `data/slot_values.json` ·
hand-run

What a lineup slot (QB1, QB2, RB1 … TE1) is worth, priced the way a pick is:
the **median** production at that slot (a champion's mean is inflated by a
handful of superteams) and the hit rate against the position's franchise bar,
in three scopes — all rosters, champions, the field. The champ-vs-field gap is
the point: a slot where champions and the field agree is a slot that does not
decide titles. QB2 is judged against the QB bar — a superflex starter is a
starting quarterback. Needs the outcome corpus rows, which are artifact-only,
so it is run by hand and validated only when present.

---

## Franchise players

**Owner:** `scripts/franchise_players.py` · **Scope:** `nfl_history/waa_war_<season>.csv`, 2012 onward

A **franchise player** cleared his position's bar in at least **three separate
seasons**. Seasons need not be consecutive.

| Position | Bar | Its rank-12 season value | Elite bar |
|---|---|---|---|
| QB | 1.00 | 1.003 | 1.60 |
| RB | 0.70 | 0.693 | 1.30 |
| WR | 0.85 | 0.845 | 1.30 |
| TE | **0.50** | 0.290 | 1.00 |

The bars are position-specific on purpose. A flat 1.0 WAR test returns 23 QBs
and 5 TEs, which measures the shape of the positions rather than the players
inside them. Three of the four sit at their position's twelfth-rank season
value, so "franchise" means the same thing at each: a genuine starter, three
times over. `ELITE_BAR` is the same idea one tier up.

**Tight end is a judgment, and is documented as one.** At its rank-12
equivalent of 0.29 the bar admits fringe starters, and no threshold produces a
QB-comparable count — the position averages 0.034 WAR by TE20 and is negative
by TE22, so the players simply do not exist. 0.50 is set where the admitted
players are ones a manager would actually have wanted. It returns 14 against
23–25 elsewhere. **That gap is the finding, not an artifact to tune away**:
tight end produces roughly half as many franchise players as any other
position, and one of them (Kelce, 11 qualifying seasons) accounts for more than
the bottom five combined.

### Position is current-state, and applied to every season

`nfl_history.py` reads one position per player from nflverse's players table —
whatever he is listed as now — and uses it for his whole career. Nothing in the
output reveals this: **no player in the corpus ever changes position.**

It is not only a label. `pos` drives `score_row()`, which applies the TE
premium, and the pool a player is ranked inside, which sets his replacement
baseline. A player whose eligibility changed is therefore *scored* and *pooled*
under his final role for every season he ever played.

The measured scale is small. Nine of 914 players disagree between nflverse and
Sleeper (1.0%), and only one of those ever cleared 0.5 WAR. Correcting the one
case that reached a published table — Jordan Matthews, a WR through 2016 who
finished his career listed at TE — moves TE6 by −0.015 and TE12 by −0.009
across 2012–2025, and moves TE1 and TE3 not at all.

Known cases are corrected at the source in `nfl_history.POS_OVERRIDE`, which is
season-ranged so a correction reaches scoring and pooling, not just the CSV
label. Two kinds of entry live there:

- **Corrections.** Matthews is WR through 2016, then falls back to the source.
- **Pins.** Taysom Hill and Logan Thomas are fixed at TE because that is the
  eligibility the league actually scores, whatever they line up as. Pinning
  players whose sources already agree stops a future nflverse reclassification
  from silently rewriting their history.

Deliberately **not** overridden: Cordarrelle Patterson and Ty Montgomery were
genuinely startable at two positions for years. Either label is defensible and
choosing one would assert precision the data does not have.

The limitation that remains: for any player whose eligibility changed and who
is not in the override map, the whole career is scored under today's label.
The live league data uses the same current-state rule, so the two sets agree
with each other — but a reader comparing a 2014 tight end list against
contemporary reality will find names that were never tight ends.

An override only takes effect on a rebuild: `nfl_history.py` regenerates
`waa_war_<season>.csv`, and every figure downstream of it moves with them.

## Honors

**Owner:** `src/lib/honors.ts` · rendered by `components/HonorMarks.tsx`

Five marks a league career can carry, rarest-first after the team result:

| Mark | Rule |
|---|---|
| Championship | on the winner's roster in the title game — starters and bench, from the week the final was played (the widest tier, ~29 a season) |
| MVP season | most WAR in the league that season |
| Positional king | most WAR at his position that season |
| Elite season | top 2 % of season WAR at the position, all seasons pooled (a per-season p98 would collapse into "king") |
| Franchise bar | cleared `FRANCHISE_BAR` for the position (QB 1.0 / RB 0.7 / WR 0.85 / TE 0.5) |

**Honors are awarded only over SETTLED seasons** — the same "decided champion"
test `seasons.py` and `build_site_data.py`'s FINISH column use, mirrored in
`src/lib/seasons.ts`. An MVP season, a positional king or an Elite season is a
claim about a finished year; scoring the season in progress handed out marks in
week 2 and quietly re-awarded them every week. Team honors
(`src/lib/teamHonors.ts`) follow the same rule.

When a career splits across franchises, **production splits week by week and
a season's finish and honors go whole to the primary owner** — the franchise
that held him most weeks. Splits are cut on change-of-hands boundaries so a
week on waivers between two managers lands with exactly one franchise and the
split sums back to the season's WAR.

---

## Conventions that hold everywhere

- **Nulls are em dashes, never zero.** A rookie class that has not played
  returns `—`; `0.00` would read as "returned nothing".
- **Signed values** use `+` / `−` (U+2212), colored, neutral within ±0.005.
- **Indices (DVI, CVI, MVP) are never metered.** They are already normalized
  0–100; a bar restates the number.
- **Estimates are marked.** A pick's index, or a basket total containing one,
  carries `≈`.
- **No lookahead, anywhere.** A figure describing week W is built from data
  available before week W; a trade's "then" is frozen when the trade lands.
- **Rows add up.** Where a table shows components and a total, the total is
  computed as the sum of the displayed components, not rounded separately.
- **One owner per number.** A figure is computed in one place and read
  everywhere else. Where two languages must agree (`curves.py` ↔ `types.ts`
  `MATRIX_CURVES`; `dynasty_movers.py` ↔ `tradeModel.ts` market curve;
  `inseason.py` ↔ `outlook.ts` for the outlook formula) the pairing is named in
  both files, and `tests/test_lockstep.py` pins the trade-curve constants
  across the language boundary.

## Verifying any of this

The methodology decisions above are locked by the test suite — a failure there
is a change in what a figure *means*, not a broken build:

```
python -m unittest discover -s tests      # the invariants (857 tests, 31 files)
npm test                                  # the trade machine and lib logic (Node ≥ 22.18)
python scripts/validate_data.py           # published-data consistency
```

Five tests are gated on a local Sleeper dump or crawl sample and are skipped
in CI — `tests.yml` pins that count. See the testing section of
PROJECT_NOTES.md.

Each engine also has a `--probe` mode that reports without writing:

```
python scripts/playoff_wpa.py --probe
python scripts/playoff_war.py --probe
python scripts/week_odds.py  --probe
```

The two playoff probes read the raw Sleeper dump in `sleeper_data/`, which is
gitignored — on a fresh clone they exit with "players.json missing" and report
nothing. Run `python scripts/sleeper_pull.py <league_id> --players` first, or
point `--raw` at an existing dump. `week_odds.py --probe` is the exception: it
prices played weeks straight out of committed `data/`, so it works anywhere
(only the projected-lineup half needs `league.json` from a dump).

## Trade volume (Insights, Trade tab)

A one-time scrape, not a pipeline step. `scripts/trade_volume_scrape.py` takes a
fixed sample of the leagues in `data/crawl_leagues.json`, follows each one back
through `previous_league_id` to its founding season, and counts completed trades
per league-season (`type == "trade"`, `status == "complete"`, one per
transaction id). It writes `data/trade_volume.json`, which is committed by hand
and is the only thing the tab reads from the scrape.

- **League-season.** One Sleeper league id, from one renewal to the next. It
  holds that offseason as well as the games.
- **League year.** Counted from a league's first dynasty season, and published
  only for a league whose chain reaches a founding season.
- **Vs season.** A league-season's trades over that season's median, then the
  median of those ratios by league year, so a busy calendar year does not read
  as an age effect.
- **Through week 12.** Trades filed under legs 1 to 12, the same cut for every
  year, so an open season compares. Sleeper files everything before kickoff
  under leg 1; the offseason share uses the trade's date against September 1.
- **Class.** Leagues founded the same year as this one. A (class, season) cell
  with fewer than 20 leagues is not published.
- **Percentile.** This league's count ranked in that season's histogram: the
  share of leagues below it plus half the ties. The league's own counts come
  from its `trades.json`, and for the open season they stop at the scrape's
  timestamp, because the field's do.
- **What it cannot see.** Every sampled league is alive today. Leagues that
  folded earlier are missing, which flatters older seasons.
