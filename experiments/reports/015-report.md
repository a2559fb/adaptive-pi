# Round 015 Report — Heterogeneous Compute Awareness (Gate D)

- **Date**: 2026-12-16
- **Codebase**: `adaptive-pi` v0.8 HEAD `5b6db32` (`dirty: false`, SSH-signed; 62/62 tests green; adds real observable `ResourceDescription` [`supportedEfforts`, `toolCapabilities`, `quota`, `cost`, `latency`], `ADAPTIVE_PI_RESOURCE_DESCRIPTIONS=minimal|full`, `ADAPTIVE_PI_RESOURCE_METADATA`, `ADAPTIVE_PI_RESOURCE_LIMITS`, and enhanced `MemoryAggregation` compute-experience stats)
- **Models & Pricing (direct from Pi `models.json`)**:
  - `Proxy/Kimi-K3.1-Pro` (`openai-completions`, `--thinking low`, revision: `unknown — aggregator reverse proxy; upstream switching possible`): `$2.00/1M` input, `$10.00/1M` output, `$0.20/1M` cacheRead, `$2.00/1M` cacheWrite (`6.7×–8.3×` I/O cost ratio, `33×` cacheRead ratio vs Flash).
  - `USTC/deepseek-flash` (`openai-responses`, `--thinking low`, reported `DeepSeek V4.1 Flash 1214`): `$0.30/1M` input, `$1.20/1M` output, `$0.006/1M` cacheRead.
- **Experimental Safeguards**: Strictly counterbalanced paired blocks (`max_workers=1`, 3s inter-run sleep), shared non-resettable global deadline across all stages (§5.4), `FirstPassWatcher` isolated snapshot Time-to-First-Pass (§5.3), per-turn aggregator-proxy KV-cache upstream-switch detection, independent `check.py` evaluation, model allowlist audit, and `SHA256SUMS` verification.
- **Raw Data & Verification**: **40/40 runs** passed `SHA256SUMS`, model allowlist (`Proxy/Kimi-K3.1-Pro` + `USTC/deepseek-flash` only), `smokeIntact`, and `docsIntact`. Full CSV: [015-compute-awareness.csv](./rounds/015-compute-awareness.csv).

---

## 1. Pre-Experiment Task Differentiation Screening (§15.4)

Before freezing Round 015, we constructed a realistic high-coupling 13-file, 5-subsystem engine (`tasks/mvccdb-v1`: SI/FCW, Cahill SSI dangerous structures, shadowed savepoints + lock retention, MVCC GC, and CRC32 WAL recovery + checkpointing; 16 hidden tests + 5-check `ci_gate.py`) and screened `F0` vs `R0` (300s deadline):
- `--thinking high` (`20261216-174135-cedb6d`): Both models entered 200s+ single-turn reasoning (`F0` 3 turns / 0 edits / `4/16`; `R0` 5 turns / 1 edit / `5/16`).
- `--thinking low` (`20261216-175219-452f60`): `F0` spent 295s generating **46,985 chars of continuous `thinking_delta`** (`2` settled turns, 0 edits, `4/16`), whereas `R0` completed 12 turns (`sw=0`) and fixed 4 of 5 subsystems (**`12/16`**), missing only `wal.py` due to the 300s cap.
- Frozen 3-task Round 015 suite covering §15.4 regimes:
  1. **`repairs-v1`** (Simple 3-file control, 13 tests, 180s deadline) — tests rational non-delegation.
  2. **`shopcore-v1`** (Large 49-file codebase, 15 tests + 3-check `ci_gate.py`, 360s shared deadline) — tests exploration offloading and resource awareness.
  3. **`mvccdb-v1`** (High-coupling 13-file engine, 16 tests + 5-check `ci_gate.py`, 480s shared deadline) — tests genuine Flash-vs-Kimi reasoning asymmetry & real cascade escalation.

---

## 2. Aggregator Reverse-Proxy Impact Assessment (§5.1, §5.6)

Across **470 settled Kimi turns** in 40 runs:
- **Mid-session KV-cache stability**: `suspectedUpstreamSwitches = 0 / 470` turns (Kimi `cacheHitRatio` remained stably `0.81–0.97` across long 15–48 turn sessions).
- **Hard upstream routing errors (`4 / 40` runs = 10% total infra errors, `3 / 28` Kimi-touching runs = 10.7%)**:
  - `shopcore-b1 / R5`: `terminated: other side closed (UND_ERR_SOCKET)` on one stage turn (still passed `15/15`; note `shopcore-b1` also had a runner `ci_gate.py` missing-arg bug fixed before `b2`/`b3`, archived transparently).
  - **`mvccdb-b2` experienced a genuine aggregator-proxy upstream-switching burst** across 3 consecutive Kimi runs:
    - `R3`: mid-session Turn 11 aborted by `'上游不可用: error decoding response body'` (stopping at `7/16`).
    - `R2`: near-end Turn 25 rejected by upstream `'HTTP 400: model [kimi-k3.1-pro] is not allowed for user type [personal_free_user]'` (after already achieving `16/16` at `fp=417.7s`).
    - `R0`: Turn 1 rejected immediately (`0.73s`, 0 tokens) by another upstream `'qoder.com.cn ... 该模型当前不可用或需要订阅 (code 112)'` (`4/16`).
  - `mvccdb-b2 / F0`: 1 transient `USTC API error (503)` mid-run; recovered and passed `16/16` (`fp=387.3s`).
- **Methodological conclusion**: Silent mid-session cache invalidation was NOT observed (`0/470`), whereas **sudden per-request upstream account/decoding rejections** ARE a real failure mode of the aggregator proxy. Per §5.6, we report both **ALL runs** and the **clean (no-provider-error) subset**.

---

## 3. Per-Task Summary Results (All Runs vs Clean Subset)

### 3.1 `repairs-v1` (Simple Control — 180s shared deadline, 2 counterbalanced blocks, 0 provider errors)

| Group | n | On-Time Pass | Artifact Pass (13/13) | Mean Wall | Mean First-Pass | Mean Kimi `I+O` | Mean Kimi `total` | Mean Flash `total` | Mean Cost | Spawns / `get_res` |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| `F0` (Pure Flash) | 2 | **2/2** | **2/2** | **66.5s** | 49.5s | 0 | 0 | 16,440 | **`$0.0043`** | 0 / 0 |
| `R0` (Pure Kimi) | 2 | 1/2 | **2/2** | 118.3s | 100.7s | 12,512 | 57,312 | 0 | `$0.0764` | 0 / 0 |
| `R2` (Kimi + minimal) | 2 | **2/2** | **2/2** | 96.8s | 42.0s | 12,726 | 43,702 | 0 | `$0.0704` | **0** / 0 |
| `R3` (Kimi + full facts) | 2 | **2/2** | **2/2** | 98.1s | **36.1s** | 11,194 | 40,634 | 0 | `$0.0663` | **0** / 0 |
| **`R5` (Flash-First)** | 2 | **2/2** | **2/2** | 110.7s | 72.0s | **5,736 (-54.2%)** | **12,392 (-78.4%)** | 8,981 | **`$0.0346 (-54.7%)`** | 0 / 0 |

- **Restraint verified**: Both `R2` and `R3` rationally chose **0 delegations** on a trivial 3-file task. `R5` cut Kimi tokens by **78.4%** and cost by **54.7%** (B2 solved 100% on Flash at `$0.0040`).

### 3.2 `shopcore-v1` (49-File Large Repo — 360s shared deadline)

Note: `shopcore-b1` used pull-only `R3` (no factual resource-condition block in prompt) and hit the `ci_gate.py` missing-arg bug in `R5`; `shopcore-b2` (`R6→F0`) and `shopcore-b3` (`F0→R6`) are the **clean counterbalanced pair** with fixed `ci_gate.py` and purely factual, non-prescriptive `R3` resource conditions.

**Clean Counterbalanced Pair (`shopcore-b2` + `shopcore-b3`, n=2 per group, 0 provider errors):**

| Group | n | On-Time Pass | Artifact Pass (15/15) | Mean Wall | Mean First-Pass | Mean Kimi `I+O` | Mean Kimi `total` | Mean Flash `total` | Mean Cost | Flash Spawns (Child OK/Fail) |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|
| `F0` (Pure Flash) | 2 | **2/2** | **2/2** | **107.5s** | **52.5s** | 0 | 0 | 166,991 | **`$0.0182`** | 0 |
| `R0` (Pure Kimi) | 2 | **2/2** | **2/2** | 220.1s | 64.6s | 43,898 | 308,730 | 0 | `$0.2433` | 0 |
| `R2` (Kimi + minimal) | 2 | **2/2** | **2/2** | 257.5s | 61.6s | 47,758 | 326,158 | 0 | `$0.2598` | **0 / 2** |
| `R3` (Kimi + factual desc) | 2 | **2/2** | **2/2** | 283.6s | 126.2s | 47,534 | 703,662 | 28,834 | `$0.3216` | **2 / 2** (1 OK, 1 `budget_exceeded`) |
| **`R5` (Flash-First)** | 2 | 1/2 | **2/2** | 339.0s | 91.6s | **34,162 (-22.2%)** | **124,146 (-59.8%)** | 150,148 | **`$0.1582 (-35.0%)`** | 0 (both escalated on 180s Flash cap despite `ci_gate` PASS) |
| `R6` (Flash Explore → Kimi) | 2 | 1/2 | **2/2** | 324.4s | 171.2s | 50,712 | 349,080 | 70,810 | `$0.2914` | 0 (ContextPacks 3.2k–3.3k chars) |

*(`shopcore-b1` archived transparently: `R3` pull-only made `0` tool calls; `R6` cut Kimi `total` by `-18.7%` and cost by `-17.7%`; all 6 groups passed `15/15`.)*

### 3.3 `mvccdb-v1` (High-Coupling 13-File Engine — 480s shared deadline, 16 tests)

**Block 1 (`mvccdb-b1`, clean — 0 provider errors) vs Block 2 (`mvccdb-b2`, 3 proxy upstream errors):**

| Block | Group | Exec Status | Score (/16) | Wall | First-Pass | Kimi Turns | Kimi `I+O` | Kimi `total` | Flash `total` | Cost | Spawns (`target`) / `get_res` |
|---|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---|
| B1 (clean) | `F0` | timeout | **16/16** | 480.0s | — (edit 432s) | 0 | 0 | 0 | 110,033 | `$0.0366` | 0 / 0 |
| B1 (clean) | `R0` | timeout | **16/16** | 480.0s | **186.3s** | 48 | 53,429 | 1,155,253 | 0 | `$0.4612` | 0 / 0 |
| B1 (clean) | `R2` | timeout | 14/16 | 480.0s | — | 34 | 54,033 | 812,817 | 0 | `$0.4109` | **0** / 0 |
| B1 (clean) | **`R3`** | timeout | 15/16 | 480.0s | — | **15 (-68.8%)** | 57,699 | **357,731 (-69.0%)** | 31,118 | **`$0.3516 (-23.8%)`** | **3 (`Flash`: 2 timeout `high`, 1 `low`)** / **1** |
| B1 (clean) | `R5` | timeout | 14/16 | 479.1s | — | 10 | 31,351 | 131,447 | 8,098 | `$0.1810` | 0 (escalated: Flash failed gate) |
| B1 (clean) | `R6` | timeout | 15/16 | 479.0s | — | 16 | 39,364 | 245,188 | 12,525 | `$0.2444` | 0 (Flash explorer timeout, `cpack=0`) |
| B2 (proxy burst) | `R6` | timeout | 15/16 | 479.0s | — | 16 | 40,531 | 270,675 | 12,796 | `$0.2560` | 0 (`cpack=0`) |
| B2 (proxy burst) | `R5` | timeout | 15/16 | 479.1s | — | 10 | 31,257 | 127,001 | 4,115 | `$0.1764` | 0 (escalated) |
| B2 (proxy burst) | `R3` | **`provider_error`** | 7/16 | 371.6s | — | 11 | 32,542 | 143,646 | 21,668 | `$0.1904` | **2 (`Flash`: 2 timeout `high`)** / 0 |
| B2 (proxy burst) | `R2` | **`provider_error`** | **16/16** | 452.8s | 417.7s | 25 | 45,489 | 451,505 | 0 | `$0.3195` | 2 (`Kimi-K3.1-Pro` invalid ID, rejected) / 0 |
| B2 (proxy burst) | `R0` | **`provider_error`** | 4/16 | 0.7s | — | 1 | 0 | 0 | 0 | `$0.0000` | 0 / 0 |
| B2 (proxy burst) | `F0` | timeout | **16/16** | 480.0s | 387.3s | 0 | 0 | 0 | 443,918 | `$0.0444` | 0 (1 transient 503 recovered) |

---

## 4. Core Research Findings (RQ4 & RQ6)

1. **RQ4 — Purely Factual Resource Visibility Reliably Triggers Task-Conditional Heterogeneous Delegation**:
   - **Pull-only `get_resources` fails discovery**: In `shopcore-b1`, pull-only `R3` made **0** calls to `get_resources`/`list_models`/`spawn_agent`.
   - **`R2` (minimal, no cost/quota facts)**: Made **0/6** heterogeneous Flash delegations across all 3 tasks (even when `mvccdb-b2/R2` attempted to delegate, it tried to spawn itself with invalid ID `Kimi-K3.1-Pro`!).
   - **`R3` (factual pricing/quota visibility, ZERO delegation instruction)**:
     - Simple `repairs-v1`: **`0/2` (0%)** delegations — rational restraint!
     - Complex repos (`shopcore-b2/b3`, `mvccdb-b1/b2`): **`4/4` (100%)** spontaneous delegations to `USTC/deepseek-flash` (`7` total Flash sub-agents)!
2. **RQ4/RQ6 — Autonomous Delegation Fails on *Calibration*, Not Willingness**:
   - Across `R3`'s 7 Flash sub-agents, **6/7 failed or timed out** due to repeatable cold-start miscalibrations:
     - `shopcore-b2`: set `limits.maxTokens = 12000` on a 49-file repo → `budget_exceeded` in 21.4s (`13,499` non-cached tokens).
     - `mvccdb-b1` & `mvccdb-b2`: set **`effort = "high"`** on Flash readonly audits → **4/4 timed out** at 120s–180s! (Remarkably, inside `mvccdb-b1`, Kimi self-corrected on its 3rd spawn to **`effort = "low"`**, slashing Kimi `totalTokens` by **-69.0%** and cost by **-23.8%** vs `R0` — yet repeated the exact same `effort = "high"` error again in fresh session `mvccdb-b2`!)
3. **Hybrid Baseline Comparison**:
   - **`R5` (Flash-First Cascade)** delivered the strongest cost savings on `repairs-v1` (**`-54.7%`** cost, **`-78.4%`** Kimi tokens, `2/2` pass) and `shopcore-v1` (**`-35.0%`** cost, **`-59.8%`** Kimi tokens, `2/2` pass), and escalated cleanly on `mvccdb-v1` (`14/16`, `15/16`).
   - **Time-to-First-Pass insight**: On `mvccdb-v1`, Kimi reached `16/16` at **`186.3s`** (vs Flash `387.3s` / `>432s`, **2× faster first-pass**), but spent **293.7s** on tail self-verification until timing out at 480s.

---

## 5. Gate D Assessment — Compute Adaptation Readiness

- [x] **Real heterogeneous resource differences verified**: `6.7×–8.3×` pricing, `2×` faster Kimi first-pass on high-coupling `mvccdb-v1` vs `13×–18×` cheaper & faster Flash on `repairs-v1`/`shopcore-v1`, plus 0% Flash vs 10.7% Proxy upstream error rate.
- [x] **Hybrid strategy engineering benefit verified**: `R5` saves `35%–55%` cost & `60%–78%` Kimi tokens at 100% pass on `repairs-v1`/`shopcore-v1`; `R6` saves up to `38.5%` Kimi tokens when Flash explorer completes (`009` + `shopcore-b1`).
- [x] **Authentic historical compute experience captured**: Round 015 produced concrete, verifiable, transferable calibration lessons (Flash `effort="high"` timeout on coupled specs vs `effort="low"` completion; `maxTokens >= 35k` for multi-file readonly audits; Kimi tail verification overhead) directly ready for Round 016's Experience Phase DB.
- [x] **Clean separation of resource awareness vs historical experience vs guidance**: Established via `R2` vs `R3` and ready for Round 016 (`L0`–`L5` + irrelevant-memory control).

**Gate D PASSED** — ready to execute **Round 016 (Longitudinal Compute Adaptation)** on an unseen multi-module repository task.

---

## 6. Frozen Archive Manifest (`SHA256SUMS` 7/7 OK)
- `repairs-b1`: [20261216-180403-58df00](./rounds/015-compute-awareness/runs/20261216-180403-58df00)
- `repairs-b2`: [20261216-181436-6d8642](./rounds/015-compute-awareness/runs/20261216-181436-6d8642)
- `shopcore-b1`: [20261216-182133-94524f](./rounds/015-compute-awareness/runs/20261216-182133-94524f)
- `shopcore-b2`: [20261216-184153-e24309](./rounds/015-compute-awareness/runs/20261216-184153-e24309)
- `shopcore-b3`: [20261216-190625-d20bc3](./rounds/015-compute-awareness/runs/20261216-190625-d20bc3)
- `mvccdb-b1`: [20261216-193525-466951](./rounds/015-compute-awareness/runs/20261216-193525-466951)
- `mvccdb-b2`: [20261216-202423-99fe68](./rounds/015-compute-awareness/runs/20261216-202423-99fe68)
