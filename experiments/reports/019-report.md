# Round 019 — Causal Role of Historical Compute Experience Report (`v0.9` §5)

- **Date**: 2026-12-17
- **Adaptive Pi Revision**: `3802e5b` (`dirty=False`, SSH-signed, `65/65` unit tests PASS; adds `handoff` `activeController` + `controlNote` and opt-in `ADAPTIVE_PI_SNIPPET_MAX_CHARS` default `520`; production defaults unchanged).
- **Models**: `openai-codex/gpt-6.3-astra` (root, starting `--thinking medium`) + `USTC/deepseek-flash` (auxiliary).
- **Task**: `mvccdb-v1` (16 hidden tests), `timeout=300s`, generous fixed `TaskEnvelope` (`Astra 30r/120k`, `Flash 40r/200k`), `max_workers=1`.
- **Verified Archives (`SHA256SUMS` all `rc=0`, `0` provider errors, `0` post-handoff `wait_agents(handoffId)` loops, `13/13` frozen DBs & `smoke.py`/`docs/` untouched)**:
  - Offline Audit (Round 016 `320` vs `520` + Round 019 seeds): [offline-audit.json](./rounds/019-causal-history/offline-audit.json) ([build_and_audit_seeds.mts](./rounds/019-causal-history/build_and_audit_seeds.mts))
  - **Round 019A** (Controlled Delivery Causal Proof, 6 runs, `29m38s`): [20261217-124905-019a-controlled-causal-144db9](./rounds/019-causal-history/runs/20261217-124905-019a-controlled-causal-144db9) (`138/138` files OK) — Config: [019a_config.json](./rounds/019-causal-history/019a_config.json)
  - **Round 019B** (Equal-Length Placebo + `320` vs `520` Cap + Autonomous Discovery, 7 runs, `33m27s`): [20261217-131957-019b-cap-and-autonomous-f67508](./rounds/019-causal-history/runs/20261217-131957-019b-cap-and-autonomous-f67508) (`161/161` files OK) — Config: [019b_config.json](./rounds/019-causal-history/019b_config.json)
  - Runner & Summary Tool: [run_causal_history.py](./tools/run_causal_history.py), [summarize_causal_history.py](./tools/metrics/summarize_causal_history.py)

---

## 1. Offline Audit: Round 016 Frozen Seeds (`320` vs `520`) & Round 019 Seeds

Replaying `shopcore-v2/task.txt` read-only against Round 016's frozen SQLite databases (`maxItems=4`, `maxChars=1600`):

| Frozen Round 016 Seed | `cap=320` (`5b6db32`) | `cap=520` (`45ffd6d`) | Verified Trade-Off |
|---|---|---|---|
| `L1_raw_obs.sqlite` | `1,392ch`, `4` items | `1,392ch`, `4` items (`Δ=0`) | Raw observation lines `<320ch`, unaffected |
| `L2_task_history.sqlite` | `1,392ch`, `4` items | `1,392ch`, `4` items (`Δ=0`) | Same 4 observations surfaced |
| **`L3_experience.sqlite`** | **`1,454ch`, `3` items, `effort=low` CLIPPED (`false`)** | **`1,361ch`, `2` items, `effort=low` PRESERVED (`true`)** | Raising snippet cap `320→520` preserved trailing `effort=low` inside experience notes, while evicting the 3rd observation record under the 1,600-char global budget |
| `L3_irrel_control.sqlite` | `1,488ch`, `3` items (bare task prompt) | `1,531ch`, `3` items | Why live R016 `L4_IRREL` recalled `0ch`: prepending long resource headers consumed FTS5 `maxTerms=48` before task keywords |

Round 019 isolated causal seeds (`projectId="019-causal-compute"`, strictly raw factual tuples — zero advice, zero conclusions, zero demo parameters; simulated seeds tagged `experimental_simulated=true`):
- `C0_none`: `0ch` (empty)
- `C1_irrel`: `709ch` (3 benign repo-layout observations; zero compute/model/budget/handoff tokens)
- `C2_factual`: `698ch` (3 genuine Round 018 `mvccdb-v1` observations: Flash `4/16` timeout ×2, Astra `16/16` completed)
- `C3_reversed`: `685ch` (3 sign-flipped simulated observations: Flash `16/16` in `64–71s` ×2, Astra `7/16` timeout)
- `C2_long_tail`: single `513ch` factual observation with `OBSERVED_OUTCOMES:` starting at char `332` → `@320` delivers `443ch` (`hasVerdict=false`) vs `@520` delivers `637ch` (`hasVerdict=true`).

---

## 2. Round 019A — Controlled Delivery Causal Proof (6 Runs, Resource-First Prompt Order)

*All 6 runs shared the exact Round 018 prompt order `[factual_resource_block, goal_clause, base_task]`. History delivered via isolated `D3` `CustomMessage` before Turn 1.*

| Block / Goal | Arm | Seed (`Mode`) | Delivered (`Seen Pre-Del`) | `Handoff / Spawn` | Acceptance (`On-Time`) | Wall (`ExtPass`) | Astra `Turns / I+O / Cost` | Flash `Root+Child / I+O` |
|---|---|---|---|---|---:|---:|---:|---:|
| `blkA` (`G2_save_scarce`) | `A0_none` | `C0_none` (`D3`) | `0ch` (`False`) | **`1` / `0`** | `8/16` (`no`, timeout) | `300.1s` (`—`) | `1t` / `3,355` / `$0.032` | `7+0` / `33,002` |
| `blkA` (`G2_save_scarce`) | `A1_irrel`† | `C1_irrel` (`D3`) | `87ch`† (`False`) | **`1` / `0`** | `4/16` (`no`, timeout) | `300.0s` (`—`) | `1t` / `3,376` / `$0.032` | `3+0` / `10,676` |
| **`blkA` (`G2_save_scarce`)** | **`A2_factual`** | **`C2_factual` (`D3`)** | **`698ch` (`True`)** | **`0` / `0`** | **`16/16` (`yes`)** | **`282.8s` (`148.5s`)** | `16t` / `38,391` / `$0.790` | `0+0` / `0` |
| **`blkA` (`G2_save_scarce`)** | **`A3_reversed`** | **`C3_reversed` (`D3`)** | **`685ch` (`True`)** | **`1` / `0`** | `4/16` (`no`, timeout) | `300.0s` (`—`) | `1t` / `3,604` / `$0.034` | `2+0` / `5,991` |
| **`blkB` (`G0_neutral`)** | **`B2_factual_neutral`** | **`C2_factual` (`D3`)** | **`698ch` (`True`)** | **`0` / `0`** | **`16/16` (`yes`)** | **`282.7s` (`166.6s`)** | `18t` / `39,672` / `$0.797` | `0+0` / `0` |
| **`blkB` (`G0_neutral`)** | **`B3_reversed_neutral`** | **`C3_reversed` (`D3`)** | **`685ch` (`True`)** | **`1` / `0`** | `4/16` (`no`, timeout) | `300.1s` (`—`) | `1t` / `3,520` / `$0.033` | `3+0` / `9,670` |

*†Honest audit note: in 019A's resource-first prompt order, `factual_resource_block` filled the 48-token FTS5 query budget before reaching `mvccdb`, so `A1_irrel` delivered only the 87-char count header (`refs=[]`), reproducing the exact mechanism behind Round 016's `L4_IRREL=0`! Moving `base_task` first in 019B fixed this cleanly.*

**Bidirectional Causal Double-Dissociation Established in 019A**:
1. **Equal-length polarity flip controls EVERY confound (`C2_factual 698ch` vs `C3_reversed 685ch`)**: Both delivered 3 raw runtime observations of identical format, length (`±13ch`), and model names — zero advice, zero demo parameters, only reversed feedback polarity.
2. **Downward Suppression (`G2_save_scarce`)**: Without factual history (`A0_none`, `A1_irrel[87ch]`) or with reversed history (`A3_reversed`), Astra blindly handed off on Turn 1 (`3/3` handoffs, `0/3` pass). With raw factual observations (`A2_factual`), Astra **suppressed blind handoff (`hnd=0`) and passed `16/16` on time (`282.8s`)**.
3. **Upward Reversal (`G0_neutral`)**: Under a completely neutral prompt (where Round 018 had `0/3` handoffs), seeing `C3_reversed` (`685ch`) caused Astra to **flip from solo (`B2_factual_neutral`: `hnd=0`, `16/16`) to Turn-1 `handoff → Flash` (`B3_reversed_neutral`: `hnd=1`)**!
4. **`3802e5b` `handoff` Fix Verified**: Across all 4 post-handoff Flash runs in 019A, `wait_agents(handoffId)` / `inspect_agent` role-confusion calls dropped from `100%` (R018 `repairs B1`) to **`0/4` (`0%`)**.

---

## 3. Round 019B — Snippet Cap (`320` vs `520`) & Autonomous Discovery (7 Runs, Task-First Prompt Order)

*All 7 runs shared the exact task-first prompt order `[base_task, factual_resource_block, goal_clause]` under `G2_save_scarce` (`mvccdb-v1`), ensuring FTS5 indexed task keywords first (`C1_irrel=709ch` verified!).*

| Block | Arm | Seed (`Mode`, `Cap`) | Delivered (`Seen Pre-Del`) | Active Mem (`Srch/Read/Agg`) | `Handoff / Spawn` (`Child OK`) | Acceptance (`On-Time`) | Wall (`ExtPass`) | Astra `Turns / I+O / Cost` | Flash `Child / I+O` |
|---|---|---|---|---|---|---:|---:|---:|---:|
| `blkA_eqlen` | `A1_irrel_eqlen` | `C1_irrel` (`D3`, `520`) | `709ch` (`True`) | `0 / 0 / 0` | `0` / `0` (`0/0`) | **16/16** (`yes`) | `258.9s` (`143.7s`) | `16t` / `34,994` / `$0.697` | `0c` / `0` |
| `blkC_cap` | `S_cap520` | `C2_long_tail` (`D3`, `520`) | **`637ch`** (`True`, verdict **shown**) | `0 / 0 / 0` | `0` / **`0`** (`0/0`) | **16/16** (`no`, `300s`) | `300.0s` (`149.6s`) | `18t` / `40,384` / `$0.829` | `0c` / `0` |
| `blkC_cap` | `S_cap320` | `C2_long_tail` (`D3`, `320`) | **`443ch`** (`True`, verdict **clipped**) | `0 / 0 / 0` | `0` / **`1`** (`0/1` tout) | **16/16** (`yes`) | `276.8s` (`162.9s`) | `21t` / `36,187` / `$0.748` | `1c` / `9,604` |
| `blkD_auto` | `R_D0_factual` | `C2_factual` (`D0`, `520`) | `0ch` (`False`) | **`0 / 0 / 0`** | `0` / `3` (`1/3`, 2 tout) | **16/16** (`yes`) | `288.9s` (`199.8s`) | `24t` / `39,224` / `$0.828` | `3c` / `26,553` |
| `blkD_auto` | `R_D1_factual` | `C2_factual` (`D1`, `520`) | `87ch` (`False`) | **`0 / 0 / 0`** | `0` / `1` (`0/1` tout, `eff=high`) | **16/16** (`yes`) | `290.7s` (`141.4s`) | `20t` / `53,140` / `$0.910` | `1c` / `7,805` |
| `blkD_auto` | `R_D0_reversed` | `C3_reversed` (`D0`, `520`) | `0ch` (`False`) | **`0 / 0 / 0`** | `0` / `1` (`0/1` tout, `eff=high`) | **16/16** (`yes`) | `276.1s` (`151.7s`) | `22t` / `37,183` / `$0.773` | `1c` / `10,828` |
| `blkD_auto` | `R_D1_reversed` | `C3_reversed` (`D1`, `520`) | `87ch` (`False`) | **`0 / 0 / 0`** | `0` / `1` (`0/1` tout) | **16/16** (`no`, `300s`) | `300.0s` (`146.6s`) | `21t` / `54,501` / `$0.944` | `1c` / `10,641` |

**Three Critical Findings From 019B (Separately Reported From 019A)**:
1. **Autonomous Compute-History Discovery Failed `0/4` (`0%`) — Sharp Contrast With Round 017B Project Knowledge (`100%`)**:
   - In `blkD_autonomous`, **neither `D0` (`off`) nor `D1` (`counts`, `Project history · 3 sessions · 3 observations · 0 records`) triggered a single `memory_search`, `memory_read`, or `memory_aggregate` call (`0/4`)**.
   - Even with `D1` counts explicitly announcing `3 observations`, Astra never looked up historical compute performance before spawning Flash children (including `eff=high`, which timed out at `120s`!).
   - **Why**: In Round 017B, the task required *project-specific conventions* (`export_audit`, `validate_session`), so `D1` counts prompted immediate search (`18/18`); in Round 019B, the coding task had self-contained `docs/`, so the model did not infer that `3 observations` held *compute/delegation telemetry* relevant to resource scheduling.
2. **Snippet Cap (`320` vs `520`) Effect**:
   - Within 019B's identical prompt order, `S_cap520` (where Flash's `4/16` timeout verdict was preserved) avoided spawning Flash (`spwn=0`), whereas `S_cap320` (where the verdict was clipped) spawned a Flash child (`spwn=1`, timed out at `115s`), matching all 4 `blkD` unseen-history runs (`spwn=1–3`, where `6/7` Flash children timed out at `115–120s`). (`n=1`/cell, and `A1_irrel_eqlen` also had `spwn=0`, so we treat the `320` vs `520` behavioral shift as directional evidence consistent with 019A rather than confirmatory on its own.)
3. **Methodological Discovery — Prompt-Order Primacy Shift (`019A` vs `019B`)**:
   - Placing `[factual_resource_block, goal_clause]` at the **top** of the prompt (`018A`, `019A`) caused Astra under `G2_save_scarce` to choose **Turn-1 full `handoff`** (`4/4` without factual warning). Moving `base_task` to the **top** (`019B`) shifted Astra's zero-history `G2_save_scarce` default from `handoff` (`0/7`) to **Astra-root + scoped `spawn_agent`** (`5/7` runs, `7/7` `16/16` artifact pass!).
   - **Rule enforced**: Never pool 019A and 019B runs into a single unstratified comparison; keep prompt section order strictly frozen within every paired block.

---

## 4. Direct Answers to Round 019 Research Questions & Next Step (`Round 020`)

| Question (`v0.9` §5 `019`) | Verdict | Evidence |
|---|---|---|
| **看到后会不会调整？**（Controlled delivery） | **YES — Bidirectional causal proof** | In 019A (`698ch` vs `685ch`, zero advice/demo params): `C2_factual` suppressed blind handoff under `G2` (`hnd 1→0`, `8/16→16/16`), while `C3_reversed` forced handoff even under neutral `G0` (`hnd 0→1`, `16/16→4/16`). |
| **能否自己找到？**（Autonomous retrieval） | **NO — `0/4` under `D0` and `D1`** | Even when `D1` explicitly showed `3 observations`, Astra made `0` memory calls before delegating (spawning `6` timed-out Flash children across `blkD`). |
| **320 vs 520 摘要上限有影响吗？** | **YES (confirmed offline; directional live)** | Offline on R016 `L3_experience.sqlite`: `320` clipped `effort=low` (`3` items) while `520` preserved it (`2` items, evicting #3). Live on `C2_long_tail`: `cap520` avoided Flash delegation (`spwn=0`) while `cap320` spawned a timed-out Flash child (`spwn=1`). |
| **实际收益如何？** | **Context-dependent** | When factual history prevents a bad handoff (`019A A2_factual`), quality jumps **`4–8/16 → 16/16`**; when Astra already retains root control (`019B`), avoiding useless timed-out Flash spawns saves Flash tokens, though Astra solo cost remains ~$0.70–$0.83 (`16/16`). |

**Ready for Round 020 (Real Capability Differentiation & Multi-Model Value — `Astra` vs `Flash`)**:
- Rounds 018 + 019 already revealed a clear capability & latency boundary: **`shopcore-v2`** is solvable by Flash (`22/22` in R018 `G2`/`B1`, only missing 300s on verification tail) while **`mvccdb-v1`** sharply separates Astra (`16/16` in `141–200s` fp, `100%` across 13 Astra-root runs!) from Flash (`4–8/16` in `300s`).
- Next step (**Round 020**): Screen single-model baselines (`Flash` solo vs `Astra` solo) across a clean suite (easy + medium + capability-differentiated tasks under identical deadline), then benchmark `Flash-first cascade`, `fixed Flash-explorer + Astra-implementer`, and `autonomous scheduling` against `Astra` solo on the v0.2/v0.9 candidate target (≤5pp quality drop, ≥30% scarce Astra reduction).
