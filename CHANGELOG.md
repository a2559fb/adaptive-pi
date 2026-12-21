# Changelog

All notable changes to Adaptive Pi are documented here. The format is concise and
release-oriented; detailed experiment evidence lives under `experiments/`.

## [Unreleased]

### Added

- v1.5.1 review hotfix: enforce seal permission matrix across collector
  owner/generation, project/root scope and active/draining/stopped/expired/
  sealing/sealed states; require close receipt digest in v1.5.1 reconciliation
  (missing→partial, mismatch→quarantined, receipt missing→partial/missing);
  revalidate manifest before sealing and quarantine broken manifests instead
  of marking sealed; status exposes `report_ready`. Added regression tests
  and refreshed sealed admission evidence (Node 269, Python 80).
- v1.5.1 daily integration repair: independent SQLite field controller with
  preparing→active manifest publication, transactional 20-task intake,
  deadline/stop/resume/seal and snapshot export; real Pi host field gate and
  per-task sealed runs; `/feedback` re-evaluation/undo/episode semantics with
  local-switch/template guards and no model/memory injection; independent
  `tools/v151_cycle.py` reconciliation with formula enforcement, orphan
  blocking, snapshot/timezone validation and pure-Flash-safe reporting; unsafe
  daily path fallback with zero workspace writes and shared verification
  receipts. Added 24-case evidence, key 20=18+1+1 reconciliation, negative
  variants and sealed artifacts. Formal gate stays not_verified, field cycle
  not started, economic decision HOLD_DATA, zero online requests.
- v1.5 Phase A daily engineering: external XDG runtime paths with safe read-only
  legacy preflight and doctor/status/report/feedback commands; 4,096-event /
  8 MiB observer queue with scheduled serial flushing, idle-run classification
  and 10k-event zero-loss verification; SQLite 50ms busy timeout and bounded
  passive index queue with lock retries; structured command classifier with
  frozen declared checks; field template/cycle controller with 20-task/168h
  limits, layered summary and revoked-feedback view; pure evaluator with
  admission matrix and demonstrated negative variants. Added v1.5 checks
  34/34 and sealed artifacts; formal gate remains not_verified, field cycle
  not started, economic decision HOLD_DATA, zero online requests.
- v1.4.3.2 acceptance and sealing repair: new pure engineering evaluator and
  receipt-only collector (missing/contradictory evidence blocks or fails,
  missing baseline is `not_run`, version/digest binding, 11 demonstrated
  failure variants); immutable first-check snapshot with single matching
  boundary and tri-state CF/recoverability; per-run cycle directory with
  exclusive files, atomic close receipts, cross-process summary and unsafe
  path rejection; single host authorization check on every normal hook with
  project/root allowlisting, quarantine of scope changes, zero out-of-root
  reads and no `lastAssistant` mutation. Added 27/27 checks, admission matrix
  and sealed v1.4.3.2 artifacts. No online requests or production changes;
  economic decision remains `HOLD_DATA`, formal gate `not_verified`, field
  observation not started.
- v1.4.3.1 field-admission repair: formal decision now requires a verified
  frozen batch directory/independent registry (self-asserted coverage holds,
  incidents stop, test-only batches are labelled and rejected by production);
  reducer `v1431-reducer-1` recomputes current check green, locks first
  terminal/failure, handles effort deviations, sequence holes, batch-ambiguous
  boundaries and gaps; real Pi host separates independent tasks, binds tool
  actions to producing requests, adds project allowlisting, failure
  classification, privacy projection and atomic close receipts. Added 44/44
  repair checks, formal/evidence/timing/host artifacts and field-admission
  decision; no online requests, production default changes, or D2 release;
  economic decision stays `HOLD_DATA`.
- v1.4.3 host/observer integration: default-off `OpportunityHost` adapter on the
  real Pi extension with sanitized metadata-only events; reducer now buckets
  strong/Flash/other non-cached I+O, tracks primary queue/protocol deviations,
  validates FRONT/FINISH evidence and requires frozen registry/ledger coverage.
  Host tests prove switch-equivalence across F/A/M scenarios and 30 paired
  replays with zero outbound differences; 047-H adds finite R1-unique/replay
  correction (H1 14.55%, H2 13.11%, still below 15%). No online requests,
  production default changes, or D2 release; economic decision stays `HOLD_DATA`.
- v1.4.2 offline review: audit facts separate check execution/outcome,
  suite freshness, outbound feedback and isolated hidden results; public
  `re-audit` decomposes first-request delta 11,195 into input/output/cache
  and preserves old clock anomalies; passive reducer/observer buffer,
  research evidence adapter (10/10), and 047-H H0–H3 offline matrix.
- Added v1.4.2 plan/checks, sealed offline artifacts and report. No online
  requests or production default changes; economic decision stays `HOLD_DATA`.
- v1.4.1 decision-gate audit: archive scans can never promote to formal
  selection; formal profile coverage/hash/registry gates; exact threshold and
  project-interval handling; `v14_opportunity.py` and `audit_047d.py`.
- Added v1.4.1 plan/checks, sealed public audit artifacts and report. D0 remains
  `HOLD_DATA` pending a frozen prospective cohort; 047-D remains
  `HOLD_COVERAGE`; no online requests or production default changes.
- v1.4 offline profiling (`tools/v14_profile.py`, `tools/v14_collect.py`):
  historical 028/031/045-B2/B3 reconciliation, bounded opportunity metrics,
  stratification, leave-one-project-out stability, unique route selection and
  passive metadata-only session collection. Default tools/prompts unchanged.
- Added v1.4 plan/manifest and sealed D0/D1 diagnostic artifacts. The local
  natural sample contained zero pure-Astra-low primary tasks, so D0 returned
  `HOLD_DATA`; an explicitly authorized 047-D diagnostic (Astra prefix -> Astra
  restore vs forced Flash handoff) found 2 triggered pairs, no rescue/reverse
  harm, and returned `HOLD_COVERAGE` without changing production defaults.

## [1.3.0] - 2026-12-20

Includes the default-off v1.2 primitives (`041`/`042`/`043`) merged into this
release; no separate `v1.2.0` tag is issued.

### Added

- Read-only `auditMemoryObservation` for explicit append-arm studies. Compares
  receipt-backed candidates with actual Completions/Responses payloads, keeps
  revision hints, values and exact successful reads separate, and returns only
  diagnostics. The extension now imports its parser outside the study adapter.
- Host-only `assessEvidence` for authorized memory revisions and workspace
  checks. Shares revision resolution with `MemoryViews`, keeps ledger and
  SQLite authoritative, and does not register a new tool or change defaults.
  Compatibility baseline: `ce1d0a1`.
- [Research index](./docs/research-index.md) and `tools/audit_045b.py`:
  distinguish version hints from value-bearing updates and active reads,
  and reconcile B3 recovery costs without changing sealed B2 results.

- **v1.3 memory projection study adapter** (`044`): `projectMemoryPayload` /
  `memoryProjectionStudy` in `src/adapters/memory-study.ts` project M0–M4
  append/in-place outbound presentation copies with shared update JSON,
  authorization cleanup before treatment, logical-turn retry handling, compacted
  read non-recreation, and immutable session/DB history. Production defaults
  remain unchanged and all v1.2 switches remain off.
- `StudyMonotonicClock`, prefix digest and final-request verification helpers
  in `src/adapters/study-hooks.ts`; `tools/v13_study.py` offline manifest
  validation, exact 044 schedule/preview and archive reconciliation; v1.3 draft
  manifest switched to `openai-codex/gpt-6.3-astra@low` per maintainer instruction.
- Offline v1.3 archive errata/reconciliation (`032-W-pilot-02` 4-task/16-cell
  STOP index, `041` 21/17 projections, `042` unknown review usage, `043` F1
  per-row discrepancy) without modifying original archives.
- **v1.3 045 offline preparation**: added the 045 supplement manifest/plan
  cross-validation, exact 16-cell M0/M2 schedule preview with 480-request budget
  and pair-isolation checks, `StudyCausalWriteLinker` (request→tool→write-chain
  correlation with retry/ambiguity/polling handling), `semanticUpdateHash` /
  `frozenRevisionId` / `wireUpdateHash` and multi-lineage out-of-scope handling
  in `memory-study.ts`, and 044 derived errata (median two-middle averages,
  cache first/subsequent splits, update-hash caveats, polling-timestamp
  reclassification) without modifying the original 044 archive.
- **v1.3 045-B3 bounded recovery**: one arm-independent frozen-symptom
  120s/8-request episode per eligible B2 M0 failure (structured_2/long_1/long_2);
  all 3 recovered, 15 requests / 3,841 I+O / $0.07586; recovery-inclusive M0
  cost 7,899 > M2 6,437, B2 selection and 045 manual-M2 status unchanged.
- **v1.3 045-B2 five-arm factorial**: added M5–M7 (full/revision-only ×
  every-request/pause-on-current-body) with both-adapter loopback tests;
  40-cell frozen factorial over eight 045 mothers: M2/M5/M6/M7 all 8/8 vs
  M0 5/8, zero stable false projection; M5 saves 13.95% vs M2 but remains
  1.365x M0 (>1.20), M6/M7 ~2.05x; decision `RETAIN_MANUAL_M2_ONLY`, 172
  requests / 32,709 I+O / $0.73643 within 960 cap, B3 recovery pending.
- **v1.3 045-B1 reverse replication**: independently frozen 12-cell
  reverse-order run over six changed 045 mothers (no new prefixes):
  M2 6/6 vs M0 3/6, net +3, zero M0-only; all three original M2-only tasks
  repeated when M2 ran first; 48 requests / 12,854 non-cached I+O / $0.23936
  within 288 cap; `GO` scoped to `B2_review_only`, B2/M5–M7 not started.
- **v1.3 045-B B0/B1 preview**: added independent 045-B supplement/plan,
  `tools/v13_045b_study.py` with unified median aggregation, strict/normalized
  common-prefix metrics, read/output channel classification, 8-mother
  recoverability checks, B1 12-row reverse schedule/288-cap preview and B1 gate
  test vectors; original 045 archive preserved (derived errata only), no 045-B
  online execution yet.
- Online `045` real-session transfer (16 cells, 8 real Astra prefixes × M0/M2):
  M2 8/8 vs M0 5/8 (changed 6/6 vs 3/6, net +3, pass-to-fail 0; stable both
  2/2, zero false rewrite/projection, stable first-request histories equal);
  all 16 usage known, prefixes valid 8/8, physical 108 requests / 32,660
  non-cached I+O / $0.54598; quality passed but continuation I+O ratio
  `S_M2/S_M0 = 1.2738` (+27.38% > +20%) → `QUALITY_PASS_COST_FAIL`
  (`manual_experimental_only`), no cross-model replication proposal and no
  default change. Archived in `experiments/reports/045.md`.
- Online `044` diagnostic (20 cells, 4 tasks × M0–M4, GPT-6.3 Astra low):
  M0/M1 1/4, M2 4/4, M3 3/4, M4 4/4; M2 locked over M4 by lower paired strong
  non-cached I+O (2,824 vs 8,663); GO only to research-review preparation for
  `045` (not started). One aborted attempt cell preserved and counted in physical
  cost. Results archived in `experiments/reports/044.md`.

### Changed

- Record host-only `action` receipts for tool execution across files, memory,
  agents, control transfer and shell commands. Reconfirm the active controller
  before every tool, and reject a handoff that shares its assistant batch with
  another tool call. Trace keeps bounded references and gaps only; model-visible
  tool output is unchanged.
- Read the final shell exit status from the last status marker and report no
  numeric exit code when a command times out or is killed.
- Isolate 032 request audits, fixed-team setup and one-shot upgrade checks in
  `src/adapters/study-profile.ts`. Ordinary startup installs none of these
  handlers. Legacy manifests, live authorization checks and tool schemas remain
  unchanged.

### Fixed

- Publish study snapshots outside model switch transactions. A failed snapshot
  write can no longer roll back runtime control after Pi has switched models.
  The extension no longer imports the runner's causal analysis and clock helpers;
  `src/adapters/study-hooks.ts` remains compatible with existing runners.
- Enforce task and per-resource limits before Pi retries a failed root turn.
  Eligible `on_failure` returns resume once; explicit returns stay manual. Root
  dispatches now retain their controller generation and settle missing receipts
  as unknown. Control transfers and request audits no longer inflate invocation
  counts or resource latency samples.
- Separate child startup, speculative holds and dispatched turns. A one-request
  child now fits a one-request, one-concurrency task. Runtime and task budgets
  settle each turn once, retain known usage on cancellation and release unused
  holds on exit or handoff. Ordinary Pi children also validate terminal stream
  receipts instead of treating missing usage as zero.
- Reconcile Consult, Frame and Review by executor dispatch ID. Trace and SQLite
  summaries no longer bill the tagged parent a second time. A dispatched failure
  counts once, a preflight rejection counts zero, and late metering cannot turn
  cancellation into success. Runtime hard limits now treat unmetered failures
  conservatively, matching the shared task envelope. No new model tools or defaults.

## [v1.2] - offline primitives (default-off; merged into 1.3.0, no independent tag)

### Added

- **Direction A (`041`)**: `MemoryViews.computeInplaceSupersessions` /
  `computeInplaceSupersessionForRead` plus opt-in outbound projection rewrite
  for stale `memory_read` results (`ADAPTIVE_PI_MEMORY_INPLACE_SUPERSESSION=1`).
  Rewrites only model-bound projection; SQLite history, journal, and trace
  source remain immutable; hard-deleted records remove stale tool outputs.
- **Direction B (`042`)**: `ReviewGate` / `review_diff` read-only pre-delivery
  adversarial review (`ADAPTIVE_PI_PREDELIVERY_REVIEW=off|tool_only|gate`) with
  strict hidden-path/symlink isolation, TypeBox structured findings, shared
  `TaskEnvelope` deduction, 35s timeout cap, <60s skip, and per-digest at-most-once
  trigger recorded by `VerificationLedger`.
- **Direction C (`043`)**: `InferenceFrameRunner` and `run_frame` bounded local
  file-slice inference frames (`ADAPTIVE_PI_INFERENCE_FRAMES=1`), TypeBox
  contract validation, `ContextPack` output, up to 4 concurrent ordered frames,
  workspace/symlink boundary guards, and explicit unknown-usage metering on
  cancellation.
- Offline tests for all three directions and a draft `execute: false` v1.2
  experimental manifest. Online `041` diagnostic (28 cells) passed on Kimi and
  Flash; online `042` (18 cells + 2 transient retries) hit STOP gate and froze
  the pre-delivery gate; online `043` (12 cells, 2 l4 cells hit provider 429)
  hit STOP gate and froze the inference-frame economy line.

### Changed

- Failed/cancelled `ComputeRuntime.consult` reservations now settle as explicit
  unknown usage events on the shared `TaskEnvelope` rather than silently
  recording no usage.

## [1.1.0] - 2026-12-19

### Added

- **v1.1 Hydra runtime primitives (all default-off)**: bounded peer mailbox with
  topology ACLs and replay, controlled fixed-team sub-sessions, immutable public
  peer snapshots, handoff child sealing, post-upgrade locking, and study
  snapshot/restore hooks.
- **Verification & effort telemetry**: worktree/checker digest verification
  ledger with optional K2 factual evidence, provider payload effort resolution
  audit, unknown-usage classification, and controlled `retry_01` support.
- **MemoryViews observer layer**: receipt-gated presentation snapshots, delta
  preparation, authorization/epoch checks, and deletion propagation for study
  use. Passive delta push was frozen after `037`/`037-K`; `MemoryViews` remains
  a read-only context-presentation audit facility.
- **Study tooling**: sanitized experiment archive and SHA-256 manifest, offline
  audits for `036`/`032-A`, delayed unknown-usage gates, and public
  experimental manifests with `execute: false`.

### Changed

- `TaskEnvelope` snapshot restore preserves elapsed time and spent budget across
  branch starts without resetting deadlines; cancelled peer dispatches are
  explicitly metered or marked unknown rather than imputed as zero.
- **Study runner hooks extracted** into `src/adapters/study-hooks.ts`:
  `ADAPTIVE_PI_STUDY_STATE_FILE`, `ADAPTIVE_PI_RESTORE_STATE_FILE`, and
  `ADAPTIVE_PI_STUDY_FORCE_HANDOFF` no longer live in the production entrypoint.
- Single-model production defaults are unchanged for all existing feature
  flags, prompts, tool schemas, and billing paths.

### Empirical outcomes archived

- **`032-B0`**: Kimi baseline failed hidden boundary check on `u03`; gate STOP,
  `032-B` not run.
- **`037-K`**: even a strong model retained old conventions on all 12 changed
  cells despite confirmed passive deltas; passive delta line frozen
  (`038`–`040` not started).
- **`032-W-pilot-02`**: 16-cell paired medium task matrix showed no on-time
  accuracy gain and heavier I+O for team arms; team line frozen (`033`–`035`).

### Fixed

- Meter cancelled peer requests explicitly; recognize restricted public CI;
  restore early snapshots and attribute `037` memory failures; stop `032-B0`
  and freeze passive deltas on incomplete usage.

## [1.0.0] - 2026-12-17

- First stable single-model runtime: `ComputeRuntime`, non-resettable
  `TaskEnvelope`, transactional handoff with automatic return contracts,
  `VerificationLedger` (K0/K1/K2), unified SQLite/FTS5 memory system,
  deterministic aggregation, and provider-payload effort auditing.
- v1.0 pilot rounds (`022`–`028`) and independent review archived. Default
  behavior remains single-model with opt-in extensions.
