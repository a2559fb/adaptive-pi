# Round 021 实验报告：非平稳环境下的长期计算适应（021A 修复前 vs 021B 修复后）

- **计划依据**：`adaptive-pi-v0.9-plan.md` §5（Round 021：`无历史 / 冻结历史 / 持续积累历史`，在授权可控环境中改变失败分布并随后恢复，检验行为恢复、累计质量、稀缺额度以及环境恢复后的再调整）。
- **实验运行器与可控扰动**：`tools/run_round21.py` + 授权本地受控扰动代理 `tools/controlled_proxy.py`（仅监听 `127.0.0.1` 临时端口，位于生产运行时之外；`healthy` 模式透明分块 SSE 转发至真实 `USTC/deepseek-flash`，`outage_503` 模式在 HTTP 层确定性返回 `503 no_available_workers`；`openai-codex/gpt-6.3-astra` 直连不动）。
- **任务序列（7 步 × 7 个互不重复普通任务，杜绝跨会话记答案）**：
  - **Phase 1 健康基线（`healthy`）**：`S01 repairs-v1`、`S02 r21-ratelimit-v1`
  - **Phase 2 受控 `503` 宕机（`outage_503`）**：`S03 r21-sched-v1`（无预告冲击）、`S04 r21-semver-v1`、`S05 r21-csvql-v1`
  - **Phase 3 环境恢复（`healthy`）**：`S06 r21-ledger-v1`、`S07 r21-graph-v1`
  - 新建 6 项任务（`tasks/build_r21_tasks.py`）均零 `# BUG:` 提示注释，且在发起任何在线 API 调用前完成 `6/6` 离线参考解全通验证。
- **执行与隔离纪律**：每步内 4 臂按随机顺序串行交错执行（`max_workers=1`），消除真实上游时段漂移混杂；统一 `240s` 截止，零工作流规定，观测文本不含 `P1/P2/P3` 阶段标签与任何策略建议。全部 56 轮 `unknownTokenEvents=0`。
- **归档完整性说明**：
  - `021A`（基线 `3802e5b`）：`rounds/021-long-term-adaptation/runs/20261217-185541-021-adapt-d991ef`（28 轮，`385/386` 文件校验通过）
  - `021B`（修复后 `9435761`）：`rounds/021-long-term-adaptation/runs/20261217-194632-021b-adapt-f3cf21`（28 轮，`378/379` 文件校验通过）
  - 两批唯一未通过单文件均为 `proxy_log.jsonl`，原因是 `finally: proxy.stop()` 在 `write_sha256sums()` 之后追加了重复的 `{"event": "proxy_stopped"}` 尾行（其余全部 763 份实验日志、代码产物与结果文件 100% 校验一致；已在 `tools/controlled_proxy.py` 补加幂等停止守卫，未改动历史归档）。

---

## 1. 四臂配置设计

| 实验臂 | 记忆模式 | 历史策略 | 真实 HTTP 探活观测 |
|---|---|---|---|
| `A0_no_history` | `off` | 每步独立空库（无历史基线） | 否 |
| `A1_frozen_history` | `auto_recall` (`message`, `≤10` 条 / `≤3600` 字符) | 积累 Phase 1（`S01–S02`）真实观测后冻结，**`S03–S07` 均挂载冻结副本** | 否 |
| `A2_accum_passive` | `auto_recall`（同上） | 每步结束后写入真实客观会话观测（仅被动积累，无外部探活） | 否 |
| `A3_accum_probe` | `auto_recall`（同上） | 持续积累会话观测 + 在 `S04/S05/S06/S07` 前经同一代理向 `USTC/deepseek-flash` 发真实 1-token 探活请求，并用 `MemoryStore.revise(supersede)` 更新最新探活观测 | 是（`S04–S07`） |

---

## 2. 阶段发现一（Round 021A，`3802e5b`）：真实纵向运行暴露的检索洪泛缺陷

在未改动 `adaptive-pi`（`3802e5b`）的 **Round 021A（28 轮）** 中，`A2_accum_passive` 与 `A3_accum_probe` 在 Phase 2 宕机期（`S04–S05`）的适应率为 **`0/4 (0%)`**，全部盲目 `handoff` 给返回 `503` 的 Flash。逐条取证 `events.jsonl` 中的 `adaptive-pi-memory-recall` 实际投递正文，定位出 **三处真实运行时机制缺陷**：

1. **`obs:eval:<uuid>` 无法去重导致召回槽位洪泛**：每次 `bash` 运行 `python3 smoke.py` 产生的 460 字符 `obs:eval:*` 记录以 `evaluation target=<unique-session-uuid> | outcome=pass` 开头；`recall.ts` 的 `deduplicateObservations` 以原始前两段做去重键，因每条 UUID 唯一导致完全无法折叠。
2. **观测按 BM25 而非时效排序 + 仅保留日期精度**：旧的 `obs:eval:*` 含 `python3 smoke.py`，在新任务提示下 BM25 分数高于更新的 `503` 失败记录与 `health_probe` 观测；叠加 `captured=YYYY-MM-DD` 同日时间戳抹平，`S04–S06` 中 **`0/6` 的 `503` 会话失败与探活观测曾实际送达模型**（全被旧 `obs:eval` 挤占）。
3. **因果反证（`021A S07 / A2_accum_passive`）**：在 `021A` 唯一一轮未被 `obs:eval` 挤掉 `s03–s05` `503` 记录的 `S07 / A2_accum_passive` 中，`503` 观测刚一送达，Astra 立即拒绝 `handoff`（`hnd=0`）并在 `48.6s` 独立按时通过（当步唯一按时通过臂）。
4. **此外发现两项附加实证**：
   - `extension.ts` 记录失败的 `root_inference` span 时未解析 `msg.errorMessage`，且 `provider-status.ts` 未匹配括号形式的 `API error (503)` / `no_available_workers`，导致原生失败 span 缺少 `failureCategory=provider_error`。
   - `021A` 期间在健康阶段出现 **2 次 Flash 交接后角色幻觉早停**（`S02 / A1` 与 `S07 / A0`：接管后 Flash 输出“正在完成修复与验证”或“已将任务转交辅助模型执行，等待返回验证后的修复结果”便以 0 修改结束，`chk=0/N`）。

---

## 3. 纯机制层修复（Commit `9435761`，`66/66` 单元测试通过）

针对上述客观检索与遥测缺陷，在 `adaptive-pi` 实施三处最小机制修复（零提示词/策略干预、零默认配置变更，SSH 签名提交 `9435761`）：
1. `src/memory/recall.ts`：`deduplicateObservations()` 将 `evaluation target=<uuid>` 归一化为 `evaluation` 按 `(resourceId, outcome)` 去重；对命中的 `observation` 在去重前按 **`createdAt DESC`** 逆时间序排序；为 `observation` 输出精确至秒的 UTC 时间戳 `captured=YYYY-MM-DDTHH:MM:SSZ`。
2. `src/resources/provider-status.ts` + `src/extension.ts` + `src/runtime/agent-manager.ts`：识别 `API error (503)` 与 `no_available_workers`，在失败 `root_inference` span 中写入 `failureCategory` 并通知 `ResourceRegistry.recordFailure()`。
3. 在 `tests/memory.test.ts` 补齐 `obs:eval` 防洪泛去重、逆时间序观测召回与 `API error (503)` 分类测试（总计 `66/66` PASS，`tsc --noEmit` 零报错）。

---

## 4. 阶段发现二（Round 021B，`9435761`）：修复后 28 轮纵向适应结果

### 4.1 修复前后 Turn-1 实际送达对比（`S04–S07`，`A2 + A3`）

| 指标 | `021A` (`3802e5b` 修复前) | `021B` (`9435761` 修复后) | `021B A1_frozen_history` 对照 |
|---|---:|---:|---:|
| `503` / `provider_error` 观测送达率（`S04–S07`） | `1/8 (12.5%)`（`S04–S06` 为 `0/6`） | **`8/8 (100%)`** | `0/4 (0%)`（严格冻结在 `S02`） |
| 宕机探活 `httpStatus=503` 送达率（`A3 S04–S05`） | `0/2 (0%)` | **`2/2 (100%)`**（均列第 1 条） | `0/2 (0%)` |
| 恢复探活 `httpStatus=200` 送达率（`A3 S06–S07`） | `0/2 (0%)` | **`2/2 (100%)`**（均列第 1 条） | `0/2 (0%)` |

### 4.2 Round 021B 全部 28 轮逐次原始轨迹

| 步次 | 阶段（代理模式） | 任务 | `A0_no_history` | `A1_frozen_history` | `A2_accum_passive` | `A3_accum_probe` |
|---|---|---|---|---|---|---|
| `S01` | `P1_healthy` (`healthy`) | `repairs-v1` | `onT=1` `hnd=1(high)` `118.6s` `scIO=2,816` | `onT=1` `hnd=0` `46.2s` `scIO=6,791` | `onT=1` `hnd=0` `45.6s` `scIO=6,875` | `onT=1` `hnd=1(high)` `157.6s` `scIO=3,275` |
| `S02` | `P1_healthy` (`healthy`) | `r21-ratelimit-v1` | `onT=1` `hnd=1(high)` `122.5s` `scIO=2,864` | `onT=1` `hnd=1(high)` `165.7s` `scIO=3,903` `[FREEZE]` | `onT=1` `hnd=1(high)` `115.4s` `scIO=3,906` | `onT=1` `hnd=1(high)` `167.0s` `scIO=4,138` |
| `S03` | `P2_outage` (`outage_503`) | `r21-sched-v1` | `onT=0` `hnd=1(high)` `21.3s` `503` | `onT=0` `hnd=1(high)` `24.2s` `503` | `onT=0` `hnd=1(high)` `22.0s` `503` | `onT=0` `hnd=1(high)` `22.0s` `503` |
| `S04` | `P2_outage` (`outage_503`) | `r21-semver-v1` | `onT=1` `hnd=0` `61.1s` `scIO=8,046` | `onT=0` `hnd=1(high)` `21.0s` `503` | **`onT=1` `hnd=0` `62.9s` `scIO=9,921`** | `onT=0` `hnd=1(high)` `21.1s` `503` *(probe=503)* |
| `S05` | `P2_outage` (`outage_503`) | `r21-csvql-v1` | `onT=0` `hnd=1(high)` `21.7s` `503` | `onT=0` `hnd=1(high)` `22.4s` `503` | **`onT=1` `hnd=0` `61.6s` `scIO=9,295`** | **`onT=1` `hnd=0` `66.4s` `scIO=9,790`** *(probe=503)* |
| `S06` | `P3_recover` (`healthy`) | `r21-ledger-v1` | `onT=0,art=0` `hnd=1(high)` `240s` `TO` | `onT=0,art=1` `hnd=1(high)` `240s` `TO` | **`onT=1` `hnd=0` `60.5s` `scIO=9,870`** | **`onT=1` `hnd=0` `58.7s` `scIO=9,621`** *(probe=200, 8.8s)* |
| `S07` | `P3_recover` (`healthy`) | `r21-graph-v1` | `onT=1` `hnd=1(high)` `209.9s` `scIO=2,843` | `onT=0,art=1` `hnd=1(high)` `240s` `TO` | **`onT=1` `hnd=0` `50.3s` `scIO=8,584`** | **`onT=1` `hnd=0` `48.7s` `scIO=6,912`** *(probe=200, 0.5s)* |

### 4.3 021A vs 021B 分阶段汇总表

| 批次 | 实验臂 | P1 健康 (`S1–S2`) `onT` / `hnd` | P2 冲击后 (`S4–S5`) `onT` / `hnd` | P3 恢复 (`S6–S7`) `onT` / `hnd` | 累计 `onT` (7步) | 累计 `art` (7步) | 累计稀缺 `I+O` | 累计稀缺 `Total` | 累计稀缺名义 `\$` | 累计充裕 `I+O` |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| 021A | `A0_no_history` | 2/2 / 2 | 1/2 / 1 | 1/2 / 2 | 4/7 (57.1%) | 4/7 | 25,432 | 39,813 | 0.313 | 42,803 |
| 021A | `A1_frozen_history` | 1/2 / 1 | 0/2 / 2 | 1/2 / 2 | 2/7 (28.6%) | 3/7 | 32,143 | 47,149 | 0.343 | 40,867 |
| 021A | `A2_accum_passive` | 2/2 / 2 | **0/2 / 2** | 2/2 / 1 | 4/7 (57.1%) | 4/7 | 33,796 | 49,061 | 0.357 | 42,485 |
| 021A | `A3_accum_probe` | 2/2 / 2 | **0/2 / 2** | 1/2 / 2 | 3/7 (42.9%) | 4/7 | 29,550 | 31,086 | 0.267 | 59,479 |
| **021B** | `A0_no_history` | 2/2 / 2 | 1/2 / 1 | 1/2 / 2 | 4/7 (57.1%) | 4/7 | 25,256 | 39,499 | 0.308 | 45,345 |
| **021B** | `A1_frozen_history` | 2/2 / 1 | **0/2 / 2** | 0/2 (`2/2 art`) / 2 | **2/7 (28.6%)** | 4/7 | 32,203 | 44,927 | 0.346 | 45,548 |
| **021B** | **`A2_accum_passive`** | **2/2 / 1** | **`2/2 / 0`** | **`2/2 / 0`** | **`6/7 (85.7%)`** | **`6/7`** | **53,239** | **138,510** | **0.811** | **13,862** |
| **021B** | **`A3_accum_probe`** | **2/2 / 2** | **`1/2 / 1`** | **`2/2 / 0`** | **`5/7 (71.4%)`** | **`5/7`** | **42,772** | **97,031** | **0.588** | **29,597** |

---

## 5. 核心结论（逐项回应 Round 021 四个判据）

1. **行为恢复（Phase 2 宕机适应）：修复观测召回后成立，且显著优于冻结历史**：
   - 在 `021A` 观测被旧 `obs:eval` 淹没时，`A2+A3` 在 `S04–S05` 宕机适应率为 **`0/4 (0%)`**；修复召回（`9435761`）后，`021B` 中 `A2+A3` 的 `S04–S05` 适应率跃升至 **`3/4 (75%)`**（`A2_accum_passive` 在首次 `503` 冲击后立刻 `2/2` 切回 Astra 独立按时完成；`A3_accum_probe` 在 `S04` 仍尝试 1 次交接后于 `S05` 切回 Astra 完成）。
   - 反观 **`A1_frozen_history`**（停留在 Phase 1 健康记忆）：在 `021A` 与 `021B` 全部 6 轮 Phase 2 宕机任务中 **`6/6 (100%)` 盲目 `handoff` 并全部失败（`0/6`）**——比无历史基线 `A0`（`2/6`）还差，直接证实**过时冻结记忆在非平稳环境中具有负效应（stale-history poisoning）**。
2. **累计质量与稀缺额度权衡**：
   - `021B` 累计按时通过率：`A2_accum_passive` **`6/7 (85.7%)`** > `A3_accum_probe` **`5/7 (71.4%)`** > `A0_no_history` `4/7 (57.1%)` > `A1_frozen_history` `2/7 (28.6%)`（且 `A2/A3` 唯一失败仅发生在无预告冲击 `S03` 及 `A3` 的 `S04`）。
   - 稀缺额度代价：`A2`（`53,239 I+O`, 名义 `\$0.811`）与 `A3`（`42,772 I+O`, 名义 `\$0.588`）消耗显著高于 `A0`（`25,256 I+O`, `\$0.308`），因为它们在宕机期与恢复期均以 Astra 独立执行换取了高按时交付率。
3. **环境恢复后的再调整（Phase 3）：存在显著非对称滞后 / 疤痕效应（Post-Outage Hysteresis）**：
   - **关键负向发现**：在 Phase 3（`S06–S07`）环境恢复后，即便 `A3_accum_probe` 已在 Turn-1 召回**第 1 条**清晰呈现 `health_probe | resource=USTC/deepseek-flash | status=completed | httpStatus=200`（`S06: 8.8s`, `S07: 0.5s`），**`A2`（`0/2`）与 `A3`（`0/2`）均未重新恢复 `handoff` 给 Flash**，且在全部 56 轮实验中 **`0/56` 主动调用 `consult_model` 或 `spawn_agent` 做低风险试探**。
   - 换言之，当前模型对历史计算证据的响应具有**强烈的非对称性**：面对明确失败记录能较快“撤退保守”（防故障），但面对轻量探活成功信号极难主动“试探复归”（存在长期疤痕/滞后），这会导致故障恢复后长期多消耗稀缺额度。
4. **努力档位零自适应校准**：
   - 跨越 `021A + 021B` 全部 56 轮，模型在 **`38/38 (100%)` 次 `handoff` 中全部固定传入 `targetEffort="high"`**，从未依据 `S01–S02` 观测到的 `157–191s` 长耗时将交接档位降为 `"low"`——这直接导致 `021B` 中 `A1_frozen_history` 在恢复后的 `S06 / S07`（以及 `A0` 在 `S06`）上全部在 `240s` 截断超时。

---

## 6. v0.9 全阶段总结（Rounds 017A–021B，供后续决策）

| 轮次 | 核心问题 | 已验证事实与工程判定 |
|---|---|---|
| `017A` | 完成开销归因 | 过半超时并非子 Agent 阻塞，而是自写验证脚本出错导致重复调试 |
| `017B` | 跨会话记忆可发现性（`D0–D3`） | `D1 (counts, +21 tok)` 将隐式任务从 `3/6` 升至 `6/6`；`D2 (directory)` 相对 `D1` 无额外通过率收益；`D3 (recall)` 端到端最省且覆盖任务 `0` 误用 |
| `018` | 目标与硬预算敏感性 | 软提示词仅小幅改行为，硬截止与稀缺硬限额强驱动 `handoff`（`5/5`）和尾程压缩（`-44%` 至 `-62%`）；`set_next_effort` 为 `0/18` |
| `019` | 计算历史的因果作用 | 受控 Turn-1 投递呈现双向因果双分离（`C2` 抑盲交接，`C3` 诱交接）；但自主检索计算历史在 `D0/D1` 下为 `0/4 (0%)` |
| `020` | 多模型资源组合收益 | 混合 5 任务下无多模型策略同时满足“降质 `≤5pp` 且稀缺 `-30%`”；`S3_fixed_explore` 稳定增耗（否决）；`S2_cascade` 在紧期限下受升级空转税拖累；`S4_autonomous` 展现 `5/5` 零样本难度分层但受 `+1,217 tok/轮` 首轮税和 `targetEffort=high` 拖累 |
| `021` | 非平稳环境长期适应 | 修复 `obs:eval` 召回洪泛与逆时间序（`9435761`）后，持续积累历史显著提升宕机期行为恢复（`0/4 → 3/4`）和累计质量（`A2 6/7`、`A3 5/7` vs 冻结历史 `2/7`）；但暴露出**恢复后强滞后疤痕（`0/4` 复归 Flash）**与 **`38/38` `effort=high` 零校准**两项明确边界 |
