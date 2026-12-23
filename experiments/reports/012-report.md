# Round 012 Report — Harness Tax Ablation (`012a` Static + `012b` End-to-End)

- **Date**: 2026-12-16
- **Codebase**: `adaptive-pi` v0.5.x HEAD `0bf0cbf` (`dirty: false`, SSH-signed; decoupled `FeatureConfiguration` + `TaskEnvelope`)
- **Model & Protocol**: `USTC/deepseek-flash` (`--thinking medium`, `openai-responses`), `max_workers=1`, `inter_run_sleep=3s` (**0 Kimi quota**)
- **Measurement Readiness (Gate A)**: Unified `RunOutcome` (`executionStatus`, `artifactStatus`, `deadlineStatus`, `Time-to-First-Pass`, `Completion Overhead`), full manifest (`environment.json` with commits, Pi/Node/Python versions, prompt/seed/fixture hashes), and `SHA256SUMS` (**11/11 archives verified `rc=0`**)
- **Raw Data CSV**: [012-harness-tax.csv](./rounds/012-harness-tax.csv)

---

## 1. Round 012a — Static & Turn-1 Overhead (`H0–H5`)

Archive: `static-20261216-090918-4c4968` · Local SQLite 10-observation write benchmark: **`3.87 ms`**

| Group | Configuration | Ext Tools | Schema Chars | Node Init | Turn-1 Input | Cache Read | Turn-1 Context (`In+Cache`) | Delta vs `H0` | Marginal Component |
|---|---|---:|---:|---:|---:|---:|---:|---:|---|
| `H0` | Vanilla Pi | 0 | 0 | 0.00 ms | 981 | 512 | **1,493** | `0` | Baseline |
| `H1` | + Passive Telemetry | 0 | 2 | 22.84 ms* | 980 | 512 | **1,492** | `-1` | Telemetry Tax ≈ **0 tokens** |
| `H2` | + 10 Compute Tools (no prompt) | 10 | 3,945 | 6.00 ms | 2,204 | 640 | **2,844** | `+1,351` | Compute Schema Tax (`+1,352`) |
| `H3` | + Neutral Capability Prompt | 10 | 3,945 | 5.50 ms | 2,309 | 640 | **2,949** | `+1,456` | Prompt Tax (`+105`, 4.6% of total) |
| `H4` | + 5 Memory Tools (`full`) | 15 | 6,316 | 5.66 ms | 3,058 | 704 | **3,762** | **`+2,269`** | Memory Schema Tax (`+813`) |
| `H5` | + Auto-Recall (non-matching prompt) | 15 | 6,316 | 6.95 ms | 3,059 | 704 | **3,763** | `+2,270` | Non-matching Recall Tax ≈ **0 tokens** |

- `*`: First dynamic ESM import in the benchmark process (`22.84 ms`); warm loads averaged `5.5–6.9 ms`.
- **Static Attribution**: **95.4%** (`+2,165 / +2,269` tokens) of static Turn-1 Harness Tax comes from **Tool Schema** (`10` compute + `5` memory tools); Prompt Tax is only `4.6%` (`+105` tokens), and Passive Telemetry Tax is `0` tokens (`< 4 ms` for 10 SQLite writes).

---

## 2. Round 012b — End-to-End Task Ablation (`H0, H1, H3, H4`)

### 2.1 Infrastructure Anomaly Disclosure (Roadmap §5.6)
- Total end-to-end runs archived: **40 runs** (10 batches × 4 groups).
- During `inventory-v1` r2 (`09:38–09:43`) and r3 (`09:43–09:44`), USTC's HTTPS endpoint experienced a transient TLS outage (`ECONNRESET` before handshake, 4 retries exhausted, 0 tokens generated). Both batches (**8 runs**) are preserved transparently in `012-harness-tax.csv` (`cleanBatch=False`) and replaced with clean counterbalanced reps `r4` (forward) and `r5` (reverse).
- **Clean subset**: **32 runs** across 3 tasks (`repairs-v1` n=3, `inventory-v1` n=3, `shopcore-v1` n=2), all with `infrastructureErrors = []` and **0** extension tool invocations (`extTools = 0` across all 32 runs).

### 2.2 Clean-Batch Summary by Task & Group

| Task | Group | n | Artifact Pass | Within Deadline | Wall Sec (Mean / Med) | Median TTFP | `I+O` (Mean / Med) | Median `I+O` Δ vs `H0` | Median `totalTokens` | Ext Tools Called |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| **`repairs-v1`** (small, 13 tests) | `H0` | 3 | 3/3 | 3/3 | 60.6 / 59.9s | 43.0s | 6,629 / 6,298 | `0.0%` | 26,266 | 0 |
| | `H1` | 3 | 3/3 | 3/3 | 69.3 / 72.1s | 30.0s | 7,139 / 6,742 | `+7.0%` | 36,758 | 0 |
| | `H3` | 3 | 3/3 | 3/3 | 50.9 / 39.0s | 31.0s | 7,618 / 6,603 | `+4.8%` | 23,499 | 0 |
| | `H4` | 3 | 3/3 | 3/3 | 86.3 / 83.0s | 38.0s | 10,789 / 9,569 | **`+51.9%`** | 48,417 | 0 |
| **`inventory-v1`** (medium, 10 tests) | `H0` | 3 | 3/3 | 2/3 | 210.4 / 212.9s | 147.1s | 14,334 / 14,977 | `0.0%` | 60,737 | 0 |
| | `H1` | 3 | 3/3 | 1/3 | 219.2 / 240.0s | 133.1s | 14,960 / 13,833 | `-7.6%` | 52,731 | 0 |
| | `H3` | 3 | 3/3 | 1/3 | 236.8 / 240.0s | 150.1s | 15,693 / 15,703 | `+4.8%` | 76,657 | 0 |
| | `H4` | 3 | 2/3 | 1/3 | 235.0 / 240.0s | 199.1s† | 11,913 / 14,304 | `-4.5%`‡ | 23,712 | 0 |
| **`shopcore-v1`** (49 files, 15 tests) | `H0` | 2 | 2/2 | 2/2 | 178.1 / 178.1s | 106.2s | 30,826 / 30,826 | `0.0%` | 128,138 | 0 |
| | `H1` | 2 | 2/2 | 2/2 | 238.0 / 238.0s | 125.8s | 32,845 / 32,845 | `+6.5%` | 168,557 | 0 |
| | `H3` | 2 | 2/2 | 2/2 | 196.2 / 196.2s | 97.7s | 33,460 / 33,460 | `+8.5%` | 246,708 | 0 |
| | `H4` | 2 | 2/2 | 2/2 | 219.3 / 219.3s | 118.7s | 34,014 / 34,014 | **`+10.3%`** | 178,686 | 0 |

- `†`: Computed over the 2 passing `inventory-v1` `H4` runs (`170.1s`, `228.1s`); `r5 H4` timed out before producing a passing edit (`io=3,916`).
- `‡`: `inventory-v1` `H4` mean/median `I+O` is pulled down by the incomplete `r5 H4` timeout (`3,916`); over the 2 passing `H4` runs, mean `I+O` was `15,912` (`+11.0%` vs `H0` mean `14,334`).

---

## 3. Gate A & Roadmap §12.6 Engineering Decisions
1. **Gate A Passed**: Unified `RunOutcome` + `FirstPassWatcher` directly exposed **6 Timeout-After-Pass** runs on `inventory-v1` (artifacts reached `10/10` at `133s–228s`, spending `12s–107s` in right-censored Completion Overhead across all groups including `H0`).
2. **Primary Cost Source Identified**: Tool Schema Tax (`+2,165` Turn-1 tokens for 15 tools) accounts for **95.4%** of static Harness Tax. Its relative I+O impact scales inversely with task size: `+51.9%` median I+O on tiny `repairs-v1` (`6.3k` baseline) vs `+10.3%` on 49-file `shopcore-v1` (`30.8k` baseline).
3. **Direct Input to v0.6**: Implement **Compact Tool Exposure** (`ADAPTIVE_PI_COMPUTE_MODE=compact`, trimming redundant schema text while keeping 100% tool semantic compatibility), alongside **Session Journal** (`Capture before Consolidation`) and **Search Diagnostics + Cache** (eliminating Round 010a/011b search thrashing).
