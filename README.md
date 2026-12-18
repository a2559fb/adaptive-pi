# Adaptive Pi

资源感知、经验驱动的异构智能计算运行时（基于 Pi Extension + SDK，不 fork Pi）。架构演进与设计规范见 [DESIGN.md](./DESIGN.md)（v0.3 统一记忆架构 + §29 v0.5–v0.8 收口 + §30 v1.0–v1.1 演进）。

当前实现覆盖 **v1.0 可靠控制与验证账本**、**v1.0.1 独立评审回归修复** 以及 **v1.1 受限同伴协作与并发控制**（所有新增实验特性严格默认关闭，不改变默认工具清单、默认提示词、权限与计费路径；离线验证结果见 [032-A](./experiments/reports/032-A.md)）：

- **异构计算与事务性控制原语**：显式授权模型调用（`consult_model`）、异步独立子会话（`spawn_agent` / `wait_agents` / `inspect_agent` / `cancel_agent`）、推理强度调节与真实载荷审计（`set_next_effort` + `resolveEffortAudit`）、以及事务性控制权交接与自动回切（`handoff` 支持 `explicit` / `on_failure` / `on_completion`、`controlVersion` 单控制者锁、检查点持久化、非用户伪装的宿主控制权交接状态消息 `adaptive-pi-controller-transition` 与故障/限额回切）；
- **全局不可重置预算包络与原子预留（`TaskEnvelope`）**：跨根会话、子 Agent、`consult`、重试、交接与回切共享同一全局截止时间与资源上限（`maxRequests` / `maxNonCachedTokens` / `maxTotalTokens` / `maxCostUsd` / `resourceLimits`）；v1.1 起支持按请求原子预留与逐轮结算，防止并发成员超卖预算；
- **工作树摘要验证账本（`VerificationLedger`）**：同时追踪验证命令前后完整工作树摘要（含未提交编辑、`testDigest` / `configDigest` / `lockfileDigest`）、2,001 文件扫描截断与缺失前快照的不确定性保留、以及执行中途改文件检测；默认静默记录（`K1`），可通过 `ADAPTIVE_PI_VERIFICATION_EVIDENCE=summary` 显式开启事实摘要反馈（`K2`）；
- **v1.1 受限同伴邮箱与受控子会话（默认关闭）**：
  - 子会话继续保持 `noExtensions: true`、无 `bash`、无网络、无二次 `spawn_agent`；仅当显式开启 `ADAPTIVE_PI_PEER_COMMUNICATION` 时，通过受控工厂为获准成员注册 `list_peers` / `send_message` / `wait_messages`；
  - 支持 `terminal_only` / `bidirectional` / `root_star` / `all_directed` 四种拓扑与权限边界（宿主绑定发送者、跨任务隔离、跨供应商自由文本拦截、引用重验、幂等键去重、自动投递与显式等待共享游标、私有未发布产物隔离）；
  - 可选开启交接前取消并封存活动子会话（`ADAPTIVE_PI_HANDOFF_SEAL_CHILDREN=1`）、禁用旧 `steer/followUp`/实时摘要旁路（`ADAPTIVE_PI_DISABLE_SIDE_CHANNELS=1`）、升级后禁止再次扩员或主动转交（`ADAPTIVE_PI_POST_UPGRADE_LOCK=1`），并内置离线确定性时间线重放器 `replayTeamTimeline`；
- **统一记忆与发现系统（`node:sqlite` + FTS5）**：
  - 零新增原生依赖，支持 `observation` / `episodic` / `semantic` / `procedural` 四类记忆与被动 `Session Journal`（`off | refs | indexed`）；
  - 服务端强制来源权威边界、项目/跨供应商隔离、凭据自动脱敏、时间有效窗（`MemoryApplicability`）、修订链与授权删除传播；
  - 将索引缓存失效（`indexRevision`）与会话搜索经历（`deletionRevision` + 授权范围 + 内容指纹）解耦，修复无关写入重置空检计数的问题；
  - 支持 M0–M4 记忆模式及可选披露模式（`counts` / `directory` / `recall` / `entity_counts`），均经隔离 `CustomMessage` 投递并在切换供应商或删除记录时在 `context` 阶段重过滤；
- **可选解耦策略（`src/policies/`）**：提供 `CascadePolicy`、`ContextDistillationPolicy`、`BestOfNPolicy` 参考实现，共用同一套 `ComputeRuntime` 原语，不硬编码进运行时核心。

## 开始使用

环境要求：Node.js >= 22.19.0（内置 `node:sqlite` 建议 Node 24+），以及已由 Pi 配置好认证的模型。

```bash
npm ci
npm run check
npm test
npm start
```

在已有 Pi 会话中加载扩展：

```bash
pi -e ./src/extension.ts
```

`package.json` 中的 `pi.extensions` 指向 `./src/extension.ts`，可作为本地 Pi 包安装。Pi 宿主提供 `@earendil-works/pi-*` 与 `typebox`，因此它们仅列在 `devDependencies`。

## 工具清单

### 计算与控制原语（默认开启）

| 工具 | 作用 |
|---|---|
| `list_models` | 默认仅列出已授权模型的 `id`；传 `{"verbose":true}` 获取提供商、模型名、支持档位与能力 |
| `get_resources` | 查看资源可用槽位、健康状态、观察到的 p50/p90 时延、并发预算/包络快照与当前任务控制权状态 |
| `consult_model` | 单次独立推理，无工具、无工作区访问 |
| `spawn_agent` | 启动独立 Pi 子会话，异步运行；支持 `context`（文件/产物/记忆引用/`contextPackId`），权限同步校验 |
| `wait_agents` | 等待指定 Agent 结束，可设等待上限；超时不自动取消 |
| `inspect_agent` | 查看状态、会话、用量（含失败/取消时的部分已结算用量）、产物、失败类别与未解决问题 |
| `cancel_agent` | 取消运行中的 Agent 并等待清理与用量结算 |
| `send_message` | 默认向运行中子 Agent 发送 `followUp`/`steer`；开启 v1.1 同伴邮箱后自动切换为宿主校验的定向邮箱投递 |
| `set_next_effort` | 调整当前会话后续轮次的推理强度（由遥测记录 `requestedEffort` / `piResolvedEffort` / `providerPayloadEffort`） |
| `handoff` | 事务性转移主任务控制权（保存检查点、递增 `controlVersion`、支持 `explicit` / `on_failure` / `on_completion` 与回滚） |

### v1.1 受限同伴通信工具（仅当 `ADAPTIVE_PI_PEER_COMMUNICATION != off` 时注册）

| 工具 | 作用 |
|---|---|
| `list_peers` | 列出同任务当前可见成员、状态、资源及拓扑允许的通道（不暴露其他会话存在性） |
| `wait_messages` | 等待游标后的同伴消息、终态或超时（受共享 `TaskEnvelope` 截止时间约束，与工具结果后自动投递共用游标） |

`spawn_agent` 工作区与权限规则：

- `workspace: "readonly"`（默认）：仅允许 `read`、`grep`、`find`、`ls`（以及开启同伴邮箱后获准的通信工具）；
- `workspace: "isolated"`：在 Git 仓库中自动创建独立 detached worktree，结束后提取修改文件与 `.patch` 产物并清理工作树（需显式指定 `edit`/`write`）；非 Git 目录同步拒绝；
- `workspace: "shared"`：在当前工作区操作，默认仍仅只读，写入需显式授权工具；
- 子会话禁止 `bash`、`allowNetwork: true` 与递归 `spawn_agent`，并始终以 `noExtensions: true` 启动。

### 统一记忆工具

| 工具 | 作用 |
|---|---|
| `memory_search` | 按全文检索（FTS5）、类型、作用域与时间搜索授权记录与证据引用，附重复空检诊断 |
| `memory_read` | 按 ID 读取完整授权记录、来源、关联与修订历史 |
| `memory_write` | 写入 `episodic` / `semantic` / `procedural` 记忆（不可写 `observation`，服务端强制 `source.type="model"`） |
| `memory_revise` | 对可编辑记忆执行 `supersede` / `retract` / `mark_obsolete` / `link`（不可修改运行时观测） |
| `memory_aggregate` | 对白名单字段执行只读确定性统计（`events` / `evaluations`），输出样本量、未知数、缺失用量数与代表引用 |

## 环境配置与消融开关

运行时从环境变量读取配置；模型不能自行提高硬约束或越权扩大记忆/通信范围。

| 变量 | 默认值 | 含义 |
|---|---:|---|
| `ADAPTIVE_PI_COMPUTE_MODE` | `full` | 计算工具暴露：`off` / `full` / `compact` |
| `ADAPTIVE_PI_RESOURCE_DESCRIPTIONS` | `full` | 资源描述级别：`full`（含成本/额度/时延）或 `minimal` |
| `ADAPTIVE_PI_RESOURCE_METADATA` | 未设置 | JSON 对象（或 `@file`）覆盖资源元数据 |
| `ADAPTIVE_PI_ALLOWED_RESOURCES` | 未设置 | 逗号分隔的允许资源 ID 白名单（与 Pi `scopedModels` 叠加） |
| `ADAPTIVE_PI_MAX_CONCURRENCY` | `4` | 同时占用执行槽位的推理/Agent 上限 |
| `ADAPTIVE_PI_MAX_REQUESTS` | `64` | 运行时生命周期内供应商请求上限 |
| `ADAPTIVE_PI_MAX_AGENTS` | `16` | 累计创建 Agent 上限 |
| `ADAPTIVE_PI_TIMEOUT_MS` | `120000` | 单次推理/Agent 默认及最大超时（ms） |
| `ADAPTIVE_PI_MAX_TOKENS` / `ADAPTIVE_PI_MAX_COST_USD` | 未设置 | 运行时 Token / USD 硬预算（配合 `ADAPTIVE_PI_TOKEN_BUDGET_BASIS=non_cached\|total`） |
| `ADAPTIVE_PI_DEADLINE_MS` | 未设置 | 全局不可重置 `TaskEnvelope` 截止时间（ms） |
| `ADAPTIVE_PI_ENVELOPE_MAX_REQUESTS` / `ADAPTIVE_PI_MAX_NON_CACHED_TOKENS` / `ADAPTIVE_PI_MAX_TOTAL_TOKENS` / `ADAPTIVE_PI_ENVELOPE_MAX_COST_USD` | 未设置 | 全局 `TaskEnvelope` 请求/Token/费用硬上限 |
| `ADAPTIVE_PI_RESOURCE_LIMITS` | 未设置 | 按资源 ID 划分的 `TaskEnvelope` 限额 JSON（或 `@file`） |
| `ADAPTIVE_PI_RECOVERY_LIMIT` | `1` | 单任务自动交接回切次数上限 |
| `ADAPTIVE_PI_TELEMETRY_MODE` / `ADAPTIVE_PI_TELEMETRY_INDEX` | `on` / `1` | 被动遥测与观测确定性索引开关 |
| `ADAPTIVE_PI_VERIFICATION_EVIDENCE` | `off` | 验证账本反馈模式：`off`（仅被动记录）或 `summary`（K2 事实摘要） |
| `ADAPTIVE_PI_WORKSPACE_GUARD` | `0` | 设为 `1` 开启工作区路径越界拦截 |
| `ADAPTIVE_PI_PEER_COMMUNICATION` | `off` | **v1.1**：`off` / `terminal_only` / `bidirectional` / `root_star` / `all_directed` |
| `ADAPTIVE_PI_DISABLE_SIDE_CHANNELS` | `0` | **v1.1**：设为 `1` 禁用旧 `steer/followUp` 与实时摘要/产物旁路；受限同伴还须提供公开快照 |
| `ADAPTIVE_PI_PEER_FILES` / `ADAPTIVE_PI_FIXED_TEAM_SIZE` | 未设置 / `1` | R2 公开文件相对路径到 SHA-256 的 JSON 映射；固定团队含根共 `2` 或 `4` 人，须匹配拓扑、关闭历史与索引 |
| `ADAPTIVE_PI_INTAKE_EPOCH_MS` / `ADAPTIVE_PI_ENVELOPE_CONCURRENCY` | 未设置 | 原接单时间及团队并发请求上限；接单时间配合 `ADAPTIVE_PI_DEADLINE_MS` 使用 |
| `ADAPTIVE_PI_REQUEST_AUDIT` / `ADAPTIVE_PI_REQUEST_CLOCK` | `0` / `0` | 审计适配后请求的工具哈希与角色顺序；时钟额外追加宿主剩余时间和总期限，不提示升级 |
| `ADAPTIVE_PI_UPGRADE_TARGET` / `ADAPTIVE_PI_UPGRADE_EFFORT` | 未设置 / `low` | 单人升级诊断：只允许白名单内的目标，限一次 `low` / `on_failure`，无额外咨询、扩员或主动再转交 |
| `ADAPTIVE_PI_HANDOFF_SEAL_CHILDREN` | `0` | **v1.1**：设为 `1` 在交接提交前取消并封存所有活动子会话 |
| `ADAPTIVE_PI_POST_UPGRADE_LOCK` | `0` | **v1.1**：设为 `1` 在交接升级后禁止继续扩员或二次主动交接 |
| `ADAPTIVE_PI_TRACE` | `.adaptive-pi/traces.jsonl` | JSONL Trace 文件路径 |
| `ADAPTIVE_PI_MEMORY_DB` | `.adaptive-pi/memory.sqlite` | SQLite 记忆数据库路径（支持 `:memory:`） |
| `ADAPTIVE_PI_PROJECT_ID` | 自动推导 | 显式项目隔离 ID（默认基于 Git 根目录路径哈希） |
| `ADAPTIVE_PI_MEMORY_MODE` | `full` | 记忆模式：`off` (M0) / `knowledge` (M1) / `observations` (M2) / `full` (M3) / `auto_recall` (M4) |
| `ADAPTIVE_PI_JOURNAL_MODE` | `off` | 被动 Session Journal：`off` / `refs` / `indexed` |
| `ADAPTIVE_PI_MEMORY_DISCLOSURE` | `off` | 首次用户轮次有界披露：`off` / `counts` / `directory` / `recall` / `entity_counts` |
| `ADAPTIVE_PI_RECALL_DELIVERY` | `system` | 自动召回投递方式：`system` 或 `message`（隔离 `CustomMessage`） |
| `ADAPTIVE_PI_RECALL_MAX_ITEMS` / `ADAPTIVE_PI_RECALL_MAX_CHARS` / `ADAPTIVE_PI_DISCLOSURE_MAX_CHARS` / `ADAPTIVE_PI_SNIPPET_MAX_CHARS` | `3` / `1500` / `480` / `520` | 召回、披露与检索片段长度硬上限 |
| `ADAPTIVE_PI_PROMPT_MODE` / `ADAPTIVE_PI_MEMORY_ARCHIVAL` | `default` / `off` | 中性能力边界提示词与可选归档提示开关 |

## 实验数据与实证结论（`experiments/`）

仓库内 [`experiments/`](./experiments/README.md) 收录了经过自动化脱敏脚本清理并经零泄漏审计 + `SHA256SUMS` 校验的完整实验清单、阶段报告与结构化 CSV/JSON 数据（涵盖 **v0.9 Rounds `001–022`**、**v1.0 Live Pilot `023–028`** 与独立评审、**v1.0.1 复核实验 `030–031`** 共 122 次隔离隐藏评测实测，以及 **v1.1 R2 离线复核 `032-A`、`032-W` 先导、独立记忆线 `036–037` 与规划 `038–040`**）：

- **交接与故障回切（`023-live` & `030-handoff-takeover`）**：注入真实 `HTTP 503` 时 `on_failure` 实现 **4/4（100%）** 完整回切与按时通过，`explicit` 保持 0 次误回切；修复宿主控制权切换状态投递后，跨模型接管实测 **4/4（100%）** 有效接管与按时交付（0 次零编辑空退）。
- **验证账本与推理档位（`024-calibrate`、`025-verify`、`030-flash-k2`）**：验证账本 `K2` 在 `gpt-6.3-astra` 上将按时通过率从 `2/4` 提升至 **`4/4`（+50pp，两次改善均在 `mvccdb` 家族）**、尾程缩短 `23.8s`；但在 `deepseek-flash` 上 `K1`（4/8）略优于 `K2`（3/8），因此默认保持 `off`（opt-in）。
- **调度开销与入口选择（`026-overhead`、`028-entry`、`031-unseen-escalation`）**：仅挂扩展 `H1 − H0` 静态增量 `+6.5%` I+O（`+4.6%` USD）；在 3 道全新未见任务上，纯 Astra（`R0`）为 `3/3`（困难题 `2/2`），而纯 Flash（`R1`）与 Flash 入口允许升级（`R3`）均为 `1/3`（困难题 `0/2` 且 **0/2 主动升级**），推动了 **v1.1** 对同模型协作与升级交互机制的系统化研究。

详细数据表与报告索引见：
- [`experiments/README.md`](./experiments/README.md)（含全部 CSV/JSON 索引与 `sha256sum -c SHA256SUMS` 校验方法）
- [`experiments/reports/v1.0-pilot-report.md`](./experiments/reports/v1.0-pilot-report.md)（评审核校版）
- [`experiments/reports/v1.0-independent-review.md`](./experiments/reports/v1.0-independent-review.md)
- [`experiments/reports/v1.0.1-review-followup.md`](./experiments/reports/v1.0.1-review-followup.md)
- [v1.1 R2 方案](./experiments/reports/adaptive-pi-v1.1-supplement-r2.md) · [清单](./experiments/manifests/adaptive-pi-v1.1-pilot-r2.yaml) · [032-A 审计及未放行项](./experiments/reports/032-A.md)

当前在线实验资源白名单只包含 `USTC/deepseek-flash`（`low`/`high`）与反代 `Proxy/Kimi-K3.1-Pro@low`，两家供应商额度均设为 `unlimited`，不设单格或批次金额上限；其他模型（包括 Astra）不允许由当前规划器授权执行。仍记录实际用量，保留 300 秒全局期限、并发限制和各臂一致的工作量上限。历史 Astra 清单、脱敏数据与离线测试桩只作历史复现和回归，不会成为在线调用目标。

R2 冻结 K1。[032-W 先导](./experiments/reports/032-W-pilot-01.md)在私有执行副本完成 16 格，全部按时通过；6 格用量不完整，W3 无中途投递。暂不续跑其余 48 格，不选择 F2。公开清单仍为 `execute: false`。

[独立记忆线](./experiments/reports/adaptive-pi-v1.1-memory-supplement.md)先做 [036 离线验收](./experiments/reports/036.md)。观察者快照及语义差异只供显式创建的离线测试使用，不注册默认工具或修改生产提示。`node tools/audit_036.mjs` 运行独立 SQLite 用例与两种 Pi 本地回环测试。

[037 24 格试点](./experiments/reports/037.md)已完成：stable 12/12 通过且零误发，changed 上 MD2 为 2/4、CUR 为 1/4、MD0 为 0/4；但 1 格 provider error 用量未知，预登记判定为 `hold`，**038–040 未放行**。原始提示、隐藏评测、工作树和凭据保持私有，仅归档脱敏汇总。

[037-A 离线归因](./experiments/reports/037-attribution.md)显示 changed 失败全部为“无视旧前缀/旧约定”型（0 例执行遗漏）；[037-K 强模型续作](./experiments/reports/037-K.md)中 Kimi 在 12 个 changed 格同样 0/4 通过、全部沿用旧值，stable 4/4 通过且零误发 → **冻结被动 Delta 推送，038–040 不启动**。`MemoryViews` 仅保留为只读呈现审计基础设施。

[032-B0 Kimi 从零基线](./experiments/reports/032-B0.md)在 3 道未见题上 `u01`/`u02` 按时通过、`u03` 隐藏验收失败（公开检查通过），预登记门禁触发 **STOP，不执行 `032-B`**；早期快照/预算恢复与强制接管的离线回环已通过。收敛计划执行进展见 [docs/v1.1-progress.md](./docs/v1.1-progress.md)。

[032-W2 夹具校准](./experiments/reports/032-W2-calibration.md)新建两道多模块中等任务，W0 单人首跑分别为 147.5s 与 170.1s（均通过并达到 ≥120s 准入门槛）；[032-W-pilot-02](./experiments/reports/032-W-pilot-02.md) 8 格中 W2 双成功配对墙钟中位相对 W0 缩短约 28.6%，W3 有真实同伴消息进入模型请求，门禁为 **GO（扩展新 032-W 至 4–8 题并冻结 F2）**；`033`–`035` 仍冻结。`tools/memory_study.py` / `v11_study.py` 已加入未知用量三类分层、受控 `retry_01` 校验与主/敏感性双层口径（公开 Python 测试 16/16 通过）。

以下命令只做本地预览和验证，不调用在线模型：

```bash
python3 -B tools/v11_study.py
python3 -B tools/memory_study.py
python3 -B -m unittest discover -s tools
npm run check && npm test
(cd experiments && sha256sum -c SHA256SUMS)
```

## 目录结构

```text
src/
├── extension.ts                  Pi 扩展入口、环境配置、被动遥测、交接钩子与邮箱接入
├── config.ts                     解耦的 FeatureConfiguration 与所有默认关闭的实验开关
├── errors.ts                     运行时错误类型与失败分类
├── adapters/
│   ├── pi-session.ts             Pi 模型与受控子会话适配（noExtensions:true、Worktree、Peer 工具）
│   └── session-journal.ts        被动 Session Journal 采集适配器
├── resources/
│   ├── registry.ts               计算资源 Registry、白名单、时延观测与元数据覆盖
│   ├── effort.ts                 推理强度解析与载荷回执审计
│   ├── provider-status.ts        供应商/协议/限流/网络故障分类
│   └── budget.ts                 硬预算计数与并发预留
├── runtime/
│   ├── executor.ts               执行器协议、消息通道与 Peer 上下文接口
│   ├── agent-manager.ts          ComputeRuntime、生命周期、交接封存与升级锁调度
│   ├── handoff.ts                单控制者锁、控制版本号、检查点、回滚与自动回切状态机
│   ├── task-envelope.ts          全局不可重置 TaskEnvelope 预算包络与原子请求预留
│   ├── peer-mailbox.ts           v1.1 任务隔离同伴邮箱、拓扑 ACL 与时间线重放器
│   ├── workspace-guard.ts        可选工作区越界与验证命令识别守卫
│   └── worktree.ts               Git Worktree 隔离、补丁提取与清理
├── context/
│   └── context-pack.ts           ContextPack、ArtifactRef 与 EvidenceRef 存储
├── telemetry/
│   ├── usage.ts                  用量归一化、合并与终止用量回执校验（未知不补零）
│   ├── trace.ts                  JSONL Trace 记录与汇总
│   ├── evaluation.ts             独立 Evaluation 质量信号协议
│   └── verification.ts           工作树摘要计算、截断/中途变异检测与 VerificationLedger
├── memory/
│   ├── provenance.ts             来源权威边界、时间窗、作用域检查与敏感信息脱敏
│   ├── store.ts                  SQLite + FTS5 持久存储、修订、删除传播与版本分离
│   ├── journal.ts                Session Journal 持久化与 v0.5->v0.6 迁移
│   ├── indexing.ts               确定性遥测/产物/评价索引器（无 LLM 调用）
│   ├── retrieval.ts              作用域 FTS5 检索与读取
│   ├── search-diagnostics.ts     会话级空检/重复查询诊断与边界失效缓存
│   ├── disclosure.ts             有界首次披露（counts / directory / recall / entity_counts）
│   ├── aggregation.ts            白名单只读确定性统计
│   ├── recall.ts                 可选有界自动召回（M4）
│   └── views.ts                  036 显式启用的观察者快照与语义差异
├── policies/                     可选解耦策略（Cascade / ContextDistillation / BestOfN）
└── tools/
    ├── agents.ts                 计算、控制与可选同伴邮箱工具注册
    └── memory.ts                 统一记忆工具注册（按 M0–M4 门控）
tests/                            TypeScript 单测与真实 Pi 宿主集成测试
tools/                            R2/记忆线离线排程、门禁、筛选与档案复算
experiments/                      脱敏后的 v0.9–v1.1 实验清单、报告、CSV/JSON 数据与 SHA256SUMS
```
