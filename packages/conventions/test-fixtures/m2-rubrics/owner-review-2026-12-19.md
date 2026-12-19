# Owner review (owner proxy, agent, with web research) 2026-12-19

Written before any run. Sources: web searches 2026-12-19 (Cockburn/Wikipedia/arc42 hexagonal; Martin 2012 clean architecture blog; Bogard vertical slice via secondary sources; modular monolith guides incl. Grzybek, Jovanovic, GitLab handbook; arXiv 2602.11988). Fowler's own Repository text and microkernel definitions did not come back from search; those two criteria rest on my knowledge of PoEAA (Repository: collection-like abstraction over persistence) and POSA1 (microkernel: minimal core plus plug-in components behind an SPI).

## Verdict rule (all patterns)
- yes: a maintainer would name it as the architecture or as a clearly present, deliberate pattern, with the pattern's defining property holding across most of the code.
- partial: the defining property holds deliberately in part of the code (one subsystem, or structure without enforcement). Accidental resemblance is "no".
- no: absent. not-applicable only if the repo has no deployable code (none of the six).

## Criteria
1. layered: code split into horizontal tiers (presentation / application / domain / data) with a stated and enforced dependency direction (Fowler PoEAA). Inward-pointing variants count; they are layered too.
2. hexagonal: an application core owns ports (interfaces for what drives it and what it drives); adapters implement them; source dependencies point only inward; wiring happens at a composition root (Cockburn 2005/2024). Ports for only some collaborators = partial.
3. clean-onion: concentric rings with the dependency rule (inward only, DIP at the boundary) and a framework-free domain (Martin 2012, Palermo 2008). Ring names are not required; the enforced rule and framework-free core are.
4. modular-monolith: one deployable, internal modules aligned to business capabilities with enforced boundaries (public interface only, no deep imports), ideally per-module data ownership (Grzybek, Jovanovic, GitLab). Feature folders without enforcement = partial at most; no deliberate modules = no.
5. package-per-module: a workspace where each module is its own package/manifest with an entry point. Packages that are layers or deployables rather than modules = partial.
6. mvc: models, views and controllers as the organising structure (Fowler, GUI Architectures). A SPA over a JSON API, or a few templates, is not MVC.
7. plugin-microkernel: a small core with an SPI and independently authored plug-ins registered or discovered at runtime. One small registry = partial.
8. multi-deployable: three or more separately built and run processes or artifacts that the repo itself ships (own Dockerfile or entry point), not just a database or proxy.
9. serverless: function-per-handler deployment on FaaS (Lambda, Workers). A long-running server is no; one deliberate Worker among other deployables is partial.
10. vertical-slice: code grouped by feature, each slice cutting through all layers with minimal sharing across slices (Bogard 2018). Feature folders over shared horizontal layers = partial.
11. repository: a collection-like abstraction (named interface) over persistence, with the domain depending on the interface and a concrete implementer. Module-function stores with no interface are a gateway, not a repository: no, unless a real port exists nearby (then partial).
12. strategy-adapter: one interface with several interchangeable implementers selected at configuration or runtime (GoF Strategy/Adapter). Needs 2 or more implementers actually present.
13. decorator-wrapper: a class that implements interface I and holds an I, delegating and adding behaviour (GoF Decorator). Alternates, factories and inheritance do not count.
14. use-case-classes: application logic in single-purpose interactor/use-case classes with one entry method. Hooks, closures or free functions: no.

## Verdicts changed
| repo | pattern | from -> to | reason |
|---|---|---|---|
| knowhow | layered | partial -> yes | same evidence is yes in chaptered/quack; inward-direction layering is layering |
| knowhow | clean-onion | partial -> yes | Martin's rule is the inward dependency rule, not ring names; consistent with chaptered/quack |
| juice-shop | mvc | yes -> partial | views are 5 small templates, SPA is the UI; a maintainer would not call it MVC |
| VoiceStudio | modular-monolith | partial -> no | no deliberate or enforced boundaries; partial is for deliberate adherence |
Seaworthy, chaptered, quack: none. Total 4 of 84.

Contested criteria: (a) layered vs hexagonal/onion overlap (many authors call inward layering "layered", Cockburn says hexagonal exists to fix layering); I chose "yes to both" so a repo is not penalised for the stronger architecture. (b) repository for function-module stores (gateway vs repository). (c) modular-monolith: whether per-module data ownership is required; I did not require it for yes if import boundaries are enforced (knowhow's yes stands on barrel-only exports plus the docs rule).

## Wilson / Clopper-Pearson lower bounds (one-sided 95 percent, exact, computed)
| k/n | observed | Wilson | Clopper-Pearson |
|---|---|---|---|
| 8/8 | 1.00 | 0.747 | 0.688 |
| 7/8 | 0.875 | 0.589 | 0.529 |
| 9/10 | 0.90 | 0.652 | 0.606 |
| 10/10 | 1.00 | 0.787 | 0.741 |
| 27/30 | 0.90 | 0.774 | 0.761 |
| 29/30 | 0.967 | 0.864 | 0.851 |
| 30/30 | 1.00 | 0.917 | 0.905 |
| 38/40 | 0.95 | 0.860 | 0.851 |
| 57/60 | 0.95 | 0.881 | 0.876 |
Reading: n=8 cannot statistically show 90 percent even at 8/8 (lower bound about 69 percent). A rigorous 90 percent claim needs about 30 straight correct. The pass bar is therefore a screen on the observed rate, not proof; an entry that passes it with n<30 must not be described as "90 percent precise" or "verified".

## DECISIONS
1. Keep the per-entry bar: P >= 90 percent observed with at least 8 scored sentences. At n=8 or 9 it tolerates zero errors, which is the right strictness for a hidden-by-default profile; raising the minimum buys no real proof and only hides more entries.
2. Keep the per-repo floor of 80 percent and the 15-sentence minimum.
3. Keep patterns: faithfulness 100 percent, truth precision >= 90 percent, at least 8 published labels.
4. Add one reporting rule, replacing nothing: in "Pass criteria" item 1 and item 3, after "(numbers frozen before the run)" append: "Report the exact one-sided 95 percent Clopper-Pearson lower bound beside every P; an entry with fewer than 30 scored sentences is described as 'passed the screen', never as 'verified' or '90 percent precise'." This is the only change; it alters no pass/fail outcome.
5. Keep "Target >= 9 of 14 rules (rules 4, 9, 12 each covered)". It is ambitious but the rules 4/9/12 clause ties it to the profile's goal of surfacing things not visible from the file tree.
6. Keep "Target >= 15 on knowhow and >= 6 on each of seaworthy and chaptered". Treat them as reported value targets, not as a reason to lower the precision bar or lift per-module quotas; if the target is missed, the profile stays small, which is the better failure.
7. Do not add a profile-size gate now; keep "Cost" reported.
8. Ground truth for the six repos is frozen as the OWNER-REVIEWED tables in truth/; the freeze agent hashes them after this review.

## M3 protocol (decided; do not run now)
Basis: arXiv 2602.11988 (Gloaguen et al.; 138 issues, 12 repos) found LLM-generated context files lowered success slightly and raised cost over 20 percent, developer-written ones helped slightly, and files largely duplicate existing docs. So M3 must test the profile against a realistic baseline (repo docs and CLAUDE.md present in both arms) and count cost and success, not only corrections.
- Tasks: 10 on knowhow. Candidate pool = merged commits from the last 12 months with a code diff of at least 2 files in at least 1 package under packages/ or apps/, excluding docs-only, generated, dependency bumps, and anything the profile generator's own commits touched. Seeded random draw (seed recorded) of 10 from the pool, before generating the profile; the task prompt is the commit's issue/PR text rewritten once to a neutral imperative, fixed for both arms; repo checked out at the parent commit.
- Arms: A = repo as is; B = same plus the published profile injected through the context file path agents already read. Same model, agent harness, tool allowlist and turn budget. Three runs per task per arm (agent nondeterminism): 60 runs, arm order randomised, fresh worktree each.
- Blind: a separate reviewer agent sees only the final diff (profile references and arm markers stripped), the task text and the frozen rubric (the 14 architecture rules plus the profile's own correct sentences, listed neutrally, plus the repo's docs rules). It lists review corrections: a finding that a rubric rule is violated and would need changing before merge. A second reviewer re-scores a random 20 percent; report agreement (Cohen's kappa); kappa under 0.6 voids the run.
- Measures: primary = corrections per run, averaged over the 3 runs per task, then paired by task. Secondary = tests pass (repo test script), tokens, wall time. 
- Test: exact Wilcoxon signed-rank on the 10 paired per-task differences, one-sided, alpha 0.05, plus a paired bootstrap 95 percent CI of the mean reduction and a sign test as a robustness check. n=10 detects only large effects (about one correction per task); say so.
- Pre-registered success: mean corrections reduced by at least 30 percent AND p < 0.05 AND test-pass count in B at least A minus 1 AND token cost increase at most 20 percent. Anything else is reported as not shown; no re-draw of tasks after seeing data.
