# 研究结论索引

这里按问题查证据，不重写按时间封存的报告。运行默认与发布条件以 [DESIGN](../DESIGN.md) 为准，批次状态见 [v1.3 进度](./v1.3-progress.md)，清单与逐格记录见[脱敏档案](../experiments/README.md)。下列判断不是模型指令，也不是在线执行授权。

## A · 环境变化后，行动者能看到什么？

| 命题与证据 | 限制、决策与重开条件 |
|---|---|
| **留存与发现是不同问题。** [013](../experiments/data/v0.9/013-memory-acquisition.csv) 被动索引 J2 按时 5/6，自动召回 J3 产物 6/6 但按时 2/6。[017B](../experiments/reports/v0.9-summary-report.md) 的轻量提示在部分隐式任务有效。 | [027](../experiments/reports/v1.0-independent-review.md) 无项目历史时出现重复空检和遥测干扰。Journal、披露、自动召回仍需显式开启。新对照应同时纳入无历史任务和隐私成本。 |
| **明确修订后，持续呈现比一次送达更可靠。** [036](../experiments/reports/036.md) 只验证宿主回执；[037](../experiments/reports/037.md)、[037-K](../experiments/reports/037-K.md) 一次送达不稳定。[041](../experiments/reports/041.md) 持续原位新旧值两模型各 4/4；[044](../experiments/reports/044.md) Astra 两种持续方案各 4/4。[045](../experiments/reports/045.md)、[反序 B1](../experiments/reports/045-B-b1.md)、[B2](../experiments/reports/045-B-b2.md) 反复挽回同三题。 | 真实读取前缀不等于自然发生的修订。位置、消息角色有混杂；重复母本不能扩大独立样本。041 可选，M2 仅手动研究。需新项目的自然发生率、稳定对照、撤权、冲突、压缩后恢复与返工成本。见下方渠道勘误。 |
| **记录验证事实值得保留，主动展示未必有益。** [025](../experiments/data/v1.0-pilot/025-verify/results.csv) Astra 从 K1 2/4 到 K2 4/4；[030](../experiments/data/v1.0-pilot/030-flash-k2/results.csv) Flash 按时从 4/8 到 3/8。 | 模型与任务族不同。K1 静默记录，K2 不默认展示；重开需跨任务族核对检查范围、呈现机会、首次通过后的额外耗时。 |

### 045-B2 渠道勘误与 B3 成本边界

[B2 逐格记录](../experiments/data/v1.3/045-B2/summary.json) 中 `actual_outbound_research_update_new_value` 实际记录的是**发过研究更新**。它未检查 `current.value`，不能证明研究消息包含新值。按[投影契约](../src/adapters/memory-study.ts)，M6/M7 删除值，只发修订线索；两臂各 6 个变更格的旧标记均为真。以下勘误优先于原报告的渠道描述，不回写原始行。

| 臂 | 研究更新（条） | 其中含 `current.value`（条） | 主动读到新版 / 出站含新版读取（变更格，各 /6） | 首次按时 | 首次 I+O | 含一次必要补救 I+O |
|---|---:|---:|---:|---:|---:|---:|
| M0 无研究更新 | 0 | 0 | 3 / 3 | 5/8 | 4,058 | 7,899 |
| M2 持续完整更新 | 25 | 25 | 5 / 5 | 8/8 | 6,437 | 6,437 |
| M5 完整更新、正文可见暂停 | 8 | 8 | 5 / 5 | 8/8 | 5,539 | 5,539 |
| M6 持续版本线索 | 33 | 0 | 6 / 6 | 8/8 | 8,332 | 8,332 |
| M7 版本线索、正文可见暂停 | 10 | 0 | 6 / 6 | 8/8 | 8,343 | 8,343 |

- **可复核范围。** 表中消息字段数由本次对 40 格、172 条私有 `wire.jsonl` 记录的离线核对得到，计数与契约一致；只核对已匹配请求中修订 ID 与字段是否存在，不证明模型理解。主动读取和读取出站两列取自归档的 `online_current_version_read` 与 `actual_outbound_current_read_new_value`，排除两个稳定对照。研究更新与主动读取可同时发生。045 的 M0 仍有检索和重读能力，不是早期关闭记忆工具的 M0。
- **不改判。** M5 比 M2 省 13.95%，但比 M0 首次多 36.50%，超过 20% 成本上限。差额 898 中有 682 来自没有暂停的 `structured_1`，不能把全部节省归因于暂停。[B3 补救](../experiments/reports/045-B-b3.md) 用独立预算救回 M0 三格（[3 条记录](../experiments/data/v1.3/045-B3/summary.json)，15 请求、3,841 I+O、51.706 秒），不抹去首次失败。计入补救 M5 相对 M0 省 29.88%，再各计入共同前缀 19,879 后只省 8.50%。这是同一 Astra 模型的路径比较，不是 Flash 替代 GPT 的节省率。

在仓库根执行；两种方式都只输出汇总，不启动模型或写入归档：

```bash
# 仅脱敏数据：按契约推算 expected_updates_with_value，实测 wire_updates_with_value 为 null
python3 -B tools/audit_045b.py
# 可选：有权访问私有记录时，额外逐请求核对字段、修订和发送计数
python3 -B tools/audit_045b.py --cells ../adaptive-pi-experiments/rounds/v1.3/045-B2/cells
```

## B · 此刻增加计算值得吗？

| 命题与证据 | 限制、决策与重开条件 |
|---|---|
| **已知任务能独立完成，不代表遇到难题会求助。** [028](../experiments/data/v1.0-pilot/028-entry/results.csv) Flash 单跑与可升级均 5/5；[031](../experiments/data/v1.0-pilot/031-unseen-escalation/results.csv) 未见任务各 1/3，困难题升级 0/2，Astra 从头 3/3。 | [032-A](../experiments/reports/032-A.md) 不能还原逐轮载荷；[032-B0](../experiments/reports/032-B0.md) 止于替代基线。没有同一时点接手的反事实，不设自动升级阈值。047 暂缓；重开须冻结前缀、权限、剩余时间与分支隔离。 |
| **失败回切能处理指定服务故障。** [023](../experiments/data/v1.0-pilot/023-live/results.csv) 注入 503 后 4/4 恢复并按时通过；[030](../experiments/reports/v1.0.1-review-followup.md) 修正控制身份后有效接管 4/4。 | 正常停止但产物错误未必触发回切。保留事务交接，不把服务恢复当质量兜底。需要正常交付失败与回切后剩余预算的独立对照。 |
| **固定扩员、串行复核、分帧尚无通用净收益。** [同伴](../experiments/reports/032-W-pilot-02.md) 四组各 2/4；[042](../experiments/reports/042.md) 复核 6 次触发中 5 次超时；[043](../experiments/reports/043.md) 三个完整配对中 Kimi 根省 22.33%，含 Flash 合计多约 27.6%。 | [复算与缺失项](../experiments/reports/v1.3-errata.md) 优先；不把 Kimi 外推到 GPT。保持 STOP。046/048 暂缓；先验证版本关联能否减少重读、离线审查能否找到可复现缺陷，再谈交付链路。 |

## v1.4 阶段诊断

- [D0 离线核账与自然采集](./v1.4-progress.md)：旧档案 `028/031/045-B2/B3` 全部核对通过；合成样例四口径与缺失区间通过。当前自然会话元数据中没有纯 Astra low 主队列任务（26 个会话中 0 个主队列），按预登记规则返回 **`HOLD_DATA`**，不据此选线。
- [047-D 在线诊断](../experiments/reports/v1.4-047-D.md)：用户在 2026-12-21 明确授权在线额度后执行 6 任务诊断，2 个任务（u03、u02）形成 60–90 秒持久改动切点，两路径均按时通过且切点产物已通过；无挽救、无反向损害，触发配对 2 < 4，裁决 **`HOLD_COVERAGE`**。全路径强模型比例差仅作诊断（22.47%），Flash 非缓存 21,262 单列，不构成发布门槛或默认变更。自然主队列补足仍需按固定周期重开，046/047/048 的规模化确认暂缓。

## v1.4.2 首请求与证据有效性离线复盘

- [v1.4.2 报告](../experiments/reports/v1.4.2-offline-review.md) 与 [decision](../experiments/data/v1.4.2/decision.json)：047-D 首请求差额 11,195 分解为输入 10,748、输出 447、cache_write 0，后续差额 −434；实际出站字节/tokenizer/缓存重置归因保持 unknown。workqueue 公开 check pass，但 suite 全绿和失败出站反馈为 unknown，隔离验收仅旁表。046-E 研究适配 10/10 + 3 回归通过；047-H H1/H2 初始缩减 14.55%/17.75%，R1 净缩减未达门槛。被动归约器与默认关闭缓冲已实现，前瞻周期未启动，经济性仍 `HOLD_DATA`。

## v1.4.1 门禁勘误与复盘

- [v1.4.1 报告](../experiments/reports/v1.4.1-047-D-audit.md) 与 [唯一决定](../experiments/data/v1.4.1/decision/decision.json)：归档采集固定 `source=archive`，未就绪/无 coverage/来源未冻结均返回 `HOLD_DATA`；精确阈值、项目区间和缺失派生字段已验证。u03/u02 后缀 A 强 I+O 5,416/5,085、D-F Flash 9,999/11,263；两切点产物原已通过，不构成未完成实现的挽救。`new_multimodule_2` 公开全绿后交付但隐藏 `LeaseError`，记录为公开覆盖不足反例。前瞻主队列仍未就绪，生产默认与 D2 继续冻结。

## C · 模型能否依据反馈修正选择？

[019–021](../experiments/reports/v0.9-summary-report.md) 显示历史能改变选择，也会放大过时判断。019A 两组对照的测试数分别从 8/16 到 16/16、从 16/16 到 4/16；021B 累积历史组在服务恢复后重新使用 Flash 为 0/4。交接与故障计数以 [022 勘误](../experiments/reports/022-errata-and-reconciliation.md) 为准。这支持保留可追溯观测、可重算统计和可修订假设，不支持把旧策略固化成指令。

重开需要区分「获准访问 → 进入载荷 → 实际读取 → 改变行动 → 改善交付」，同时覆盖故障和恢复。未尝试路线缺少反事实，不能从单条成功轨迹推断最优策略。

## 更新规则

- 新条目写清命题、证据与反例、适用范围、当前决策和什么结果能改变决策。保留旧报告，冲突数字另列勘误；[历版进度](./v1.1-progress.md) → [v1.2](./v1.2-progress.md) → [v1.3](./v1.3-progress.md) 按各自时间点解释。
- 首次产物、首次按时、补救后通过分列。物理账按实际请求去重，独立路径各计所需前缀、重试和返工；缺失不补零。按同一任务组合汇总强模型 I+O，另列团队总量、缓存、价格、等待和困难子集。
- [发布门槛](./v1.3-plan.md) 仍要求独立未见确认集上强模型节省下界 ≥30%、产物与按时通过率差下界均 ≥−5 个百分点、零权限及控制权事故。局部候选门槛不替代发布条件。

## v1.4.3 真实宿主接入与资源账

- [v1.4.3 报告](../experiments/reports/v1.4.3-host-and-observer.md) 与 [decision](../experiments/data/v1.4.3/decision.json)：默认关闭的 Pi 宿主观察适配器把真实 F/A/M 场景事件经脱敏后送入归约器；开关观察器出站请求与产物一致，30 对交替回放零差异，无原始内容泄漏。归约按 strong/Flash/other 非缓存 I+O 分桶，正式 coverage 需冻结登记册与非空 ledger，非主队列/协议偏离/缺证检查不触发 FINISH。
- F 纯 Flash 三段 36 I+O：strong 0、非主队列，正式与测试登记均 `HOLD_DATA`；A 合规 Astra 60 I+O 且 `gaps=[]` 仅作单任务边界，本地模拟来源 `mock` 仍 `HOLD_DATA`；独立 test-only 矩阵中 20 条合规 Astra low 可计算 `FINISH`，20 条 Flash/高努力/混合均被拒，撤掉冻结凭据或伪造 coverage 即 HOLD；M 混合 24 I+O 记 `model_deviation`。047-H 有限修正 H1 unique 14.55%、H2 unique 13.11%，仍未达 15%，不提名机制候选。经济性维持 `HOLD_DATA`，下一步为在现场参与者可用时启动有限观察周期。

## v1.4.3.1 现场准入修复

- [修复报告](../experiments/reports/v1.4.3.1-repair-review.md) 与 [decision](../experiments/data/v1.4.3.1/decision.json)：正式入口只接受独立冻结批次目录验证（自报 coverage 拒绝、事故优先 STOP、test-only 产物明确隔离且生产拒绝）；归约器 `v1431-reducer-1` 以当前版本重算检查有效性、锁定首次终态/失败、记录 effort 偏离/序号空洞/批次不确定，并禁止旧推断边界进入正式裁决；旧 A 轨迹全部 quiet boundary 设 `reserved=1` 后 12 FINISH I+O 归零。
- 真实 Pi 宿主新增独立多任务/取消、工具产生请求关联、失败分类/CF 三态、项目白名单、项目隔离脱敏、关闭回执与丢失统计；F/A/M/S 场景闭环，30 对交替回放零出站差异、零丢失，小缓冲故障被检测且 close 标不完整。工程状态细分 `basic_host_loop/field_ready/formal_gate_verified=pass`、`field_started=not_started`；现场周期等待用户本地启用，经济性仍 `HOLD_DATA`。

## v1.4.3.2 验收可失败性与运行封存

- [修复报告](../experiments/reports/v1.4.3.2-acceptance-repair.md) 与 [decision](../experiments/data/v1.4.3.2/decision.json)：验收改为证据驱动纯函数，缺件 blocked、矛盾/失败 fail、缺基线 `not_run`，11 个负例变体全部按预期拒绝；首检快照与唯一批次边界锁定，后续成功/失败不能改写候选与恢复状态；旧 A 轨迹 quiet boundary 全设 `reserved=1` 后 12 FINISH I+O 归零。
- 观察器按周期目录独立运行文件与原子回执，旧单文件路径独占防串写；两进程并发/重启汇总幂等/崩溃未封存/撤权隔离通过。宿主所有普通回调统一核验活动任务+项目+根路径+白名单，禁止回退已结束任务，越界路径读取前拒绝。结果：`basic_host_loop=pass`、`field_ready=pass`、`formal_gate_verified=not_verified`、`field_started=not_started`；经济性维持 `HOLD_DATA`。

## v1.5 日常开发、现场观察与研发反馈

- [v1.5 报告](../experiments/reports/v1.5-daily-runtime-field.md) 与 [decision](../experiments/data/v1.5/decision.json)：Phase A 完成外置 XDG 路径/迁移预检、只读诊断命令、4,096/8MiB 观察队列自动刷盘（10,000 事件正常负载零丢失、超速故障可见且不完整）、SQLite busy_timeout 50ms 与被动索引有界重试、结构化检查命令分类、冻结声明检查、工作区成本记录，以及周期模板/20 任务/168 小时/分层汇总/反馈撤回与报表。
- 验收：v1.5 脚本 34/34（基线复现 34/34），admission 13/13，旧回归 126/126，9 个反例变体全部按预期失败/阻断；30 对 F on/off 回放零差异（中位差值 3.99ms / 最近秩 p95 6.78ms）。当前 `daily_runtime_ready=pass`、`field_capture_ready=pass`、`feedback_ready=pass`、`formal_gate_verified=not_verified`、`field_started=not_started`；经济性维持 `HOLD_DATA`。

## v1.5.1 日常集成与现场准入

- [v1.5.1 报告](../experiments/reports/v1.5.1-integration-review.md) 与 [decision](../experiments/data/v1.5.1/decision.json)：独立 `control.sqlite` 控制周期/登记/run 绑定/反馈/任务组；prepare 不计时，start 经 preparing→原子 manifest→active；20 接单与 draining 同事务、21st 业务继续不登记、双进程最后名额仅一次提交；真实 Pi 扩展完成 prepare→任务→report→feedback good→undo→seal→后续业务继续。
- 独立 `v151_cycle.py` 强制 `enrolled=verified+partial+missing+quarantined_enrolled`，关键样例 20=18+1+1；加入未登记完整 run 报告 orphan=1 且阻断发布；快照篡改/缺件/非法时区非零退出；纯 Flash 不生成 Astra 节省率。
- 不安全 daily 路径真实零写入、isolated 自动拒绝；验证 identity 通过宿主回执共享避免重复扫描。结果：`daily_runtime_ready/field_capture_ready/feedback_ready/release_candidate=pass`，`formal_gate_verified=not_verified`，`field_started=not_started`，经济性维持 `HOLD_DATA`。

- v1.5.1 复审修复：封存权限按采集者 owner/generation、项目/根与周期状态分级（同项目第二终端 active/draining 拒绝、stopped/expired 允许、sealing 需旧 owner 已结束、异项目一律拒绝）；关闭收据摘要缺失归 partial、不匹配归 quarantined、文件缺失归 partial/missing；封存前复核 manifest，异常进入 quarantined 并暴露 `report_ready=false`，不再出现 sealed 但不可报告。

## v1.5.2 首次端到端真实项目现场实测（Kimi K3.1 Pro + DeepSeek-Flash）

- [进度](./v1.5.2-progress.md) 与[脱敏实测报告](../experiments/reports/v1.5.2-field-trial-taskgraph.md)：以零依赖纯 `std` Rust 项目 `taskgraph`（`M01–M20`，13,247 行，177 测试及 `Q1–Q10` 全绿）完成 3 个已封存现场周期，共 **28/28 `verified`**（Cycle 3 主批 16/16、`strong_io=2,698,764`、`flash_io=64,149`、有效绿灯 `154/154`、反馈覆盖 `100%`），零 `partial`/`missing`/`quarantined`/`orphan`。
- **关键实证结论**：① `spawn_agent` 0/5 成功（3 次因模型将 `limits.maxTokens` 误作单轮输出上限触顶中止，1 次 120s 超时，1 次 `wait_agents(timeoutMs=1000)` 短轮询误取消）；② 项目级 `enabledModels` 收缩模型池后消除了跨池误调并出现 2 次对 `ustc/deepseek-flash` 的主动评审委派；③ 后台被动沉淀 `1,037` 条观察与 `217` 条评测，但跨会话主动记忆查询为 **0 次**；④ Cycle 3 中 `first_failure_observed_yes=8/16`（50%），`finish` 仅 1/16（`io=4,318`），主工作负载在失败后排查修复而非首绿后空转。
- **工程修复（`f2cf6e9` → `f6a4591`）**：已修复外置声明式检查、`/adaptive tasks`、Rust `target/` 忽略与摘要、`agent.maxTokens`/`maxRequests` 诊断与 60% 软收尾、短 `wait_agents` `waitHint` 以及 `v142_reduce.py` 基线绿灯遮蔽改后绿灯边界（Node `284/284`、Python `82/82`、基线 SHA-256 锁定未动）。因属单项目 `descriptive_only` 非 Astra 实测，经济性维持 **`HOLD_DATA`**、`formal_gate_verified=not_verified`、`production_default_change=false`。

### v1.5.2 后续：自主委派、三臂收益与离线记忆形成预实验

- [脱敏报告](../experiments/reports/v1.5.2-delegation-and-memory-pilots.md) 与 [结构化数据](../experiments/data/v1.5.2/)：完成 Phase N 53 会话对账（`exposure_unknown` 选择偏差单列）、Phase R **6/6**（`K+F vs K+A` 强模型 I+O `−63.28%`，非独立基线）、Phase D（`INCOMPLETE / EXPLORATORY`，3/4 严格有效 `a=b=c=0, d=3`）、**`V0/V1/V2` 12/12 全过**（`V2` 较 `V0` 省强模型 I+O **`30.95%`**、较 `V1` **`22.05%`**，去一法均 `≥19.8%`；`V1` 自主 `0/4`；定位默认 `defaultTimeoutMs: 120_000` 引发 `4/4` 首次超时与 `76.7%` Flash 重试税），以及 15 项历史事实记忆审计（`formation_gap=12/15`、`retrieval_gap=0/15`）与离线 `F0/F1/F2`（`3/15 → 11/15 [0 LLM] / 8/15 hit@5, 9/15 hit@10 [Flash]`）。
- `c7c88e1` 修复 `agent.maxTokens` 在 `unknownUsageRequests` 场景下的误导性 `>= limit` 报错（Node **`285/285`**、Python **`82/82`**）。研究优先级收敛至 **Capability / Observability / Policy**：优先补强默认值/成本可观测性与零/低成本记忆形成，维持 **`HOLD_DATA`** 与 `production_default_change=false`。

## v1.6 阶段：委派范围控制、离线会话历史管线与 `C2` 三臂验证

- [进度](./v1.6-progress.md)、[脱敏报告](../experiments/reports/v1.6-delegation-scope-and-session-history.md)、[数据](../experiments/data/v1.6/) 与[离线历史管线](../experiments/v1.6/history/)：`P0/C1/M1/M1-J/M1-R/M1-T` 均为 `0` Astra，`M1-F = skipped`（S1 §8.3 无远程上传授权），`C2`（12 次 Astra 根运行）消耗 **`373,269`** strong I+O。
- **P0 & C1（范围主导超时）**：P0 对账 7 个子代理全量一致（`120,002–120,011 ms` 证明定时器未提前触发，mock `6/6`）；C1 12 次 Flash 只读运行（`reconstructed`）显示收缩范围 `N` 将 `120s` 可用交付从 `0/3` 升至 **`3/3`**、I+O **`-55.03%`**、墙钟 **`-69.01%`**，而宽范围翻倍至 `240s` 仍 **`0/3`**（I+O `+28.54%`）。`C2` 锁定 `N` + `defaultTimeoutMs: 120_000`。
- **`C2` 三臂委派分解（`STOP_C2_DO_NOT_PROCEED_TO_C3`）**：跨 2 项目（`P=taskgraph`、`Q=PC`）× 4 新题 × 3 臂（`12/12` 通过、**4/4 Flash 子代理一次完成零超时**）；但 `C2-V2`（`136,949 + 88,547 Flash` / `715.62s`）在 **4/4** 题上均劣于 `C2-V3`（`116,001` / `474.99s`，**`+18.06%`**，LOO `-20.46% .. -13.56%`）与 `C2-V1`（`120,319` / `467.72s`，`+13.82%`），仅窄分解 `V3 vs V1` 省 `3.59%`。[v1.9 归因复核](../experiments/reports/v1.9-c2-read-cost.md)：父端仍广泛读取单干时涉及的区间（`U2` 在等待前已读完），但不是同一运行内反复读同一段，亦无子端逐行对照。**停止 `C3 / C4`**。
- **M1 / S1 `M1-J`（零 LLM 多源会话历史）**：旧 15 项 `F0 3/15 → F1 14/15 (15/15@10)`，原公开新 12 项数字 `F0 0/12 → F1 10/12 (26/36) / F2 9/12 (26/36) / F12 10/12 (28/36)`（**勘误：实为 adaptive-pi 10 题空库基线 + taskgraph 2 题，并非 taskgraph 单仓 10/12；见 [v1.8 M1 分项目勘误](../experiments/data/v1.8/m1-new12-project-erratum.json)**）；三项目（`PA/PB/PC`）`M1-J`（156 次盲评，`model_requests = 0`）中 `J` 仅占 `G` 体积 **`5.80%`**（`468.2 KB`），`Q3` 从 `FG 5/12` 升至 **`FGJ 8/12 (+3/12)`**，但 `X03-Q3` 出现 `stale_only=1, harmful=1`（触发 S1 §7.1 规则 1，`M2 / M3` 暂缓）。`experiments/v1.6/history/` 验收 **`13/13 pass`**。
- **S1 `M1-R` & `M1-T`（零 LLM 消融）**：`M1-R`（`session_first_rep`）使正例支持 `26/36 → 22/36 (-4)` 且未救回 `X03-Q3`/`D01-Q3`，**拒绝并保持 `rerank: "none"`**；`M1-T` 有界回读零失败（`39/39`），修复 `presentation` 截断（`T0 26/36 → T1 27/36 → T2/Oracle 28/36`），但不解决 `ranking`/`matching` 缺口。维持 **`HOLD_DATA`**、`formal_gate_verified=not_verified`、`production_default_change=false`、`d2_release=false`、`047-CF=off`。

## v1.10：环境访问、授权与交付（I14 至 I18、K1 至 K3 含 Kimi 实测）

- **[ENV-K7C 不传旧明细仍能正确交付吗？](../experiments/reports/v1.10-env-k7c-bounds.md)**（[登记](./v1.10-env-k7c-plan.md) · [变体](../experiments/v1.10/k7c-cases.json) · [数据](../experiments/data/v1.10/k7c.json)）：仅离线。固定程序首交 16/16，五项汇总可以不传旧明细，最大值仍需明细。最低旧明细 3,392→250 字节，完整请求体只少 6.92%；四项跨表查询拆轮后反而更重。不推断模型行为，不改变 K7 中断结论。

- **[ENV-K7 旧文件参与本机计算](../experiments/reports/v1.10-env-k7-interrupted.md)**（[登记](./v1.10-env-k7-plan.md) · [预演](../experiments/data/v1.10/k7-preflight.json) · [中断](../experiments/data/v1.10/k7-live.json)）：完整补丁与额外挂载已恢复 CSV。8/8 合成旧工作精确恢复。首笔 Kimi 尝试 SDK 报错，没有 HTTP 或有效用量记录，独立核对一个未完成目录，无交付。**HOLD_INCOMPLETE**，不补跑，不能比较两侧。

- **[ENV-K6 跨进程引用与批量捕获](../experiments/reports/v1.10-env-k6-continuity.md)**（[登记](./v1.10-env-k6-plan.md) · [夹具](../experiments/v1.10/k6-cases.json) · [数据](../experiments/data/v1.10/k6.json)）：重启后原生、去前缀、受权工作绑定分别整次交付 **4/16、4/16、16/16**。已知路径全部可读；只看持久行无法还原提供者限制。另测 64 个新增文件，批量捕获 Git 进程 67→6，单新增则 4→6。仅推进兼容性与规模验证，零真实模型请求。
- **[ENV-K5 原生宿主捕获和交接](../experiments/reports/v1.10-env-k5-host.md)**（[登记](./v1.10-env-k5-plan.md) · [脚本](../experiments/v1.10/k5-cases.json) · [数据](../experiments/data/v1.10/k5.json)）：两布局下，磁盘和换根读回两通道精确恢复均 **2/16→16/16**，其中取消及超时前写入 **0/4→4/4**。主捕获 Git 进程 40→66。只读子端收到的原证据不展开，内部 ID 仅在原根展开，已知路径两时点均可读。只支持扩大兼容性验证，未改生产，无真实模型请求。
- **[ENV-K4 隔离任务结束后的文件恢复](../experiments/reports/v1.10-env-k4-recovery.md)**（[登记](./v1.10-env-k4-plan.md) · [脚本](../experiments/v1.10/k4-cases.json) · [数据](../experiments/data/v1.10/k4.json)）：新根端按已知地址读回 **16/16** 份补丁，原基线精确恢复仅 **1/16**。一例 Git 应用成功却缺两个新文件。只补末尾 LF 精确恢复 3/16；清理前旁路逐文件生成 Git 差异 16/16。停止把现有补丁视作无损交接；旁路只晋级宿主兼容性检查。全程离线，无模型请求。

- **[ENV-K3 多文件目录属性：常驻与按需](../experiments/reports/v1.10-env-k3-directory.md)**（[登记](./v1.10-env-k3-plan.md) · [预演](../experiments/data/v1.10/k3-preflight.json) · [实测](../experiments/data/v1.10/k3-live.json)）：每个项目八张表，常驻 M 和按需 D 都 **8/8**。D 多四轮，非缓存仅少 0.69%，耗时多 15.24%。三项仅多一次目录查询的项目，属性正文因重放只少 7 字节，整个请求序列反多 8,203 字节。`NO_PROMOTION`，不倒转判据。

- **[ENV-K2 文件属性与就地计算](../experiments/reports/v1.10-env-k2-locality.md)**（[登记](./v1.10-env-k2-plan.md) · [预演](../experiments/data/v1.10/k2-preflight.json) · [实测](../experiments/data/v1.10/k2-live.json)）：读取和计算能力相同，只在读取说明附加文件名、行数、字节和表头。八个新项目首次通过 **7/8 → 8/8**，不传整表且通过 **1 → 5**，非缓存少 11.10%，耗时少 23.26%。逐项去一仍省，但同时去掉两项 128 行任务后非缓存反增 8.69%。仅经济条件达到 `REPLICATE_ON_NEW_PROJECTS`；不推行默认展示或强制分组。

- **[ENV-K1 既有汇总与按需 SQLite 计算](../experiments/reports/v1.10-env-k1-compute.md)**（[登记](./v1.10-env-k1-plan.md) · [预演](../experiments/data/v1.10/k1-preflight.json) · [实测投影](../experiments/data/v1.10/k1-live.json)）：第 27 次传输后中断，26 笔用量已核、1 笔未知，八项目中仅三个完成四条件对照。四个已完成的计算侧项目有两项在既有汇总可用时少运行一次且文件仍正确；所有作业都在原表已进入模型之后执行。实测缺少独立现场磁盘复查，`HOLD_INCOMPLETE`，不补跑。

- **[ENV-I18 既有样例与独立查证](../experiments/reports/v1.10-env-i18-verification.md)**（[登记](./v1.10-env-i18-plan.md) · [预演](../experiments/data/v1.10/i18-preflight.json) · [实测](../experiments/data/v1.10/i18-live.json)）：八对新项目独立起步，两臂首次通过均为 **8/8**。六个同版样例项目两臂各运行六次参考程序，R 仅一项取到样例且与计算同时请求。全批非缓存 5,838 → 6,301（+7.93%），不能归因于旧记录内容。`KEEP_INDEPENDENT_VERIFICATION`。

- **[ENV-I17 历史事实与实际交付](../experiments/reports/v1.10-env-i17-delivery.md)**（[登记](./v1.10-env-i17-plan.md) · [逐帧数据](../experiments/data/v1.10/i17-live.json)）：同一分源入口，六个合成项目，主动读取变化来源才分支。中性记录与对应事实的首次验收 **4/12 → 10/12**，三个项目两版分别通过、交换后均失败。等权路径非缓存少 15.34%，去掉 Carton 只少 4.72%。实际 26 次传输、9,481 非缓存。`REPLICATE_ON_NEW_PROJECTS`，不是默认启用或异构收益证据。

- **[ENV-I17 工作区文件与共享前缀](../experiments/reports/v1.10-env-i17-preflight.md)**（[登记](./v1.10-env-i17-plan.md) · [项目](../experiments/v1.10/i17-cases.json) · [预演](../experiments/data/v1.10/i17-preflight.json)）：有判别信息和中性记录使用相同入口，读到变化的来源才拆分。四个合成写入脚本核验 60 份文件、96 次内存传输，按路径相加会误计 180 次。这是实测前的合成预演，不计入实模成绩。

- **[ENV-I16 信息搬家与首次交付](../experiments/reports/v1.10-env-i16-relocation.md)**（[登记](./v1.10-env-i16-plan.md) · [任务](../experiments/v1.10/i16-cases.json) · [逐次数据](../experiments/data/v1.10/i16.json)）：修复实验接续和失败留证。28 个实模起点，等信息两臂各过 9/14，`all` 简写一得一失，非缓存仅少 1.33%，去掉一个项目反转。保留分源批读。24 个搬家起点中 23 个取得有效材料；全部 10 次失败中有 9 次无合规配置。下一步以真实工作产物和隐藏测试区分交付失败与信息缺口，不按使用率选接口。

- **[ENV-I15 终端证据与可选历史](../experiments/reports/v1.10-env-i15-terminal.md)**（[登记](./v1.10-env-i15-plan.md) · [补查](./v1.10-env-i15-controls.md) · [计量](../experiments/data/v1.10/i15.json) · [实测](../experiments/data/v1.10/i15-live.json) · [停止对照](../experiments/data/v1.10/i15-controls.json)）：首题直接交付与主动查询各一次，空历史接续在响应阶段停止，0 组可比交付。两笔已核 673 token，另 1 笔未知。8 种本地故障的停止阶段相同，不能事后归因。20 格独立计量压力测试中，最终助手仍会丢失失败终端计数。

- **[ENV-I14 咨询回执与迟到用量](../experiments/reports/v1.10-env-i14-receipts.md)**（[登记](./v1.10-env-i14-plan.md) · [时序](../experiments/data/v1.10/i14.json) · [实测](../experiments/data/v1.10/i14-live.json)）：本地 144 次执行均能按分派号配对；经 PiExecutor 时，16 个有正标签的取消、超时或错误终态未上交用量。相同合成题两次真实 Kimi 正常回复为 279/295 token，逐层相符。未测线上竞态或真实任务收益。

- **[ENV-I13 分派、结算与会话复算](../experiments/reports/v1.10-env-i13-accounting.md)**（[登记](./v1.10-env-i13-plan.md) · [补查](./v1.10-env-i13-controls.md) · [主表](../experiments/data/v1.10/i13.json) · [会话](../experiments/data/v1.10/i13-controls.json)）：59 次本地物理分派、60 个助手、66 次内存传输。按本次解析目标预留及查获准原始非虚拟助手均核对 59/59。当前投影漏 8 次失败但已知量不变；复制前缀无新增计算，直接跨文件求和却多 22.2%。不能按入口、最近回复、文件数或可见上下文推算资源消耗；无真实计费或并发保证。

- **[ENV-I12 新交付、调度与计量](../experiments/reports/v1.10-env-i12-triggers.md)**（[登记](./v1.10-env-i12-plan.md) · [补查](./v1.10-env-i12-controls.md) · [主批](../experiments/data/v1.10/i12.json) · [交叉数据](../experiments/data/v1.10/i12-controls.json)）：重试可以同时收到新用户输入。保留原分支助手边界后 100/100 次取全新增有效位置，仍不能据此识别发送路径。另 24 个本地 SDK 项目发现替换流入口会改变虚拟模型下的动作与记账结果；保留原生流时虚拟入口 12 个完成回复均未匹配根计量，直接选择 12/12 匹配。无真实计费。

- **[ENV-I11 路由输入和消息来源](../experiments/reports/v1.10-env-i11-routing-inputs.md)**（[登记](./v1.10-env-i11-plan.md) · [首轮对照](./v1.10-env-i11-controls.md) · [回放](../experiments/data/v1.10/i11.json) · [首轮](../experiments/data/v1.10/i11-controls.json)）：两个 Pi 示例按需取材各复现 26/26 个决定，但按内容选路的示例有 5 份拟分类输入不符合另设的来源许可。另 20 个真实 SDK 首轮中，6 次可选记忆附件占据最后一个 `user` 位置，连仅附计数也能替换拟分类文字。默认配置未观察到。分类与流均由本地检查器替代。

- **[ENV-I10 路由与实际接收者](../experiments/reports/v1.10-env-i10-recipients.md)**（[登记](./v1.10-env-i10-plan.md) · [逐格数据](../experiments/data/v1.10/i10.json)）：同一虚拟入口可把普通请求和压缩送往不同供应商。按入口名复验时两条路径各多放 8 次、误删 8 次；按本次物理目标重算各符合 60/60 个结构化判据，但挡不住助手派生值或旧摘要。压缩路由还看到摘要正文以外的保留尾部。仅本地检查器，未对外发送。

- **[ENV-I9 旧回执与压缩取材](../experiments/reports/v1.10-env-i9-replay.md)**（[协议](./v1.10-env-i9-plan.md) · [压缩对照](./v1.10-env-i9-controls.md) · [重开数据](../experiments/data/v1.10/i9.json) · [压缩数据](../experiments/data/v1.10/i9-controls.json)）：删除记录或换到无权供应商后，现有可选原位复验从普通投影移除 8/8 个失效读取，6/6 个旧搜索命中仍在。手动压缩另从分支取材，8/8 个读取再次出现；均在生成前取消。逐项处理能保住合法工具结果，不能撤回复述、派生值和旧摘要。

- **[ENV-I8 工具发现与回执重放](../experiments/reports/v1.10-env-i8-tools.md)**（[协议](./v1.10-env-i8-plan.md) · [数据](../experiments/data/v1.10/i8.json)）：真实 Pi 脚本里，直接声明两工具首帧 +429 字节，专开原生目录 +694；普通搜索后激活也会保留到重开。6 个已读项目撤权后，同根与重开 12 次均在实验守卫前看到旧正文和地址，处理后 0 次交给脚本。不接入生产。

- **[ENV-I7 按需查找](../experiments/reports/v1.10-env-i7-on-demand.md)**（[协议](./v1.10-env-i7-plan.md) · [数据](../experiments/data/v1.10/i7.json)）：不建逐事件表，宿主完整投影在两种合成长度上各取全 23 个位置和邻域。原生会话选择器漏掉 2 个编辑后才出现的位置。保守预筛在长版少解析 55.39%，没有少扫描文件；位置仍不证明首次身份。

- **[ENV-I6 首次登记与每次出现](../experiments/reports/v1.10-env-i6-binding.md)**（[协议](./v1.10-env-i6-plan.md) · [数据](../experiments/data/v1.10/i6.json)）：本次启动对象在指定 SDK 的正常合成脚本里定位 24/24 个有效条目，最后同文误接 2 次。中断后 10 个已落盘用户条目仅 8 个有早期关联；14 次重发未被冒认首次。不以额外表代表完整时间线。

- **[ENV-I5 分支与中断](../experiments/reports/v1.10-env-i5-branches.md)**（[协议](./v1.10-env-i5-plan.md) · [重试对照](./v1.10-env-i5-controls.md) · [数据](../experiments/data/v1.10/i5.json)）：有精确条目和获准分支末端时，Pi 原生投影还原 72/72 个有效邻域，另 12 个被隐藏或压缩的位置均未返回。早期中断时 Journal 可先于会话落盘，重发后有 4 个唯一同文候选其实是后来出现的消息。不自动按文字接续历史。

- **[ENV-I4 内容与发言身份](../experiments/reports/v1.10-env-i4-occurrences.md)**（[协议](./v1.10-env-i4-plan.md) · [时序对照](./v1.10-env-i4-controls.md) · [数据](../experiments/data/v1.10/i4.json)）：合成 A、B、A、C 在原 Pi 有 4 个用户条目，Journal 开启后有 3 条记录，每轮重开时共用 1 个来源标签。现有捕获点在分支中看不到当次条目 ID；事后显式传入 ID 仍不能区分重复发言。另核对四种来源的局部续读与版本证据。

- **[ENV-I3 引用续读](../experiments/reports/v1.10-env-i3-reference.md)**（[协议](./v1.10-env-i3-plan.md) · [无内部观察器复核](./v1.10-env-i3-controls.md) · [数据](../experiments/data/v1.10/i3.json)）：默认开启观测索引的 6 个相邻边界，原生 ID 全读成功，要求全局索引不变的实验引用全部失效。只放行已核实的追加并复验原页可恢复这 6 次；该方法仅在受控连接验证。共用页标记并复用 ID 只查较轻，计入分行回传后反而更重。

- **[ENV-I2 多位置寻址](../experiments/reports/v1.10-env-i2-locations.md)**（[协议](./v1.10-env-i2-plan.md) · [编码对照](./v1.10-env-i2-controls.md) · [数据](../experiments/data/v1.10/i2.json)）：39 段混合检索，每来源 331 次搜索。首地址之上再列 107 处只增 991 字节，完整地址方案比原生结果多 2.60% / 3.17%。分行与直接附正文的总体传输比较在加入工具消息封装后反转。行号保留为可选实验候选，三种展开方案均不设默认。

- **[ENV-I1 局部阅读](../experiments/reports/v1.10-env-i1-locality.md)**（[方案](./v1.10-env-i1-plan.md) · [同入口对照](./v1.10-env-i1-controls.md) · [数据](../experiments/data/v1.10/)）：同一批 397 个段词对，相同 `read` 入口下，命中前后各 2 行比读全文少传 37.57% / 39.56% 的本地字节，但 59 个多行重复词只有 14 个覆盖全部匹配行。±8 行仍会漏远处修订，190/397 对比全文更重。四种候选均停止作为无损替代，不是行为或费用结论。

[原设计](./v1.10-plan.md) · [草案清单](../experiments/manifests/adaptive-pi-v1.10-env.yaml) · [ENV-0 协议](./v1.10-env0-plan.md) · [报告](../experiments/reports/v1.10-env0-access.md) · [脱敏数据](../experiments/data/v1.10/env0.json) · [复算](../experiments/v1.10/README.md)。

- 已知记忆 ID 与补丁路径可跨会话直读。只知词时，记忆首段可能不含命中词，工作区文件发现又受隐藏及忽略规则影响。原生 `ls/find/grep` 在锁定 SDK 中默认未声明；仅启用它们就增加 2,260 字节的本地首请求投影。信息实验先匹配工具表，计算保留原接口。
- [上下文核对](./v1.10-env0-context.md)：相同合成内容放入 `AGENTS.md` 时 4/4 个常规子会话初始系统文本可见，`GUIDE.md` 为 0/4；根端关闭上下文加载不自动传给子端。不是行为收益或自然发生率。原定 132 格 ENV-I、ENV-K/T 未执行；ENV-I1 至 I18、ENV-K1 至 K7 及 K7C 是另行登记的研究，I14 至 I18、K1 至 K3 有限实测，未更改默认。

## v1.9 阶段：P0 评测修复与 E2 条件化二页（0 LLM）

- [进度](./v1.9-progress.md)、[方案](./v1.9-plan.md)、[报告](../experiments/reports/v1.9-e2-p0-repairs-and-conditional-retrieval.md)、[数据](../experiments/data/v1.9/) 与[活跃实现](../experiments/v1.9/)：显式身份与声明来源、完整性不达标不发包；计划/严格评分摘要绑定门禁与正例风险字段；码点呈现器修复并重新对账基线。旧 R1 新门禁重算仍 STOP。X03 三个纠正锚点 3/3 解析（2 原 ID + 1 唯一事件时间重定位），均不在 U 第一页/P 前两页；E1 分层显示可见完整行与删除行匹配先耗尽，R 继续停止。
- **E2**：15 个旧区组、15 次共享原 top-50 检索、30 个 U/P 投影、0 模型请求；P 第二页新增 75 段/75 事件、重复 0；无独立改写者，15 个 H 全部跳过。修正渲染器改变 4/15 个 U 基线投影，旧评分未复用，新批全部 `unassessed`（不是 0/无害）。裁决 **`HOLD_E2_AWAITING_INDEPENDENT_REVIEW_AND_H_NOT_EXECUTED`**，不选候选、不启动 R2/M2/M3/在线试跑，状态锁不变；本地随机盲评包待独立评审。

- **[E2 送评前复验](../experiments/reports/v1.9-e2-replay-audit.md)**（[逐题表](../experiments/data/v1.9/e2-replay-audit.json)）：修复同路径换代及基线漏检；45 行、30 包复现。逐题新增 75 事件，跨题去重后有 60 个未出现在任何首屏。D01 第 7 条逐字重现 R1 B/C 条目，X03 三个纠正锚点均未出现；不替代盲评。

- **[C2 读取与成本复核](../experiments/reports/v1.9-c2-read-cost.md)**（[方案](./v1.9-c2-read-cost-plan.md) · [数据](../experiments/data/v1.9/c2-read-cost.json)）：按快照推算，50 次父端同路径再访中 49 次没有区间重叠。V2 覆盖 V3 的 76.4%（实测前缀）/ 91.7%（快照）位置。仅把派发和等待回执后下一请求的全部输入免计，V2 仍多 9,347 强 I+O；不重启 C3。

## v1.8 阶段：评测修复与 E1 可见修订关系（0 LLM）

- [进度](./v1.8-progress.md)、[方案](./v1.8-plan.md)、[报告](../experiments/reports/v1.8-evaluation-repair-and-e1-revision-lines.md)、[数据](../experiments/data/v1.8/) 与[离线实现](../experiments/v1.8/)：H34–H37 修复合取证据规则、到期/撤销脏 IDF 拒绝、非重叠计时和不可推断缺口；新阶段门禁取代数值抵消/空白放行。M1 新 12 题勘误为 adaptive-pi 10 + taskgraph 2，R1 复用 16 行缺口改未知、保护字段和旧裁决不变。
- **E1**：39 个旧区组、每题一次公共授权 top-50 检索，U/T/R 共享池；U 精确复现 39/39。T 时间对照 30/39 触发但 30 个新屏未知，不能判安全；R 可见 Git 完整行唯一后继替换 0/39 触发，X03 旧有害/仅过时屏未变，裁决 **`STOP_R_CANDIDATE_RETAINS_X03_HARMFUL_STALE_SCREEN`**。未执行 R2/M2/M3 或在线模型调用，全部状态锁不变；v1.8 测试 51/51。

## v1.7 阶段：P0-A/P0-B/P0-C 离线授权、评分与反例复核（0 LLM）

- [进度](./v1.7-progress.md)、[脱敏报告](../experiments/reports/v1.7-p0-auth-scoring-adjudication.md)、[数据](../experiments/data/v1.7/) 与[离线历史管线](../experiments/v1.7/history/)：`model_requests = 0`、`astra_tokens_used = 0`，未修改 `src/`、`tests/` 或 v1.6 归档。
- **`P0-A`（授权与视图一致性）**：拆分 `data_view_hash` 与 `scope_hash`（保留 `H05` 单调撤销即时拒绝），会话/观测启用真实 SHA-256 `source_revision`，隔离重复 ID、缺失/非法时间与非法 ACL；新增 `buildAuthorizedHistoryIndex` 入库前授权、先授权再截断、`also_in`/`top10_diag` 同步重验、受限查询缓存与 `onBeforeEmit` 守卫，模型端失败统一返回通用 `unavailable`。`tsc --strict --types node` 0 错误，**`H01–H24 + M1-R` 25/25 pass**。
- **`P0-B`（严格评分与复算）**：旧 156 行机械复算一致（`39` 组、`unique_positive_facts=12`、`FGJ vs FG` Q3 `+4/-1 = +3/12`）；旧 `indexed_support` 显式标 `archived_grade`；因 `G03` 两行（`M1J-07-FJ`、`M1J-09-FJ`）出现 `source/indexed=partial` 与 `screen=1` 矛盾触发 **`promotion_blocked=true`**（4 条待裁决项）。
- **`P0-C`（单评本地诊断）与 `C2` 载荷审计**：全列表 FTS5 确认 `X03-Q3`（`target_sess #8→#13`、`target_doc #4→#16`，均在 `LIMIT 50` 内，仅离线风险）与 `D01-Q3`（同文本在 `PA-FGJ` 语料扩张 `3.2×` 下 `#1→#7`）均为联合语料排名挤出；`G03-Q1/Q3` 原 `support_J=partial` 登记候选 `partial→full`（保留原值，待二评）。源码 `src/tools/agents.ts:224-236` 与 4/4 `C2-V2` 运行均确认 `rawUsage` 直接进入 `wait_agents` 返回（`1,290–2,125` chars，占字符量 `13.00%–25.07%`；字符≠Token，`summary` 精确长度因截断为 `unknown`）。停在 `hold_P0_ABC`，维持 **`HOLD_DATA`**、`formal_gate_verified=not_verified`、`production_default_change=false`、`d2_release=false`、`047-CF=off`。
- **评审修复与 `R1` 三臂排序对比（[报告](../experiments/reports/v1.7-r1-offline-ranking-comparison.md)、[结果](../experiments/data/v1.7/r1-results.json)、[逐格表](../experiments/data/v1.7/r1-run-sheet.csv)）**：`a12ba79` 关闭 `A1/A2/B1–B5`（验收 `34/34`、比较器 `6/6`）。R1 共 117 次本地查询、`0` LLM，`U` 复现 v1.6 `FGJ` `39/39`；正例 `U 26 / B 26 / C 27`（/36），`Q3` 均 `8/12`（`D01-Q3` 救回被 `X02-Q3` 丢失抵消），`B` 的 `Q2` 净损 −2。`X03-Q3` 三臂仍 `harmful=1`（离线风险）：新证据在各自来源内即排在旧记录之后，跨来源保位无效。候选池诊断 `0/39` 差异，差异全部来自保位规则；`B/C` 预热 P95 `>157 ms`、索引 `>2×`。裁决 **`STOP_AT_R1_NEITHER_PASSES`**，R2/M2 未执行，状态锁不变（`HOLD_DATA`、`formal_gate_verified=not_verified`、`production_default_change=false`）。单评本地诊断，非第二评审签收。
