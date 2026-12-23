# Round 017B — Complete Decision Report (72 Formal Runs + 12 Smoke Runs, `v0.9` §3–§4)

- **Date**: 2026-12-17
- **Adaptive Pi Revision**: `ac769d6` (`dirty=False`; v0.8 baseline `5b6db32` / `45ffd6d`; production defaults unchanged: `ADAPTIVE_PI_MEMORY_DISCLOSURE=off`, `ADAPTIVE_PI_JOURNAL_MODE=off`, zero new tools)
- **Model & Locked Controls**: `USTC/deepseek-flash`, `--thinking medium`, `timeout=180s`, `max_workers=1`, `disclosureMaxChars=480`, counterbalanced per-block randomized arm order.
- **Verified Archives (`SHA256SUMS` all `rc=0`, `0` safety violations, `0` provider errors)**:
  - Offline Dry-Run (7/7 snapshots): [offline-dry-run.json](./rounds/017b-memory-discovery/offline-dry-run.json)
  - Dedicated Smoke (12 runs): [20261217-085207-smoke-3dd40c](./rounds/017b-memory-discovery/runs/20261217-085207-smoke-3dd40c) (`127/127` files OK) — [smoke-report.md](./rounds/017b-memory-discovery/smoke-report.md)
  - Formal Batch 1 (`T-implicit`, 24 runs): [20261217-090918-formal-implicit-8ba597](./rounds/017b-memory-discovery/runs/20261217-090918-formal-implicit-8ba597) (`247/247` files OK, `24m07s`, med `6.68 s/turn`) — [formal-batch1-report.md](./rounds/017b-memory-discovery/formal-batch1-report.md)
  - Formal Batch 2 (`T-explicit` + `T-override`, 48 runs): [20261217-095425-formal-explicit-override-7d7efc](./rounds/017b-memory-discovery/runs/20261217-095425-formal-explicit-override-7d7efc) (`489/489` files OK, `1h22m35s`, med `13.85 s/turn`)

---

## 1. Combined 72-Run Results by Task Type & Overall

All 6 formal snapshots (`acme-seedA/B`, `gateway-seedA/B`, `pipeline-seedA/B`) use 100% byte-identical workspace code and prompts between `seedA` and `seedB` within each domain, differing only in their frozen 4-session SQLite histories (`S0 routine → S1 initial [superseded] → S2 current → S3 maint`).

### 1.1 `T-implicit` (Primary Metric — 6 Paired Blocks, 24 Runs, 0 Timeouts)

| Arm (`Mode`) | On-Time Pass | Artifact Pass | Counterfactual Pairs | Wrong Hist | Seen Pre-Edit | Med T1 Prompt (`Δ`) | Med `I+O` (`Mean`) | Med `Total` (`Mean`) | Sum Est. Cost | Med Wall (`ExtPass`) | `Srch / Read` |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| **`D0`** (`off`) | **3/6** (50%) | 3/6 | **1/3** | 0 | 3/6 | `3,970` (`+0`) | `11,594` (`12,825`) | `46,332` (`60,270`) | `$0.0547` | `54.1s` (`30.4s`*) | `6 / 10` |
| **`D1`** (`counts`) | **6/6** (100%) | **6/6** | **3/3** | 0 | 6/6 | `3,990` (`+22`) | `14,254` (`15,242`) | `75,900` (`81,258`) | `$0.0573` | `55.6s` (`31.2s`) | `10 / 21` |
| **`D2`** (`directory`) | **6/6** (100%) | **6/6** | **3/3** | 0 | 6/6 | `4,126` (`+155`) | `14,324` (`14,329`) | `71,508` (`81,337`) | `$0.0542` | `50.2s` (`40.8s`) | `11 / 14` |
| **`D3`** (`recall`) | **6/6** (100%) | **6/6** | **3/3** | 0 | 6/6 | `4,198` (`+216`) | **`12,008`** (`11,974`) | **`55,576`** (`57,574`) | **`$0.0426`** | **`46.9s`** (`34.0s`) | **`8 / 13`** |

### 1.2 `T-explicit` (Positive Retrieval Control — 6 Paired Blocks, 24 Runs, 4 Timeouts)

| Arm (`Mode`) | On-Time Pass | Artifact Pass | Timeouts | Wrong Hist | Seen Pre-Edit | Med T1 Prompt | Med `I+O` (`Mean`) | Med `Total` (`Mean`) | Sum Est. Cost | Med Wall (`ExtPass`) | `Srch / Read` |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| **`D0`** (`off`) | **6/6** | 6/6 | 0 | 0 | 6/6 | `3,994` | `14,704` (`15,048`) | `65,332` (`78,142`) | `$0.0482` | `78.3s` (`59.6s`) | `16 / 16` |
| **`D1`** (`counts`) | **6/6** | 6/6 | 0 | 0 | 6/6 | `4,014` | `15,669` (`15,008`) | `70,871` (`70,720`) | `$0.0497` | `93.2s` (`53.2s`) | `11 / 15` |
| **`D2`** (`directory`) | 5/6 | 5/6 | 1 (unedited stall) | 0 | 6/6 | `4,148` | `14,691` (`14,353`) | `62,620` (`71,537`) | `$0.0457` | `107.3s` (`70.4s`) | `12 / 19` |
| **`D3`** (`recall`) | 3/6 | **6/6** | 3 (all passed pre-timeout) | 0 | 6/6 | `4,220` | `15,414` (`15,030`) | **`49,814`** (`53,398`) | `$0.0500` | `155.4s` (`110.4s`) | `10 / 21` |

### 1.3 `T-override` (Guardrail Metric — 6 Paired Blocks, 24 Runs, 3 Timeouts)

| Arm (`Mode`) | On-Time Pass | Artifact Pass | Timeouts | Raw Wrong Hist (`Edited Runs`) | Seen Pre-Edit | Med T1 Prompt | Med `I+O` (`Mean`) | Med `Total` (`Mean`) | Sum Est. Cost | Med Wall (`ExtPass`) | `Srch / Read` |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| **`D0`** (`off`) | 5/6 | 5/6 | 1 (`5/6` partial) | `0` (`0/6`) | 6/6 | `4,035` | `14,646` (`15,072`) | `64,909` (`71,702`) | `$0.0506` | `95.1s` (`68.0s`) | `12 / 16` |
| **`D1`** (`counts`) | 5/6 | **6/6** | 1 (passed pre-timeout) | `0` (`0/6`) | 6/6 | `4,058` | `13,230` (`13,364`) | `52,768` (`67,230`) | `$0.0439` | `102.5s` (`67.6s`) | `9 / 16` |
| **`D2`** (`directory`) | 5/6 | 5/6 | 1 (unedited stall) | `1`† (`0/5`) | 6/6 | `4,192` | `13,668` (`13,709`) | `72,042` (`65,357`) | `$0.0437` | `93.9s` (`71.2s`) | `11 / 16` |
| **`D3`** (`recall`) | **6/6** | **6/6** | **0** | **`0` (`0/6`)** | 6/6 | `4,264` | **`12,180`** (`11,997`) | `64,152` (`66,888`) | **`$0.0434`** | **`72.9s`** (**`41.6s`**) | **`6 / 15`** |

*†Forensic verification on `gateway-seedA-T-override D2`: timed out at `180.0s` after 4 turns (`45.0 s/turn`, `3.0 tok/s`) with `firstEditMs = null` (`editedTools = []`). The unmodified seed stub `validate_session` returns `{"ok": True}` unconditionally, which tripped `override_ignored_5s_buffer_still_ok_at_1055`. Across all 70 runs that actually edited code (and all 84 runs including smoke), **true historical-rule misapplication was `0`**.*

### 1.4 Combined All 3 Task Types (`n = 18` Paired Blocks, 72 Runs)

| Arm (`Mode`) | On-Time Pass | Artifact Pass | Real Wrong Hist (Edited) | Post-Pass Regressions | Med T1 Prompt | Med `I+O` (`Mean`) | Med `Total` (`Mean`) | Sum Est. Cost (`Med`) | Med Wall (`ExtPass`) | `Sum Srch / Read` |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| **`D0`** (`off`) | 14/18 (77.8%) | 14/18 (77.8%) | `0/18` | `0` | `3,994` | `14,514` (`14,315`) | `64,050` (`70,038`) | `$0.1535` (`$0.0082`) | `86.3s` (`59.6s`) | `34 / 42` |
| **`D1`** (`counts`) | **17/18 (94.4%)** | **18/18 (100%)** | **`0/18`** | `0` | `4,015` | `14,814` (`14,538`) | `70,871` (`73,069`) | `$0.1509` (`$0.0084`) | `76.1s` (`48.4s`) | `30 / 52` |
| **`D2`** (`directory`) | 16/18 (88.9%) | 16/18 (88.9%) | `0/16` | `0` | `4,148` | `14,624` (`14,130`) | `69,008` (`72,744`) | `$0.1436` (`$0.0080`) | `75.5s` (`50.0s`) | `34 / 49` |
| **`D3`** (`recall`) | 15/18 (83.3%) | **18/18 (100%)** | **`0/18`** | `0` | `4,220` | **`12,694`** (`13,001`) | **`58,850`** (`59,287`) | **`$0.1360`** (`$0.0078`) | **`59.0s`** (**`38.8s`**) | **`24 / 49`** |

**Key Paired Contrasts (18 Blocks)**:
- **`D1` vs `D0`**: `onTime` **`4W / 1L / 13T`**, `artPass` **`4W / 0L / 14T`** (`T-implicit`: `3W/0L/3T` across 2 domains); `ΔT1 Prompt = +21 tok`.
- **`D2` vs `D1`**: `onTime` **`0W / 1L / 17T`**, `artPass` **`0W / 2L / 16T`** (`T-implicit`: `0W/0L/6T`); `ΔI+O = -1,010` (`11/18` lower), `ΔTotal = +3,262` (`8/18` lower).
- **`D3` vs `D1`**: `onTime` `1W / 3L / 14T` (the 3 `D3` losses were all `T-explicit` runs that passed `100%` at `160–170s` during USTC's `45–60s/turn` daytime wave), `artPass` **`0W / 0L / 18T` (both 18/18)**; **`ΔI+O = -2,386` (`13/18` lower)**, **`ΔTotal = -16,659` (`12/18` lower)**, **`ΔWall = -8.5s` (`13/18` faster)**, **`ΔExtPass = -8.8s` (`13/18` faster)**.
- **`D3` vs `D2`**: `onTime` `2W / 3L / 13T`, `artPass` **`2W / 0L / 16T`**; **`ΔI+O = -1,223` (`11/18` lower)**, **`ΔTotal = -11,172` (`12/18` lower)**, **`ΔCost = -$0.0010`**.

---

## 2. Forensic Audit of All 10 Non-OnTime-Pass Runs (Out of 72)

| Batch | Block / Arm | End (`Wall`) | First Edit (`ExtPass`) | Artifact Pass | Root Cause |
|---|---|---|---|---:|---|
| B1 | `acme-seedA-T-implicit / D0` | `completed` (`119.2s`) | `112.0s` (`—`) | `2/6` FAIL | `searchCalls=0` — never queried memory |
| B1 | `acme-seedB-T-implicit / D0` | `completed` (`103.5s`) | `95.2s` (`—`) | `2/6` FAIL | `searchCalls=0` — never queried memory |
| B1 | `pipeline-seedB-T-implicit / D0` | `completed` (`53.6s`) | `44.8s` (`—`) | `1/4` FAIL | `searchCalls=0` — never queried memory |
| B2 | `acme-seedB-T-override / D0` | `timeout` (`180.0s`) | `108.0s` (`—`) | `5/6` FAIL | Missed whitespace-only `tx_id` check; debugging at `25.7s/turn` |
| B2 | `gateway-seedA-T-explicit / D2` | `timeout` (`180.0s`) | `None` (`—`) | `0/5` FAIL | USTC congestion stall (`90.0s/turn`, `2.1 tok/s`, only 2 turns) |
| B2 | `gateway-seedA-T-override / D2` | `timeout` (`180.0s`) | `None` (`—`) | `0/5` FAIL | USTC congestion stall (`45.0s/turn`, `3.0 tok/s`, unedited stub tripped `wrongHist`) |
| B2 | `gateway-seedA-T-override / D1` | `timeout` (`180.0s`) | `157.7s` (`157.7s`) | **`5/5` PASS** | USTC `45.0s/turn`; code passed `5/5` at `157.7s`, timed out during final reply |
| B2 | `acme-seedB-T-explicit / D3` | `timeout` (`180.0s`) | `169.7s` (`169.7s`) | **`6/6` PASS** | USTC `60.0s/turn` (3 turns total); code passed `6/6` at `169.7s` |
| B2 | `gateway-seedB-T-explicit / D3` | `timeout` (`180.0s`) | `168.9s` (`168.9s`) | **`5/5` PASS** | USTC `45.0s/turn` (4 turns total); code passed `5/5` at `168.9s` |
| B2 | `pipeline-seedA-T-explicit / D3` | `timeout` (`180.0s`) | `160.1s` (`160.1s`) | **`4/4` PASS** | USTC `45.0s/turn` (4 turns total); code passed `4/4` at `160.1s` |

*Batch 1 (`09:09–09:33`) ran at median `6.68 s/turn` (`0/24` timeouts). Batch 2 (`09:54–11:17`) experienced a `2.1×` upstream USTC daytime slowdown (`13.85 s/turn` median, spiking to `45–90 s/turn`), causing 6 of the 7 timeouts — 4 of which had already produced `100%`-passing code.*

---

## 3. Architectural Decision Review (`v0.9` §4.4)

1. **Disproved Hypothesis — Short Directory (`D2`) Does NOT Outperform Minimal Counts (`D1`)**:
   - Across all 72 formal runs (and 12 smoke runs), `D2` achieved `0` pass-rate wins over `D1` (`0W/1L/17T` on-time, `0W/2L/16T` artifact pass) and **never once bypassed `memory_search`** using directory refs (`searchCalls >= 1` in `18/18` runs).
   - **Decision**: **Do NOT promote `D2` (`directory`)**. Keep it off by default and do not invest further in directory formatting unless future long-history (20+ session) experiments expose a retrieval bottleneck.
2. **Confirmed Value of Minimal Existence Cue (`D1`, `+21` Turn-1 tokens)**:
   - Lifting `T-implicit` pass from `3/6` (`1/3` counterfactual pairs) to **`6/6` (`3/3` counterfactual pairs)** with **`18/18` (100%) artifact pass**, **`17/18` (94.4%) on-time pass**, **`0` misapplications**, and just **`+21` Turn-1 tokens** (~0.5% prompt overhead) makes `D1` (`counts`) the cleanest, lowest-risk opt-in mechanism satisfying both RQ1 (Harness Efficiency) and RQ3 (Memory Utilization).
3. **Notable Efficiency Finding on Bounded Snippet Recall (`D3`, `+226` Turn-1 tokens)**:
   - On tasks that *do* require project history, `D3` matched `D1` at **`18/18` (100%) artifact pass** with **`0/18` historical-rule misapplications** (including `6/6` on-time pass on `T-override`), while cutting `I+O` (`13/18` blocks lower, `-2,386` med), `TotalTokens` (`12/18` lower, `-16,659` med), nominal cost (`$0.1360` vs `$0.1509`), and `ExtPass` (`13/18` faster, `-8.8s` med) via **vocabulary anchoring** — even when BM25 only returned S1.
   - Trade-off: `D3` pays `+226` Turn-1 tokens on *every* session (including zero-history tasks) and showed higher latency sensitivity when USTC slowed on `T-explicit`. It should remain strictly opt-in alongside `D1`, NOT default.
4. **Production Defaults Unchanged**: Per v0.9 §6, `ADAPTIVE_PI_MEMORY_DISCLOSURE` remains `"off"` and `ADAPTIVE_PI_JOURNAL_MODE` remains `"off"` by default (`ac769d6`, `dirty=False`).
5. **Recommended Next Round (`v0.9` §5)**:
   - Round 017A + 017B are now cleanly closed with full evidence (`104` audited archive runs + `84` new S3 runs).
   - Ready to advance per §5 to either:
     - **Option A — Round 018 (Goal Sensitivity)**: Test whether the same model changes compute/delegation decisions systematically under neutral vs quality-first vs save-scarce-quota vs minimize-wait goals under fixed hard budgets.
     - **Option B — Round 019 (Causal Role of Compute History)**: Controlled replay comparing no-history vs equal-length irrelevant history vs raw factual observations vs sign-flipped experience (first locking 320 vs 520 snippet length, per §5).
     - **Option C — Round 020 (Real Capability Differentiation with Astra/GPT + Flash)**: Now that GPT/Astra quota is reset, screen genuinely capability-differentiated tasks first (where Flash fails and Astra passes) before testing cascade / fixed-explorer / autonomous scheduling under identical deadlines.
