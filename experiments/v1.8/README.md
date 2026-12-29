# v1.8 offline evaluation and E1 comparator

- `history/` is an isolated copy of the v1.7 pipeline with H34–H37 fixes: incomplete conjunction evidence rules fail closed, expiry deadlines are stored in index metadata and mark stale IDF, stale-IDF search/emit returns unavailable, timing phases are additive, and derived `first_gap` cannot contradict verified support.
- `stage-gate.ts` is the fail-closed promotion gate used for stop/local-review decisions. It checks complete primary blocks, strict-scorer promotion blockers, per-block new harmful/negative risk, X03 safe resolution (or an explicit single-reviewer safe-handling record), Q3 non-regression/gain and Q2 loss limit. `experiments/v1.8/check_v17_gate.mjs` applies it to the unchanged archived R1 table.
- `e1.ts` performs one common authorized top-50 retrieval per block and derives U/T/R views from the same pool. T is a time-only negative control; R only swaps an old visible Git hunk line when a unique strictly newer descendant commit removes it and adds a different replacement. R never uses fact IDs, query keywords or project names. Any new screen without an exact archived match stays `unknown`.
- `audit_r1.mjs`, `audit_m1.mjs`, `check_v17_gate.mjs`, `summarize_e1.mjs` regenerate the sanitized v1.8 data from local private inputs. Private inputs and raw E1 output stay in the sibling experiment workspace, never in this archive.

Run from repository root:

```bash
node --test experiments/v1.8/*.test.ts experiments/v1.8/history/acceptance.test.ts
./node_modules/.bin/tsc --ignoreConfig --noEmit --allowImportingTsExtensions --module nodenext --target es2023 --strict --types node experiments/v1.8/*.ts experiments/v1.8/history/*.ts
node experiments/v1.8/check_v17_gate.mjs experiments experiments/data/v1.8/r1-gate-recheck.json
```

The predeclared E1 plan is `../docs/v1.8-plan.md`; the archived decision is `../data/v1.8/decision.json`. No model request, production default or old archive file was changed.
