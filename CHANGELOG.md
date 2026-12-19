# Changelog

All notable changes to Adaptive Pi are documented here. The format is concise and
release-oriented; detailed experiment evidence lives under `experiments/`.

## [Unreleased] - v1.2 offline primitives (default-off)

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
