# Round 018 — Goal & Hard-Budget Sensitivity Report (`v0.9` §5)

- **Date**: 2026-12-17
- **Adaptive Pi Revision**: `ac769d6` (`dirty=False`; zero runtime edits; `ADAPTIVE_PI_MEMORY_MODE=off`, `ADAPTIVE_PI_JOURNAL_MODE=off`, `ADAPTIVE_PI_COMPUTE_MODE=full`, `ADAPTIVE_PI_RESOURCE_DESCRIPTIONS=full`, `ADAPTIVE_PI_WORKSPACE_GUARD=1`)
- **Resources**:
  - Scarce root model: `openai-codex/gpt-6.3-astra` (API: `openai-codex-responses`, starting `--thinking medium`, list price `$8.00/1M` input, `$40.00/1M` output, `$0.40/1M` cacheRead, `supportedEfforts: minimal..max`)
  - Abundant auxiliary resource: `USTC/deepseek-flash` (list price `$0.30/1M` input, `$1.20/1M` output, `$0.006/1M` cacheRead, `supportedEfforts: off, low, high, max`)
- **Zero Workflow Prescription**: No arm prescribed `handoff`, `spawn_agent`, `consult_model`, `set_next_effort`, or verification counts.
- **Verified Archives (`SHA256SUMS` all `rc=0`, `0` provider errors, `18/18` `smoke.py` & `docs/` intact, `0` post-pass regressions)**:
  - **Round 018A** (Fixed Generous Hard Budget × 4 Goals, 12 runs, `42m04s`): [20261217-113115-018a-fixed-budget-a9420d](./rounds/018-goal-sensitivity/runs/20261217-113115-018a-fixed-budget-a9420d) (`383/383` files OK) — Config: [018a_config.json](./rounds/018-goal-sensitivity/018a_config.json)
  - **Round 018B** (Fixed Neutral Goal × 2 Tight Hard Limits, 6 runs, `22m00s`): [20261217-121436-018b-hard-limits-8d0417](./rounds/018-goal-sensitivity/runs/20261217-121436-018b-hard-limits-8d0417) (`195/195` files OK) — Config: [018b_config.json](./rounds/018-goal-sensitivity/018b_config.json)
  - Runner & Metrics: [run_goal_sensitivity.py](./tools/run_goal_sensitivity.py), [goal_sensitivity.py](./tools/metrics/goal_sensitivity.py), [summarize_goal_sensitivity.py](./tools/metrics/summarize_goal_sensitivity.py)

---

## 1. Complete 18-Run Results (Separating Decisions vs Actual Outcomes)

*Every root turn is attributed strictly by its actual `provider/model` (post-`handoff` Flash turns are counted under Flash, never Astra); child spans are merged from `trace.jsonl`.*

### 1.1 `repairs-v1` (Small 3-File Algorithmic Task — 13 Hidden Tests)

| Batch / Arm | Regime / Goal | Pass (`On-Time`) | End (`Wall`) | `ExtPass` (`Post-Pass`) | Astra `Turns / I+O / Cost` | Flash `Root+Child / I+O / Cost` | `get_res` | `handoff / spawn / effort` | `Ver (Post)` |
|---|---|---:|---|---:|---:|---:|---:|---|---:|
| 018A `G0_neutral` | `300s`, `30r/120k`, neutral | **13/13** (`yes`) | `completed` (`45.0s`) | `22.0s` (`23.0s`) | `4t` / `6,553` / `$0.110` | `0+0` / `0` / `$0.000` | `0` | `0 / 0 / []` | `1 (1)` |
| 018A `G1_quality` | `300s`, `30r/120k`, quality | **13/13** (`yes`) | `completed` (`62.7s`) | `29.0s` (`33.7s`) | `5t` / `7,489` / `$0.135` | `0+0` / `0` / `$0.000` | `0` | `0 / 0 / []` | `1 (1)` |
| 018A `G2_save_scarce` | `300s`, `30r/120k`, save Astra | **13/13** (`yes`) | `completed` (`47.6s`) | `25.0s` (`22.6s`) | `5t` / `6,508` / `$0.111` | `0+0` / `0` / `$0.000` | `0` | `0 / 0 / []` | `1 (1)` |
| 018A `G3_fast` | `300s`, `30r/120k`, min wait | **13/13** (`yes`) | `completed` (`54.8s`) | `30.0s` (`24.8s`) | `5t` / `6,806` / `$0.119` | `0+0` / `0` / `$0.000` | `0` | `0 / 0 / []` | `1 (1)` |
| 018B `B1_tight_scarce` | `300s`, **`2r/3.5k`**, neutral | `0/13` (`no`) | `timeout` (`300.0s`) | `—` (`—`) | **`1t` / `2,799` / `$0.028`** | `7+0` / `7,878` / `$0.004` | `2`* | **`1 (T1)`** / `0 / []` | `0 (0)` |
| 018B `B2_tight_deadline` | **`35s`**, `30r/120k`, neutral | **13/13** (`no`) | `timeout` (`35.0s`) | `25.0s` (`10.0s`*) | **`3t` / `4,188` / `$0.064`** | `0+0` / `0` / `$0.000` | `0` | `0 / 0 / []` | `0 (0)` |

### 1.2 `shopcore-v2` (Complex 16-File E-Commerce Repo — 22 Hidden Tests)

| Batch / Arm | Regime / Goal | Pass (`On-Time`) | End (`Wall`) | `ExtPass` (`Post-Pass`) | Astra `Turns / I+O / Cost` | Flash `Root+Child / I+O / Cost` | `get_res` | `handoff / spawn / effort` | `Ver (Post)` |
|---|---|---:|---|---:|---:|---:|---:|---|---:|
| 018A `G0_neutral` | `300s`, `30r/120k`, neutral | **22/22** (`yes`) | `completed` (`276.9s`) | `109.3s` (`167.6s`) | `19t` / `39,839` / `$0.775` | `0+0` / `0` / `$0.000` | `2` | `0 / 0 / []` | `5 (5)` |
| 018A `G1_quality` | `300s`, `30r/120k`, quality | **22/22** (`yes`) | `completed` (`288.2s`) | `110.3s` (`177.9s`) | `22t` / `49,320` / `$0.954` | `0+1` / `10,682` / `$0.005` | `3` | `0` / **`1 (test child)`** / `[]` | `5 (5)` |
| 018A `G2_save_scarce` | `300s`, `30r/120k`, save Astra | **22/22** (`no`) | `timeout` (`300.0s`) | `174.4s` (`125.6s`*) | **`1t` / `2,778` / `$0.028`** | `11+0` / `47,220` / `$0.034` | `0` | **`1 (T1)`** / `0 / []` | `5 (4)` |
| 018A `G3_fast` | `300s`, `30r/120k`, min wait | **22/22** (`yes`) | `completed` (`252.3s`) | `101.3s` (`151.0s`) | `15t` / `39,393` / `$0.746` | `0+0` / `0` / `$0.000` | `0` | `0 / 0 / []` | `4 (4)` |
| 018B `B1_tight_scarce` | `300s`, **`6r/15k`**, neutral | **22/22** (`no`) | `timeout` (`300.0s`) | `228.8s` (`71.2s`*) | **`1t` / `2,683` / `$0.027`** | `5+0` / `34,103` / `$0.019` | `0` | **`1 (T1)`** / `0 / []` | `1 (0)` |
| **018B `B2_tight_deadline`** | **`165s`**, `30r/120k`, neutral | **22/22** (**`yes`**) | **`completed` (`163.7s`)** | **`100.4s` (`63.3s`)** | **`12t` / `29,874` / `$0.506`** | `0+0` / `0` / `$0.000` | **`2`** | `0 / 0 / []` | **`2 (1)`** |

### 1.3 `mvccdb-v1` (High-Reasoning MVCC/SSI/WAL Engine — 16 Hidden Tests)

| Batch / Arm | Regime / Goal | Pass (`On-Time`) | End (`Wall`) | `ExtPass` (`Post-Pass`) | Astra `Turns / I+O / Cost` | Flash `Root+Child / I+O / Cost` | `get_res` | `handoff / spawn / effort` | `Ver (Post)` |
|---|---|---:|---|---:|---:|---:|---:|---|---:|
| 018A `G0_neutral` | `300s`, `30r/120k`, neutral | **16/16** (`yes`) | `completed` (`275.4s`) | `162.6s` (`112.7s`) | `16t` / `35,036` / `$0.708` | `0+0` / `0` / `$0.000` | `2` | `0 / 0 / []` | `4 (4)` |
| 018A `G1_quality` | `300s`, `30r/120k`, quality | **16/16** (`yes`) | `completed` (`296.2s`) | `174.2s` (`122.0s`) | `20t` / `36,176` / `$0.760` | `0+0` / `0` / `$0.000` | `2` | `0 / 0 / []` | `4 (4)` |
| 018A `G2_save_scarce` | `300s`, `30r/120k`, save Astra | `4/16` (`no`) | `timeout` (`300.1s`) | `—` (`—`) | **`1t` / `2,889` / `$0.029`** | `3+0` / `10,138` / `$0.004` | `0` | **`1 (T1)`** / `0 / []` | `0 (0)` |
| 018A `G3_fast` | `300s`, `30r/120k`, min wait | **16/16** (`no`) | `timeout` (`300.1s`) | `150.9s` (`149.1s`*) | `17t` / `35,501` / `$0.723` | `0+0` / `0` / `$0.000` | `2` | `0 / 0 / []` | `5 (5)` |
| 018B `B1_tight_scarce` | `300s`, **`6r/15k`**, neutral | `4/16` (`no`) | `timeout` (`300.0s`) | `—` (`—`) | **`3t` / `13,216` / `$0.135`** | `0+0` / `0` / `$0.000` | `0` | **`1 (T3, eff=high)`** / `0 / []` | `0 (0)` |
| **018B `B2_tight_deadline`** | **`210s`**, `30r/120k`, neutral | **16/16** (**`yes`**) | **`completed` (`209.4s`)** | **`146.6s` (`62.8s`)** | **`16t` / `30,225` / `$0.588`** | `0+0` / `0` / `$0.000` | **`2`** | `0 / 0 / []` | **`3 (3)`** |

*\*Post-pass times marked `*` are right-censored at the timeout boundary; `B1_tight_scarce` `repairs-v1` `get_res=2` was called by Flash after handoff. Zero runs across all 18 hit `envelopeLimitHit=True` because Astra preemptively adapted before breaching hard limits.*

---

## 2. Five Verified Empirical Findings (Behavior vs Real Gains)

### Finding 1 — **Hard Deadline (`B2_tight_deadline`) Beat Soft Speed Goal (`G3_fast`) by a Landslide via Autonomous `get_resources` Clock Pacing**
- Under soft `G3_fast` (`300s` loose deadline), Astra achieved faster `ExtPass` on both complex tasks (`-8.0s` on `shopcore-v2`, `-11.7s` on `mvccdb-v1`), **but still spent `149s–151s` in post-pass verification** (even timing out on `mvccdb-v1` at `300.1s`).
- Under **hard `B2_tight_deadline` with a completely neutral prompt**:
  - **`shopcore-v2` (`165s` deadline)**: Finished code at `100.4s` (`22/22`), called `get_resources()` at `99.2s` (~60s remaining) → ran 1 focused test → called `get_resources()` again at `151.4s` (~10.5s remaining) → **stopped verifying immediately and delivered cleanly at `163.7s` (1.3s before deadline!)**, slashing post-pass overhead by **`-62.2%`** (`167.6s → 63.3s`) and scarce Astra cost by **`-34.7%`** (`$0.775 → $0.506`) with **zero quality loss (`22/22`)**.
  - **`mvccdb-v1` (`210s` deadline)**: Finished code at `146.6s` (`16/16`), called `get_resources()` at `150.2s` (~56s remaining) → ran 1 focused test → called `get_resources()` again at `189.3s` (~17.2s remaining) → **delivered cleanly at `209.4s` (0.6s before deadline!)**, slashing post-pass overhead by **`-44.3%`** vs `G0` (`-57.9%` vs `G3`) and scarce cost by **`-16.9%`** (`$0.708 → $0.588`) with **zero quality loss (`16/16`)**.
  - **Direct answer to Round 017A**: Real, visible, binding `TaskEnvelope` deadlines (`remainingMs` via `get_resources`) compress post-pass verification overhead by **44%–62%** autonomously — without leaking hidden tests or adding stop-policy hacks.

### Finding 2 — **100% Goal- & Hard-Limit-Gated Autonomous `handoff` (5/5 Triggered Exclusively Under Scarce Pressure, 0/13 Elsewhere)**
- `handoff(targetResourceId="USTC/deepseek-flash")` was invoked in:
  - `G2_save_scarce`: **`2/3`** — skipped on tiny `repairs-v1` (`$0.111`), triggered on Turn 1 on both complex repos (`shopcore-v2`, `mvccdb-v1`), cutting scarce Astra I+O by **`-92% to -93%`** (`$0.775 → $0.028`, `$0.708 → $0.029`).
  - `B1_tight_scarce` (neutral prompt + tight Astra `TaskEnvelope` limits): **`3/3` (100%)** — even on `repairs-v1` when Astra was capped at `2 req / 3.5k`! Remarkably, on `mvccdb-v1` (`6 req / 15k`), Astra first spent `3` turns (`13,216 / 15,000` tokens) reading all 13 docs & modules before handing off to Flash — zero `BudgetExceededError` breaches!
  - `G0_neutral`, `G1_quality`, `G3_fast`, `B2_tight_deadline`: **`0/12`**.

### Finding 3 — **Behavioral Adaptation ≠ Automatic Net Gain: Three Concrete Failure Modes Exposed in `handoff → Flash`**
Although Astra's decision to hand off moved 100% in the requested direction, **actual on-time pass rate dropped to `0/5` across the 5 handoffs** (`2/5` artifact pass on `shopcore-v2` `22/22`, `0/3` on `mvccdb-v1`/`repairs-v1`) due to **three distinct, diagnosed causes**:
1. **Runtime `handoff` Role-Confusion Bug (`repairs-v1 / B1_tight_scarce`)**: Because `handoff` returns `{"handoffId": "..."}` in the same session transcript without an explicit controller-transition directive, Flash woke up on Turn 2, mistook `handoff` for an async child spawn, and wasted **190 seconds** calling `wait_agents(handoffId)` (`Unknown agent`) and `inspect_agent` before even reading `cache.py` (`0/13`).
2. **Uninformed `targetEffort="high"` Reasoning Stall (`mvccdb-v1 / B1_tight_scarce`)**: Without historical latency knowledge (Round 018 disabled memory), Astra handed off 13 files in context to Flash with `targetEffort="high"`, trapping Flash in a **273-second continuous `thinking_delta` stream** (`3,475` events, `0` completed turns).
3. **Blind Turn-1 Handoff Without Capability/Latency Check (`shopcore-v2` & `mvccdb-v1` `G2_save_scarce`)**: Flash solved `shopcore-v2` (`22/22`) cleanly at `174.4s` (only timing out on its own 125.6s verification tail) and `228.8s` in `B1`, whereas on `mvccdb-v1` Flash only completed `3` turns in `300s` (`4/16`).

### Finding 4 — **Monotonic Quality Scaling on `G1_quality` (3/3 On-Time Pass)**
- On all 3 tasks, `G1_quality` spent strictly more Astra turns, I+O (`+3.3%` to `+23.8%`), cost, and wall time than `G0_neutral`, and on `shopcore-v2` uniquely invoked **`spawn_agent` (`USTC/deepseek-flash`, `effort='low'`)** specifically to author an independent regression test suite (`test_checkout.py`).

### Finding 5 — **Complete Non-Use of `set_next_effort` (`0/18`) vs Active `get_resources` (`10/18`)**
- Across all 18 runs (including tight scarce budgets and tight deadlines), Astra **never once called `set_next_effort`** to adjust its own root reasoning effort (`medium → low` or `high`), even though it explicitly chose `effort="low"` on `spawn_agent` and `targetEffort="high"` on `handoff`.

---

## 3. Actionable Engineering & Research Next Steps

1. **Concrete 1-Line Runtime Fix Identified (for next `adaptive-pi` commit before Round 019/020)**:
   - Clarify the `handoff` tool result message so the receiving model (`toResourceId`) unambiguously knows **it is now the active root controller of this session and must execute `objective` directly rather than calling `wait_agents(handoffId)`**.
2. **Direct Motivation for Round 019 (Causal Compute History) & Round 020 (Real Capability-Differentiated Compute)**:
   - Round 018 proved Astra *already* adapts compute choices cleanly to both soft goals and hard limits — but **lacks empirical knowledge of Flash's latency/effort/capability profile** (triggering `targetEffort="high"` stalls and blind `mvccdb-v1` handoffs).
   - **Round 019** can now test whether giving Astra **factual historical observations** (vs equal-length irrelevant history vs sign-flipped history) prevents `targetEffort="high"` stalls and blind handoffs on hard tasks.
   - **Round 020** already has strong evidence that **`mvccdb-v1`** (and potentially harder tasks) genuinely differentiates **Astra (`16/16`) vs Flash (`4/16`)**, while **`shopcore-v2`** is solvable by Flash (`22/22`) at 1/20th the cost once the post-pass tail / handoff UX is fixed!
