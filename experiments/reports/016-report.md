# Round 016 Report — Longitudinal Compute Adaptation (RQ5, Roadmap §16)

- **Date**: 2026-12-17
- **Codebase**: `adaptive-pi` v0.8 HEAD `5b6db32` (`dirty: false`, SSH-signed; 62/62 unit tests passing)
- **Models**: `Proxy/Kimi-K3.1-Pro` (`openai-completions`, `--thinking low`, revision: `unknown — aggregator reverse proxy`) + `USTC/deepseek-flash` (`openai-responses`, `--thinking low`)
- **Experience Phase vs Evaluation Phase Separation (§16.2)**:
  - **Frozen Experience DBs** ([seed-manifest.json](./rounds/016-compute-adaptation/seeds/seed-manifest.json), built by [build_seeds.mjs](./rounds/016-compute-adaptation/build_seeds.mjs)): Harvested strictly from Round 015 archived telemetry (**295 runtime spans, 40 independent evaluations, 40 task episodes** across `repairs-v1`, `shopcore-v1`, `mvccdb-v1`). Verified `recallContainsShopcoreV2Leak = false` on every seed.
  - **Unseen Evaluation Task**: `tasks/shopcore-v2` (51 files, 22 independent tests, introducing brand-new `settlement_waterfall.py` multi-seller ledger/chargeback/UTC-rollover subsystem absent from Round 015), `420s` shared deadline, `max_workers=1`, two counterbalanced paired blocks (`r16-b1`: `L0→L5`, `r16-b2`: `L5→L0`).
- **Integrity**: **12/12 runs** passed `SHA256SUMS` (`sha_fail=0`), model allowlist (`model_fail=0`), `smoke_ok`, and `docs_ok`. Full CSV: [016-compute-adaptation.csv](./rounds/016-compute-adaptation.csv).

---

## 1. Per-Run Raw Results (All 12 Runs, Unseen `shopcore-v2`)

| Block | Group | Exec | Score (/22) | Wall | First-Pass | Kimi Turns | Kimi `I+O` | Kimi `Output` | Kimi `total` | `sw` (Cache Reset) | Total Cost | Recall Chars / Mem Calls | Child Calibration (`effort`, `maxTok`, `maxReq`, `ws`) → Outcome |
|---|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|---|
| B1 | `L0` | completed | **22/22** | 404.7s | 123.4s | 20 | 71,433 | 22,357 | 639,753 | 0 | `$0.4408` | 0 / 0 | `high`, `18000`, `—`, `ro` → `timeout` |
| B1 | `L1` | timeout | **22/22** | 420.0s | **120.3s** | 12 | 59,364 | 18,795 | 330,212 | 0 | `$0.3332` | 0 / 0 | `high×2`, `—`, `—`, `ro` → `timeout×2` |
| B1 | `L3` | timeout | **22/22** | 420.0s | 165.7s | 24 | 63,546 | 19,812 | 664,890 | 0 | `$0.4166` | 0 / 0 | `high`, `18000`, `—`, `ro` → `failed:budget_exceeded` |
| B1 | `L4_IRREL` | timeout | **22/22** | 420.0s | 177.4s | 16 | 50,885 | 15,733 | 414,917 | 0 | `$0.3020` | 0† / 0 (`get_res=1`) | `high`, `—`, `—`, `ro` → `timeout` |
| B1 | **`L4`** | timeout | **22/22** | 420.0s | 174.8s | 20 | 81,101\* | **13,556** | 570,573 | **1** (T8: 23k→512) | `$0.3758`\* | **1,139** / 0 | `high`, **`35000`**, **`8`**, `ro` → `timeout` |
| B1 | `L5` | completed | **22/22** | 364.3s | 205.1s | 37 | 63,283 | 17,052 | 1,167,923 | 0 | `$0.4936` | **1,139** / `2` (`search+agg`) | `high`, **`180000`**, **`8`**, `shared` → `timeout` |
| B2 | `L5` | timeout | **22/22** | 420.0s | 138.5s | 19 | 57,671 | 18,454 | 512,839 | 0 | `$0.3616` | **1,139** / `1` (`agg`) | `high`, **`60000`**, **`12`**, `ro` → `timeout` |
| B2 | **`L4`** | **completed** | **22/22** | **352.5s** | **123.7s** | 33 | 87,808\* | **15,662** | 1,002,240 | **1** (T10: 23k→0) | `$0.5009`\* | **1,139** / 0 | **`low`**, **`40000`**, **`8`**, `ro` → **`completed:ok`** |
| B2 | `L4_IRREL` | timeout | **22/22** | 420.0s | 129.7s | 15 | 60,340 | 19,296 | 456,372 | 0 | `$0.3636` | 0† / 0 | `high`, `30000`, `—`, `ro` → `timeout` |
| B2 | `L3` | completed | **22/22** | 398.5s | 151.0s | 15 | 62,589 | 17,024 | 457,341 | 0 | `$0.3403` | 0 / 0 | *(no spawn)* |
| B2 | `L1` | `provider_error` | 11/22 | 69.0s | — | 8 | 26,922 | 3,405 | 101,162 | 0 | `$0.0959` | 0 / 0 | *(aborted by HTTP 400 `personal_free_user`)* |
| B2 | `L0` | `provider_error` | 2/22 | 1.2s | — | 1 | 0 | 0 | 0 | 0 | `$0.0000` | 0 / 0 | *(rejected by HTTP 400 `qoder.com.cn code 112`)* |

- `\*` Both `L4` runs absorbed the **only two mid-session aggregator-proxy KV-cache resets** observed across all 220 Round 016 turns (`r16-b1/L4` Turn 8: `cacheRead 23,296 → 512`; `r16-b2/L4` Turn 10: `cacheRead 22,528 → 0`), adding ~`+23,000` uncached input tokens (`~$0.046`/run) to `L4`'s cache-sensitive `I+O` and USD cost.
- `†` Methodological note on `L4_IRREL`: Although our standalone probe recalled 3 items on a short test prompt, the longer full `R3_FACTUAL_RESOURCE_BLOCK + task.txt` prompt caused `L4_IRREL`'s BM25 query tokenization to return `0` items in live sessions (recorded transparently; `L4_IRREL` therefore functioned as an additional zero-recall control alongside `L0`).

---

## 2. Clean-Subset Group Summary (Excluding 2 Proxy `provider_error` Runs: B2 `L1`/`L0`)

| Group | Clean n | On-Time Pass | Artifact Pass (22/22) | Mean First-Pass | Mean Kimi `Output` *(cache-invariant)* | Mean Kimi `I+O` *(cache-sensitive)* | Mean Kimi `total` | Mean Total Cost | Spawns (`OK / Total`) | Budget Exceeded | Adopted `maxReq=8..12` & `maxTok>=35k` |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| `L0` (no mem) | 1 | 1/1 | 1/1 | 123.4s | 22,357 | 71,433 | 639,753 | `$0.4408` | 0 / 1 | 0/1 | 0/1 |
| `L1` (raw obs) | 1 | 0/1 | 1/1 | 120.3s | 18,795 | 59,364 | 330,212 | `$0.3332` | 0 / 2 | 0/2 | 0/2 |
| `L3` (active exp) | 2 | 1/2 | 2/2 | 158.3s | 18,418 | 63,068 | 561,116 | `$0.3785` | 0 / 1 | **1/1** | 0/1 |
| `L4_IRREL` (ctrl) | 2 | 0/2 | 2/2 | 153.6s | 17,515 | **55,612** | **435,644** | **`$0.3328`** | 0 / 2 | 0/2 | 0/2 |
| **`L4` (msg recall)** | 2 | 1/2 | **2/2** | 149.2s | **14,609 (-34.7% vs L0)** | 84,454\* | 786,406 | `$0.4384`\* | **1 / 2 (50%)** | **0/2** | **2/2 (100%)** |
| `L5` (recall+guide) | 2 | 1/2 | **2/2** | 171.8s | 17,753 | 60,477 | 840,381 | `$0.4276` | 0 / 2 | **0/2** | **2/2 (100%)** |

---

## 3. Core Findings (RQ5 & RQ6 — Honest Assessment per Roadmap §16.6 & §22)

1. **Verified Experience-Driven Parameter Calibration Transfer (`L4` & `L5` vs `L0/L1/L3/L4_IRREL`)**:
   - Without any behavioral instruction (`mem=0`, `get_resources=0`), **`L4`** read the isolated `CustomMessage` historical memory from Round 015 and immediately changed its `spawn_agent` calibration on unseen `shopcore-v2` from the cold-start `18000` token cap (`L0`, `L3`, which triggered `budget_exceeded` in `L3`) to **`maxRequests=8, maxTokens=35000/40000, timeoutMs=120000`** (`2/2` runs = 100%, matching the exact recalled numbers).
   - In **`r16-b2 / L4`**, Kimi additionally adopted **`effort="low"`** — yielding the **ONLY completed Flash sub-agent out of all 10 spawns in Round 016 (`1/2` in `L4` vs `0/8` across `L0/L1/L3/L4_IRREL/L5`)**, finishing on time (`352.5s`, `22/22 PASS`) with the **fastest Block-2 `firstVerifiedPassMs` (`123.7s`)**.
   - On **cache-invariant Kimi output generation**, `L4` produced the **lowest mean output tokens of all 6 groups** (`14,609`, **`-34.7%`** vs `L0` `22,357` and **`-16.6%`** vs `L4_IRREL` `17,515`).
2. **No Net End-to-End Cost Reduction Yet (Honest §16.6 Limit)**:
   - Despite clear behavioral & calibration transfer, `L4` (`$0.4384`) and `L5` (`$0.4276`) did **not** yet beat `L4_IRREL` (`$0.3328`) or `L1` (`$0.3332`) on total USD cost or totalTokens across these 10 clean runs. Four concrete mechanisms explain why:
     1. **Aggregator-proxy cache resets landed exclusively on `L4` (`2/2` runs)**, adding ~`+23k` uncached input tokens per run;
     2. **Tail self-verification overhead**: Even after `r16-b2 / L4` passed `22/22` at `123.7s`, Kimi spent another **228.8s** (`33` turns, `1.00M` totalTokens) on serial verification scripts;
     3. **Recall snippet truncation (`src/memory/recall.ts`)**: Truncating the first recalled item at 300 chars clipped `effort='lo...`, causing `r16-b1/L4` and both `L5` runs to miss `effort="low"` and default back to `effort="high"` (hitting the 120s child timeout cap);
     4. **Pull-only memory discovery gap**: `L1` and `L3` called `memory_search` and `memory_aggregate` **0 times across all 4 runs** — confirming that active-only compute memory does not self-activate without isolated `CustomMessage` auto-recall (`L4`) or explicit guidance (`L5`).
3. **Architectural Decision under Roadmap §22 (*停止与回退机制*)**:
   - **Keep**: Unified Memory + Session Journal + isolated `CustomMessage` auto-recall (`ADAPTIVE_PI_RECALL_DELIVERY=message`) + v0.8 `ResourceDescription` + programmatic `Cascade` / `ContextDistillation` optional policies (which consistently achieved `-35%` to `-78%` scarce-model savings in Round 009 & Round 015).
   - **Do NOT add**: Dedicated `metacognition/`, `experience/`, or `learning/` runtime modules, automatic routers, or background consolidation agents — current evidence shows generic Unified Memory + bounded `CustomMessage` recall already transfers concrete calibration parameters, while end-to-end cost is dominated by tail verification turns and child-timeout/snippet tuning rather than missing learning machinery.

---

## 4. Frozen Archive Manifest (`SHA256SUMS` 2/2 OK)
- Block 1 (`L0 → L5`): [20261217-000612-44a74c](./rounds/016-compute-adaptation/runs/20261217-000612-44a74c)
- Block 2 (`L5 → L0`): [20261217-004818-490e7a](./rounds/016-compute-adaptation/runs/20261217-004818-490e7a)
- Frozen Seeds Manifest: [seed-manifest.json](./rounds/016-compute-adaptation/seeds/seed-manifest.json)
