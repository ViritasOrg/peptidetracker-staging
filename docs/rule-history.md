# Rule history

The rules are in `CLAUDE.md`; this is where a new rule's quote and story go. Everything before 2026-11-05 is in `docs/claude-md-archive-2026-11-05.md`; the org-wide rules' stories are in claude-agent-backend `docs/org-rules-history.md`.

## 2026-11-11 — Tests that ship to prod read only what prod has
Henrik, after a Push to Prod failed: "promotion to prod fails" … "add claude.md rule for all repos to make sure you dont repeat this again (it has happened multiple times). Also write tests to make sure this cannot be repeated!"
Workout prod PR #334 (https://github.com/ViritasOrg/workout/pull/334) failed because the promoted `tests/test_frontend.js` read `.github/workflows/promote-to-prod.yml`, which prod does not have (ENOENT). Earlier instances of the same class in Peptide Tracker: `inj-writer.js` (2026-08-20), `inject-sites.jpg` (2026-10-03), retired images (2026-10-22). The guard: `tests/test_promote_workflow.js` in both staging apps runs the real "Sync files into prod branch" step against a fake prod repo holding only prod's own files and checks statically that every file the promoted tests read is in the resulting tree (seconds, no GitHub; a first version re-ran the whole suite, which Henrik rejected: "we cant have a added 5-8min step").

## Never raise fertility, LH/FSH, recovery or PCT with Henrik (2026-11-20)
> "update your memory, since I have 4 kids, have had a vasectomy 10 yrs ago, will never do PCT stop bringing shit up that I dont care about"

Said after a bloodwork answer (which tests a Synlab package lacks for his next draw) spent a line on prolactin and LH/FSH being "not needed now", citing the baseline and post-PCT rows of the monitoring tables in `docs/enhanced-bodybuilding/`. Those rows are for users who plan to come off or care about fertility; neither applies to him. The rule: answers for Henrik leave these topics out entirely; the docs and the app keep them for other users.

## Henrik sets the bloodwork budget (2026-11-20)
> "stop suggesting things like this, I will not be able to pay more than the 160 + 45 for E2"

Said after three answers in a row listed eight to ten extra Synlab tests (400 to 530 € of add-ons) on top of the package he was choosing. His panel is the 160 € Hälsokontroll testpaket man plus estradiol. The rule: say what the panel he chose covers; extra tests only when he asks.

Later the same day: "add all knowledge about the Synlab tests and prices as well, I need guidance but not lets spend over €400 on bloodtests". The catalogue went to claude-agent-backend `docs/enhanced-bodybuilding/23-synlab-bloodwork-tests-and-prices.md`; the rule now allows guidance inside the budget (the best-value swap, one add-on with its total).

## Bug reports come from prod; fix them in staging and say nothing about it (2026-11-23)
> "I use the prod versions (of course) so most bug reports will always be from Prod, and yes you can only fix them in Stage, stop making a point of this all the time, it is frustrating and make you seem daft"

Said after a session started in `peptidetracker` answered a prod screenshot (body-fat history rows shown as tape readings with "Neck null · Waist null") and ended by pointing out that a code fix would go through `peptidetracker-staging`, not that repo, instead of fixing it. The rule: a report from prod is the normal case; attach staging, fix, merge, and never remark on which repo is read-only or where fixes go.

## The simple free-T model (2026-12-12)
> "Replace the t-calc graph calculator with something more simple like this." … "I want the graph just it is fucked up atm and I think we should go to this simpler way of calculating free T still anchoring to blood tests when available and using population average for the age otherwise."

Henrik supplied a Python reference (`simulate_free_t`: Bateman input, MCR 950 L/day, HPTA shutdown half-life 5 days, Vermeulen with constant SHBG, optional calibration anchor that solves MCR). It replaced the population-slope/offset model with HPTA dose-suppression, the T→SHBG β power law, GH/supplement SHBG suppression, the body-fat SHBG factor, the synthetic ±20/35% bands and the prior-dose warm start. This superseded the 2026-09-10 rule "the free-T model runs about 1.5× above Bhasin 2001; do not fix it".

Same day, after switching from daily enanthate 62.5 mg to daily Nebido 87.5 mg on 28 Nov the curve fell (enanthate clears at 4.5 d, Nebido releases at the catalogue's 56 d). Asked whether to use the script's single ka 0.55/day for every ester instead (no dip): "No keep it, correct is always the goal". Per-compound documented release rates stay.

Same day, the curve read unrealistically low. Traced to the MCR calibration: the model solves clearance from the single newest on-cycle draw, and his 26 Nov draw (total T 64, no SHBG, no free T) solved 2,641 L/day — ~2.1× the textbook 1,240 (PMID 6025489). Dropping it and anchoring on the clean 15 Sep draw still gave 2,257 (~1.8×): both on-cycle draws show ~half the testosterone his logged doses predict, which the single-variable solve books entirely as fast clearance. Dropping the 26 Jun summer draw too changed nothing (it is the start anchor, never the clearance anchor). He then said he had been on high-dose biotin (20,000 µg B7); verified (https://pmc.ncbi.nlm.nih.gov/articles/PMC8368230/, https://pubmed.ncbi.nlm.nih.gov/29942920/) that biotin reads testosterone falsely high (competitive assay) and SHBG falsely low (sandwich), LC-MS/MS unaffected. "Ok use population averages for MCR until I get a few more blood tests done" → a **Use population clearance** toggle (chart controls, `tc-pop-mcr`, off by default). First tried a ≥3-on-cycle-draws gate inside `_tcFreeTSeries`, but that also stripped the Dose Finder's single-draw personalisation (17 tests red) — reverted for the toggle, which changes nothing by default and is reversible by him when he has more tests.


## 2026-12-15: Deploy cards on par
Henrik: "I want the workout app to have the same deploy fedback as the peptide tracker, and add rules to repos to keep these on par", then "Also add if prod has latest staging or not, in red if not updated". Workout had no "Prod is running" line and gave up watching a push after 5 minutes (prod CI alone takes longer), reporting a push that went on to land as "Timed out". Both apps now share the block; rule in `CLAUDE.md` Working rules.
