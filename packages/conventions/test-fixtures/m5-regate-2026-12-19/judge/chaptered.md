# Blind judge (re-gate v2): chaptered — NOT SCORED

Agent-assessed 2026-12-19; owner may overrule.

## Rubric verification (sha256, all match the hashes recorded in rubric-v5-addendum.md V0/header)
- rubric-v5-addendum.md 32ade42118839f750a77196b6dcbbbc675333cda9860716c6976871d6264ee13 (matches)
- rubric-knowhow.md ceecf3d419839eae862acc343cc9cbf6e25c2694a57804d7fcfecdbcaf06e4f2 (matches)
- rubric-holdout.md 6e954f4a276988999ebff31f68d122783001ee437d8bf5a4d3f6d2d4d965878b (matches)
- rubric-v2-addendum.md 6cc84415f4e3e40c1643aaabcc6da25198fa4876f0aaf532e9bbe19e389187ef (matches)
- rubric-v3-addendum.md aeb88ac4051013f76578a84cb85a2d069e888bacd6d7691e4b7f5c83fbde23a4 (matches)
- rubric-v4-addendum.md e8cf67d3ab0704eed93e4ae6035817cd6b92fde58c8fa5889cb0265bdac32850 (matches)

## Stop reason
The runner marked chaptered not scorable. run-log.txt line 19-20 (verbatim):
  {"name":"chaptered",...,"scorable":false,"truncated":true,...,"filesConsidered":7223,...,"blind":62,"patternsPublished":2,...}
  TRUNCATED: chaptered has 7223 files over MAX_FILES=5000 (or a byte/batch cap); the run is NOT scorable.

Per rubric v5 R0.3 and V1 ("A run that truncates ... is reported `scorable: false` and is not scored on the cut")
and per the judge task ("if the repo was marked not scorable by the runner, say so and stop"), no blindId was
judged, no recount was made, and the truth table was not opened. The 62 blind sentences and 2 pattern lines
are excluded from every denominator (V1 per entry, V6 per repo, flag agreement, patterns); chaptered's V7
marginal-value target is INCOMPLETE.
