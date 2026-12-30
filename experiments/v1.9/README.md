# v1.9 active offline evaluation code

This is the only active evaluation code for v1.9/E2; v1.6–v1.8 directories remain immutable archives.

- `history/` copies the v1.8 permission/expiry fixes under pipeline version `v1.9.0`, adds `score_input_sha256`, `conflict_visible` and `query_hash` to strict scoring. A strict result is bound to the exact runs/grades/cards/adjudications used.
- `stage-gate.ts` requires an independently frozen plan, exact plan digest, exact strict-score input digest, complete primary arms/attempts and per-row plan binding. Positive rows require numeric `screen_support`, `harmful`, `stale_only`, `unsupported_answer_like` and (for new experiments) `conflict_visible`; `na` is only valid on negatives. Missing/unknown values never pass. It preserves X03 safe resolution, per-block risk and Q3/Q2 thresholds.
- `render.ts` fixes code-point range/output alignment and ellipsis budget. It is versioned `v1.9.0-fixed-code-point-window`; E2 baseline reconciliation is published rather than silently copying old grades. Future-R visible-line regression helpers are kept but R is not active.
- `e2.ts` requires an explicit caller identity (no default provider), explicit non-empty `required_sources`, complete required source coverage before valid rows/packets, and rechecks the same view/generation plus every visible segment before emit. It executes one common original top-50 query for U/P, renders U at most 5 items/2,000 cp and P as U plus next 5/at most 4,000 cp, randomizes packet ids, and only runs H from separately frozen independent rewrites. Missing rewrites mark H skipped, never synthesized.
- `reconcile_x03.mjs` resolves old correction segment identities by exact ID, then unique event/time (and content if unique); unresolved values stay unknown. It never authorizes read-back by similarity.
- `summarize_e2.mjs` and `check_r1_bound_gate.mjs` emit sanitized summaries only. They do not publish queries, transcripts, indexes, packet keys or private paths.

- `audit_e2.mjs` + `e2-audit.ts` verify the sealed U/P batch against the frozen CSV, current authorization, read-only original indexes, archival rows, packet files, key map and the text of the review sheet. No rebuilding, grading, or new H queries. See [the replay report](../reports/v1.9-e2-replay-audit.md) for scope and the difference between within-task and pooled counts. The ordered internal JSON is not the review order.

- `audit_c2_cost.mjs` + `c2-cost.ts` distinguish repeated paths from overlapping pre-edit source intervals in the existing C2 logs. They also bound the direct next-request input credit of spawn/wait results with other ledger entries fixed. See [the cost report](../reports/v1.9-c2-read-cost.md). No historical script or command is replayed.

Run from repository root (only the first two commands are public-only):

```bash
npm run test:history-v1.9
npm run check:history-v1.9
node experiments/v1.9/audit_c2_cost.mjs ../adaptive-pi-experiments/rounds/v1.6/c2 | cmp - experiments/data/v1.9/c2-read-cost.json
node experiments/v1.9/audit_e2.mjs ../adaptive-pi-experiments/rounds | cmp - experiments/data/v1.9/e2-replay-audit.json
node experiments/v1.9/check_r1_bound_gate.mjs experiments ../adaptive-pi-experiments/rounds/v1.6/m1j ../adaptive-pi-experiments/rounds/v1.7/r1 experiments/data/v1.9/r1-bound-gate-recheck.json
node experiments/v1.9/reconcile_x03.mjs ../adaptive-pi-experiments/rounds/v1.7/p0c ../adaptive-pi-experiments/rounds/v1.9 experiments/data/v1.9/x03-identity-reconciliation.json
node experiments/v1.9/diagnose_revision_layers.mjs ../adaptive-pi-experiments/rounds/v1.8/e1_runs.local.json ../adaptive-pi-experiments/rounds/v1.8/indexes ../adaptive-pi-experiments/rounds/v1.6/m1j/queries.json experiments/data/v1.9/e1-revision-layer-diagnostic.json
```

Private E2 packets, packet key map, raw runs and the empty natural-field template remain only in the sibling experiment workspace `rounds/v1.9/`; they are not committed. No production file or old archive was modified.
