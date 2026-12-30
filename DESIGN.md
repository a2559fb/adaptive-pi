# Adaptive Pi 运行时架构与协议

**资源感知、经验驱动的异构智能计算运行时**

- 基础框架：Pi 1.10.0（Extension + SDK，不 fork Pi）
- 实现语言：TypeScript（`node:sqlite` + FTS5，无新增原生依赖）
- 运行形态：Pi 扩展 `src/extension.ts`，可作为本地 Pi 包加载
- 研究：[结论与勘误](./docs/research-index.md) · [当前进度](./docs/v1.3-progress.md) · [实验档案](./experiments/README.md)

> 包版本、运行时契约与研究批次独立演进。发版基线为 `v1.3.0`（研究截至 045-B3，含默认关闭的 v1.2 原语与 v1.3 研究投影/运行时收据架构）；默认兼容基线仍为 `ce1d0a1`，只读版本判定与观察核对不改变默认提示、工具、存储、预算或研究裁决。

---

## 1. 定位与原则

Adaptive Pi 将模型、独立 Agent 会话、推理强度、上下文、并行计算和确定性工具统一视为可组织的计算资源，通过开放运行时接口、客观遥测与经验反馈，让模型或外部策略在资源约束下组织计算。

系统提供三类通用能力：

- **Environment**：操作工作区、读取证据、运行验证命令。
- **Compute**：调用模型、创建受控子会话、通信、调整推理强度、转移控制权。
- **Memory**：跨会话保存、检索、修订和统计带来源的历史信息。

核心设计原则：

| 原则 | 约束 |
|---|---|
| Mechanism over Policy | 运行时提供原语与硬约束，不规定求解/反思流程；策略可替换 |
| Role-free Resources | 模型不永久绑定角色；能力、费用、时延与可用性由资源注册表描述 |
| Unified Memory | 统一记忆层覆盖知识、历史观测与经验；不为每种认知行为建专用存储 |
| Evidence Integrity | 原始观测不可被模型改写；派生统计可重算；模型假设可修订 |
| Bounded Autonomy | 权限、数据范围、预算、截止时间、工具与工作区边界由运行时强制执行 |
| Progressive Disclosure | 默认只暴露必要说明与紧凑工具 Schema；按需查询/召回 |
| Observable Execution | 请求、工具、控制权、预算、验证、取消与用量可追溯，未知不补零 |
| Reversible Control | 支持取消、回滚、恢复、交接与自动回切 |
| Default-off Experiments | 团队协作、升级锁、验证反馈 K2、记忆披露/视图等实验能力默认关闭 |

非目标：不训练模型；不强制固定模型角色、预测、评分、反思或自动提示词改写；不建设独立认知学习循环；不追求无证据的能力排行。

---

## 2. 总体架构

```text
                User objective / constraints
                           |
                 Model / External Policy
                           |
        +------------------+------------------+
        |                  |                  |
   Environment          Compute             Memory
   files / tools       consult / spawn      search / read
   tests / git         handoff / effort     write / revise / aggregate
        |                  |                  |
        +---------- Pi Harness / Runtime -----+
                   permissions / budget / state
                           |
                    Telemetry / Artifacts
                           |
                Evidence access via Memory

   External Eval Runner (opt-in, private) observes runs and supplies
   independent acceptance, hashes, counters and policy comparisons.
```

- **单一 Agent Loop**：复用 Pi 的观察—推理—行动—反馈循环，不定义必须执行的 Outer Loop。被动遥测、索引与确定性聚合可以自动运行，不等于模型反思。
- **状态与知识分离**：控制权、预算、会话、权限、队列和结算由 Runtime 持有；记忆只能提供历史/知识/假设，不能成为运行时状态权威，也不能提升指令优先级。
- **Runtime 与实验工具分离**：`tools/` 提供离线排程、门禁、审计与预览，不启动模型；隐藏评价器、私有夹具与原始轨迹不进入仓库或模型可见工作区。

Environment / Compute / Memory 是模型可调用的能力。维护代码时，按一次请求中**谁拥有事实、谁能看见、谁有权行动、谁付出计算**划分职责。下表是代码导航，不是四套新服务或第二个执行循环。

| 职责 | 权威来源与入口 | 不负责什么 |
|---|---|---|
| State 状态与证据 | `memory/store.ts` 的显式修订、`telemetry/verification.ts` 的历史检查、`state/evidence.ts` 的只读核对 | 不依据文本相似度合并版本，不决定把哪些事实放进提示 |
| Observation 当前可见信息 | `memory/views.ts` 的主体和回执、`memory/disclosure.ts` 的可选披露、`telemetry/provider-audit.ts` 的请求形状 | 搜索命中不等于完整读取；进入载荷不等于模型采纳 |
| Action 授权与执行 | `action/receipt.ts`、`extension.ts` 事件钩子、`tools/`、`runtime/workspace-guard.ts`、`runtime/handoff.ts` | 执行前重新确认控制；动作回执只记引用/摘要，不存正文或命令输出；工具成功不等于独立验收通过 |
| Compute 计算与结算 | `runtime/agent-manager.ts`、`adapters/pi-session.ts`、`resources/`、`runtime/task-envelope.ts`、`telemetry/usage.ts` | 独立推理、持续子会话、控制转移的生命周期不同；不默认选择路由 |
| 独立研究层 | 显式加载的 `adapters/memory-study.ts`、研究快照钩子、仓库根目录 `tools/`、`experiments/` | 不自动注册研究投影，不把隐藏验收或历史结论注入生产上下文 |

### 2.1 当前模块结构

```text
src/
├── extension.ts              Pi 扩展入口、环境配置、事件钩子、控制权切换、邮箱接入
├── config.ts                 FeatureConfiguration：telemetry/compute/memory/journal/prompt 解耦开关
├── config-env.ts             整数、正数、JSON/@file 解析及实时授权列表
├── errors.ts                 结构化错误类型
├── adapters/
│   ├── pi-session.ts         Pi 模型/受控子会话执行器（noExtensions、只读工具、Peer 上下文、终止用量回执）
│   ├── session-journal.ts    被动 Session Journal 采集
│   ├── study-profile.ts      032 研究配置校验、请求审计、单人升级与固定团队投递
│   ├── study-session.ts      研究状态发布、恢复与强制交接钩子（仅研究环境变量）
│   ├── study-hooks.ts        旧运行器兼容入口、单调时钟、请求摘要与 045 因果归因（生产入口不导入）
│   └── memory-study.ts       036 探针、044–045-B 的 M0–M7 出站投影（显式研究入口）
├── action/
│   └── receipt.ts            宿主动作回执：主体/控制代际、读写引用、证据、用量与缺失项
├── state/
│   └── evidence.ts           StateRef、Evidence、assessEvidence 宿主只读适配器
├── observation/
│   └── memory-wire.ts        读取结果形状解析、主体绑定、Completions/Responses 请求配对
├── context/
│   └── context-pack.ts       ContextPack、ArtifactRef、EvidenceRef 存储
├── resources/
│   ├── registry.ts           ComputeResource 注册、白名单、健康状态、时延/p50/p90、元数据覆盖
│   ├── budget.ts             RuntimeBudget：并发、请求、Token、费用预留
│   ├── effort.ts             推理强度解析与请求/回执档位审计
│   └── provider-status.ts    限流/超时/网络/供应商故障分类
├── runtime/
│   ├── executor.ts           执行器协议与 Agent/Consult/Spawn 接口
│   ├── agent-manager.ts      ComputeRuntime：调度、生命周期、交接、封存、升级锁、Peer 接入
│   ├── agent-meter.ts        子会话计量：分离启动、预留、请求和逐轮用量
│   ├── root-meter.ts         根请求计量：绑定资源与控制代际、核对终态、关闭无回执请求
│   ├── handoff.ts            单控制者锁、controlVersion、检查点、回滚、自动回切状态机
│   ├── task-envelope.ts      共享不可重置 TaskEnvelope、原子预留/结算、诊断快照恢复
│   ├── peer-mailbox.ts       任务隔离同伴邮箱、拓扑 ACL、去重/投递/撤销、时间线重放
│   ├── peer-snapshot.ts      固定团队只读公开文件快照（路径白名单 + SHA-256 校验 + 安全文件解析）
│   ├── review-gate.ts        v1.2：交付前只读边界对抗审查上下文/契约/预算门控
│   ├── inference-frame.ts    v1.2：有界局部推理帧（切片输入、契约校验、ContextPack）
│   ├── workspace-guard.ts    可选工作区越界/运行时窥探拦截与验证命令识别
│   └── worktree.ts           Git detached worktree 隔离、补丁提取与清理
├── telemetry/
│   ├── trace.ts              JSONL TraceEvent 记录、结算去重与汇总
│   ├── inference.ts          Consult 单次推理回执、Frame/Review 父事件关联
│   ├── usage.ts              用量归一化/合并、非缓存口径、终止回执校验、未知显式保留
│   ├── evaluation.ts         独立 Evaluation 质量信号协议
│   ├── verification.ts       工作树/检查器摘要、截断/变异检测、VerificationLedger
│   └── provider-audit.ts     适配后请求形状、工具哈希、角色序列、时钟/交接状态审计
├── memory/
│   ├── provenance.ts         来源权威、认知状态上限、作用域/时间窗检查、敏感信息脱敏
│   ├── store.ts              SQLite + FTS5 存储、修订/撤回/过期、删除传播与版本计数
│   ├── journal.ts            Session Journal 存储与 v0.5→v0.6 迁移
│   ├── indexing.ts           确定性遥测/产物/评价索引（零 LLM 调用）
│   ├── tokenize.ts           混合中英文/代码标识符分词（ASCII + CJK bigram）
│   ├── retrieval.ts          授权作用域 FTS5 检索与读取
│   ├── revisions.ts          视图与只读证据共用的修订链授权、唯一性与失效判定
│   ├── search-diagnostics.ts 会话级重复空检/命中诊断与边界失效缓存
│   ├── disclosure.ts         有界首次披露（counts / directory / recall / entity_counts）
│   ├── recall.ts             可选有界自动召回
│   ├── aggregation.ts        白名单只读确定性统计
│   └── views.ts              036 观察者快照、收据门控 Delta 与只读呈现审计层
├── policies/                 可选解耦策略（Cascade / ContextDistillation / BestOfN）
└── tools/
    ├── agents.ts             计算/控制/受限同伴工具注册
    ├── memory.ts             记忆工具注册（按模式门控）
    └── schema.ts             紧凑工具 Schema 辅助
```

---

### 2.2 只读证据接口

[assessEvidence](./src/state/evidence.ts) 只供宿主按需调用。`StateRef = { kind, scope, id, revision }` 将对象身份和观测版本分开。输入必须来自可信工具事件或会话账本，不能直接接受模型构造的授权对象。示例见[跨源测试](./tests/state-evidence.test.ts)。

```ts
// read 是原 memory_read 的 MemoryReadResponse，observedAt 是读取时间。
const fact = assessEvidence({ kind: "memory", store, viewer, read, observedAt });
const test = assessEvidence({ kind: "check", scope, ledger, checkId, current, allow });
```

- **先授权，再判定。** `viewer` 由宿主提供，`allow`、`allowEvidence`、`discloseRetraction` 须反映当前授权和能力模式。只读快照核对已知代际、项目、供应商、有效期及整条显式链，不创建观察者表或推进回执。检查由宿主把同一工作区/会话的账本与当前 `WorkspaceIdentity` 绑定到 `scope`，`allow(scope, checkId)` 在查账前执行。返回值不是可转交的授权凭据。
- **`undefined` 不披露。** 无权、删除、旧身份、记录不匹配、断链、分叉或检查 ID 不唯一时均不返回证据。没有可见的唯一版本时，不按时间戳选最新。`unknown` 则表示有权查看历史，但无法确认当前适用性。
- **记忆只证明版本。** `id` 是谱系根，`revision` 是实际读到的记录 ID；`currentRevision` 是授权链末端。替换、可披露的撤回或失效均为 `changed`，即使正文相同。`dependencies: null` 表示未解析外部依据；`current` 不表示内容真实、外部依据仍有效或本轮上下文仍有正文。此接口不处理 Journal 和搜索片段。
- **检查只证明当次结果。** `id` 是 `criterionRef`，`revision` 是 `checkId`；依赖是当时工作树和检查器的摘要。沿用 `VerificationLedger.assess` 的变化原因，缺少完整性声明、未执行、检查中变异或摘要不足时保守返回 `unknown`。`coverage` 描述版本核对范围，不等于测试覆盖率。无论是否过期，`check.outcome` 和 `check.coverageScope` 均保留原义。

例如，修订字段约定只改变该记忆的版本判定。旧测试仍可适用于尚未改动的代码，但从未证明它满足新约定。编辑代码后，旧检查的 `pass` 作为历史保留，当前适用性变为 `changed`。此接口不修改 K1/K2 输出。

### 2.3 观察旁路：确认过什么，本次又看得见什么

[观察解析](./src/observation/memory-wire.ts) 不注册 Pi 钩子。生产入口只从这里导入 `parseMemoryReadOutput`，不再为解析工具结果依赖研究投影模块。原研究导入路径保留兼容导出。

[研究适配器](./src/adapters/memory-study.ts) 提供 `auditMemoryObservation`，供已有 `MemoryViews` 的显式研究环境按**单条谱系、单次物理请求**调用。它只比较 M2/M5/M6/M7 的追加候选，不发送消息、不提交回执，也不替代授权清理。

1. 在可信 `tool_result` 处用 `captureMemoryRead(viewer, event)` 为成功读取生成临时关联凭据；仅在该会话内保存，不写日志。调用方负责把每次实际接收的请求和当前主体绑定，不能用派发前的计划代替接收端载荷。
2. `auditMemoryObservation({ views, viewer, lineage, reads, arm, wire })` 只读取已确认的有效正文基线。在同一只读快照内复核授权与修订。没有可用基线、已撤权、主体代际不匹配或不支持的载荷返回 `undefined`，不是“没有差异”。
3. `baselineBodyVisible` / `currentBodyVisible` 要求调用名、参数、唯一且有序的调用与结果、原始工具输出摘要和当前授权记录匹配。M5/M7 只因本次合格的新正文暂停。压缩后仍可比较追加候选，但不重造旧工具消息。
4. 只记录返回的布尔值、计数与 `difference`。`sent`、`revisionOnly`、`withCurrentValue` 分开计数；撤回没有新值。核对指定角色的消息字节与尾部位置，区分缺失、额外、重复、错位和内容不符。不同于[归档复算](./docs/research-index.md)，未匹配的内容不计为已验证的新值。这些信号均不能证明模型采纳。

示例：[双协议矩阵](./tests/memory-observation.test.ts) · [Pi 本地 HTTP 回环](./tests/memory-views-host.test.ts)。

### 2.4 迁移边界

| 状态 | 可核验的退出条件 |
|---|---|
| 已建立兼容基线 | [扩展测试](./tests/extension.test.ts) 固定默认 15 个工具的描述与 schema、增量提示和一份模拟请求；[研究索引](./docs/research-index.md) 指向原报告及勘误 |
| 已提供双源只读核对 | [状态测试](./tests/state-evidence.test.ts) 覆盖无关写入、依赖变化、未知、撤权与删除；未把适配器接入默认派发 |
| 已提供旁路观察（仅显式调用） | 双协议离线测试与本地回环覆盖请求未改动、重试不叠加、删除不再现、主体隔离、未知回执不推进基线；不采集生产请求 |
| 单次推理回执已接入 | Consult、Frame、Review 在执行器调用边界对齐来源、错误和用量。覆盖重试、并发取消、迟到用量和预算拒绝；不把执行器内部不可见的重试当作已测量 |
| 子会话逐轮对账已接入 | 普通与受限子会话分开核算启动、预留、请求和用量。取消、交接封存不扣未派发的预留；不将单次推理回执直接套用到整个会话 |
| 根请求与控制转移已对账 | 保留现有交接状态机。在 Pi 可观测边界逐次核对根请求、失败重试和回切；控制转移本身不计推理 |
| 研究入口已隔离 | 普通配置不注册 032 研究钩子，不加载 045 归因、记忆投影或固定工作流。保留旧运行器导出、环境变量和快照格式，研究快照写盘不参与控制切换事务 |
| 动作回执已接入宿主 | 文件、记忆、子 Agent、控制转移和 shell 动作统一绑定实际主体、控制代际、读写引用、证据与缺失项；交接批次不再允许并行旁路；默认工具输出不变 |

---

## 3. 计算资源与 Runtime

### 3.1 ComputeResource

`src/resources/registry.ts` 以资源 `id = provider/model` 标识，一个资源包含：

- `provider`、`model`、`revision?`、`effort?`、`harness`;
- `capabilities`：`contextWindow`、`maxOutputTokens?`、`modalities`、`toolCalling`;
- `supportedEfforts?`、`toolCapabilities?`;
- `availability`：`available|degraded|offline`、`concurrencyLimit?`、`availableSlots?`、`recentFailure?`;
- `quota`：`token|request|subscription`，状态 `abundant|limited|scarce|exhausted|unknown`，明确 `confidence` 与是否 `simulated`;
- `latency?`：观察或模拟的 `p50Ms`/`p90Ms`/`sampleSize`;
- `cost?`：明确计价基准 `basis`、`estimated` 与每百万 Token 的 input/output/cacheRead/cacheWrite 价格；
- `notes?`：可修订说明。

Registry 负责白名单过滤、连续失败降级/离线与恢复、延迟样本聚合；`ADAPTIVE_PI_RESOURCE_METADATA` 允许操作者覆盖元数据，不伪造真实计费。

### 3.2 工具与执行关系

| 工具 | 关系 | 行为 |
|---|---|---|
| `list_models` | 查询 | 默认仅返回授权 `id`；`verbose` 返回能力、费用、额度、延迟等 |
| `get_resources` | 查询 | 返回资源状态、预算/包络快照与控制状态 |
| `consult_model` | 独立推理 | 无工具、无工作区的单次请求；受预算/权限约束 |
| `spawn_agent` | 委托 | 创建独立 Pi 子会话；默认只读；支持 context/artifact/memory 引用、worktree 隔离、limits |
| `wait_agents` | 等待 | 等待指定 Agent 结束；超时不自动取消 |
| `inspect_agent` | 查询 | 查看状态、用量、未知计量、失败类别、产物与未解决问题 |
| `cancel_agent` | 取消 | 中止并等待清理与用量结算 |
| `send_message` | 通信 | 旧路径向运行中子 Agent 发送 followUp/steer；启用受限邮箱后切换为邮箱投递 |
| `set_next_effort` | 调整 | 调整当前会话后续轮次推理强度并记录解析/载荷/回执档位 |
| `handoff` | 控制权转移 | 事务性控制权交接、检查点、回滚与 `on_failure`/`on_completion`/`explicit` 回切 |
| `list_peers` / `wait_messages` | v1.1 受限同伴 | 仅当 `ADAPTIVE_PI_PEER_COMMUNICATION != off` 时注册；见第 5 节 |
| `review_diff` | v1.2 交付前审查 | 仅当 `ADAPTIVE_PI_PREDELIVERY_REVIEW=tool_only` 时注册；只读公开 diff/改动文件，输出结构化 findings |
| `run_frame` | v1.2 局部推理帧 | 仅当 `ADAPTIVE_PI_INFERENCE_FRAMES=1` 时注册；支持单帧或最多 4 路并发 `frames[]`，只读文件切片并返回 `ContextPack` |

**子会话权限**：

- `workspace="readonly"`：仅 `read`/`grep`/`find`/`ls` 及获准同伴工具；
- `workspace="isolated"`：需要 Git 仓库，创建 detached worktree，结束后提取修改文件与 `.patch` 产物并清理；
- `workspace="shared"`：默认仍只读，写入需显式授权 `edit`/`write`；
- 子会话禁止 `bash`、`allowNetwork: true` 与递归 `spawn_agent`，始终 `noExtensions: true`，不加载用户扩展、技能或提示模板；
- **上下文文件的实现边界**：不能把 `noExtensions` 当作 `noContextFiles`。常规子会话[单独创建加载器](./src/adapters/pi-session.ts#L327-L337)，不继承根端的 `noContextFiles`；[ENV-0 合成核对](./experiments/reports/v1.10-env0-access.md)中，根端关闭上下文文件后，`readonly` 和 `isolated` 子端仍在首轮系统文本看到项目 `AGENTS.md`。旧文所称“不加载上下文文件”不能作为现有隔离保证。若要求排除该来源，须先单独验证子端输入；本勘误不授予任何新传输权限。
- `PiExecutor` 使用独立 in-memory Session，父级不能通过提示词扩展子会话权限。

### 3.3 可变控制权与 Handoff

- **单控制者**：同一 `taskId` 同一时刻只有一个 `activeControllerId`；状态保存在 `TaskControlManager`（`TaskControlState`）。
- **事务性切换**：`transfer()` 校验 `controlVersion`、单 pending return 约束、权限与预算；先保存不可变 `HandoffCheckpoint`，调用宿主切换模型/档位，成功后递增 `controlVersion` 并生效，失败则回滚前一状态。
- **检查点字段**：原始目标、约束、仓库版本/工作区及摘要、已完成动作、已验证事实、未解决问题、剩余预算快照、产物/上下文引用、来源与目标资源/档位。
- **返回契约**：
  - `explicit`：仅显式调用返回；
  - `on_failure`：目标终止失败或目标资源额度耗尽时，在 Pi `agent_before_settle`/`turn_end` 边界尝试回切（受 `recoveryLimit` 限制，默认 1）。全局预算或截止耗尽、源资源额度耗尽或撤权时不回切；
  - `on_completion`：目标正常停止后自动回切（交互 TUI 下拒绝，避免目标输出绕过返回控制者直接展示）。
  - 自动回切生成新的 `controlVersion`、清空 `pendingReturn`、按 `(taskId, handoffId, controlVersion, terminalEventKey)` 去重，不递归创建新的自动返回租约。
- **宿主控制权状态消息**：在 `context` 钩子仅当交接导致控制版本切换时注入 `adaptive-pi-controller-transition` 状态（前任/现任控制者、controlVersion、returnPolicy、剩余期限、pendingObjective、约束），明确“已转交给当前执行者”。审计模式下该状态附在匹配的工具结果中，避免被适配成新的用户发言或由模型伪造。
- **封存与锁定（默认关闭）**：`ADAPTIVE_PI_HANDOFF_SEAL_CHILDREN=1` 在交接提交前取消并封存活动子会话；`ADAPTIVE_PI_POST_UPGRADE_LOCK=1` 在升级后禁止继续扩员/主动再转交。单人升级 study 模式通过 `ADAPTIVE_PI_UPGRADE_TARGET/EFFORT` 限制目标、档位 `low`、一次 `on_failure`，无额外咨询/扩员。

### 3.4 Agent 结果与使用量语义

`AgentView` 包含 `agentId`、`traceId/spanId`、`resourceId`、`status`（`running|completed|failed|blocked|cancelled|timeout`）、`sessionId`、`summary`、`artifacts`、`evidence`、`unresolvedIssues`、`usage`、可选 `usageIncomplete`/`unknownUsageRequests`/`failureCategory`/`errorCode`。完成状态不等于任务正确性。

- 用量以 `UsageRecord` 记录：`inputTokens`、`outputTokens`、`cacheReadTokens`、`cacheWriteTokens`、`reasoningTokens`、`totalTokens`、`costUsd`、`durationMs` 与可选 `rawUsage`。
- **非缓存口径**：`non_cached = input + output + cacheWrite`（不含 `cacheRead`）；默认子 Agent Token 预算采用非缓存口径，避免缓存命中触发误中止。
- **未知不补零**：缺失用量字段为 `undefined`；`unknownTokenEvents`/`unknownCostEvents` 显式计数。受限团队同伴按实际派发计账：工具执行期间不预扣下一假设请求；取消/超时/重试各自只结束当前派发。若能从 Responses `response.completed` 或 chat-completions 最终 usage 块取得一致的非零计数回执，可记 `terminal_receipt`；否则记 `unknown` 并保留缺失尾部，绝不把空用量并入已有已知轮次。
- 失败分类区分限流、网络、超时、供应商错误与模型失败；敏感错误信息经脱敏。

---

## 4. 预算、截止时间与遥测

### 4.1 TaskEnvelope（全局不可重置预算）

`TaskEnvelopeTracker` 覆盖根会话、子 Agent、consult、重试、交接与回切：

- 固定字段：`startedAt`、可选 `deadlineAt`、`limits`（`maxRequests`、`maxAgents`、`maxConcurrency`、`maxTotalTokens`、`maxNonCachedTokens`、`maxCostUsd`、`resourceLimits` 按资源 ID）。
- **原子预留**：`reserveRequest`/`reserveModelRequest` 同时校验全局与资源级限制，并计入在途预留，防止并发成员超卖；`recordTurnUsageOnReservation` 更新部分用量；`settleReservation`/`releaseReservation` 最终结算/释放。
- **保守请求上界**：`reserveModelRequest` 按 `contextWindow + maxOutputTokens`（或双倍 context）计算非缓存/Token 预留上界，受费用上限约束时要求可验证的计价基准，不估算未知价格。
- **未知尾部保守阻断**：资源或全局出现未知 Token/费用事件时，对应上限采用保守阻断，避免未知尾部穿透硬预算。
- **诊断快照**：`diagnosticFork()` 只在静默工具边界（60–90s、无在途预留、无子调用、无未知事件）复制预算状态到两条模拟路径；`restore(snapshot, resumeAt)` 在独立分支恢复已耗时间与剩余预算，重基分支时钟但绝不重置为完整 300s（见第 8.2 节）。

### 4.2 Trace 与 Evaluation

- `TraceEvent`：`traceId`、`spanId`、`parentSpanId?`、`taskId`、`agentId?`、`resourceId?`、`type`、`startedAt`、`endedAt?`、`usage?`、`status`、`artifactRefs?`、`metadata?`。
- 事件覆盖：`root_request`/`peer_request`、`root_inference`/`agent`/`inference`（Consult）、工具/记忆/验证、`evaluation`、`handoff`/`handoff_return`、`peer_lifecycle`/`peer_message`/`peer_activity`/`peer_wait`、`workspace_guard_blocked` 等。
- `JsonlTraceRecorder` 追加 JSONL；`replayTeamTimeline` 仅凭 Trace 无状态复算控制版本、成员生命周期、并行活跃重叠 `activeOverlapMs`（排除等待）、消息入队/投递/拒绝/过期及资源费用。
- `Evaluation`：`targetId`、`artifactRevision?`、`outcome=pass|partial|fail|unknown`、`source`、`criterionRef?`、`evidenceRefs`、`evaluatorId?`、`evaluatorVersion?`、`observedAt`。执行状态、门禁、产物正确性、用户接受与证据充分性分别记录，不合并成未经验证的成功标签。
- `auditProviderPayload` 只记录适配后请求形状、工具 Schema 哈希、消息角色序列、时钟与交接状态位置，不记录提示/正文。

#### 单次推理怎么对账

[InferenceReceipt](./src/telemetry/inference.ts) 表示一次 `ComputeExecutor.consult` 调用的终态。以 `inference.spanId` 区分派发；相同 `parentSpanId` 下的显式重试有不同的 `spanId`。宿主可用 `onReceipt` 观察标准化字段，不向模型返回额外字段。执行器调用不等于已确认的供应商 HTTP 请求；执行器内部重试与未返回的尾部用量不作推断。

| 情况 | 推理结算 | Frame / Review 摘要 |
|---|---|---|
| 权限或预算在执行前拒绝 | 不扣请求或用量，不生成派发回执 | `rejected`，调用数 0 |
| 成功返回，但内容契约不合格 | 计 1 次，按实际用量结算 | 契约状态单列，不能把推理完成当作通过 |
| 已派发，失败、取消或超时 | 计 1 次。缺失用量时两本预算均记录未知，显式硬上限下保守阻断。执行器迟到的用量可以结算，不能将取消改判为成功 | 调用数 1，关联同一错误类别与计量状态 |

`inference_frame` 和 `pre_delivery_review` 是父事件，`metadata.inferenceSpanId` 指回子派发，共用 `traceId`。父事件为兼容已有读取器保留 `usage`，但标记 `metadata.usageAccounting = "summary"`。不能直接对所有事件的 `usage` 求和。`summarizeTrace` 和团队时间线跳过父摘要并按派发 ID 去重；SQLite 保留两类记录，默认聚合和延迟采样排除摘要，显式按类型可查。旧档案未带此标记，不猜测历史关联；复算单次咨询时应直接选 `type=inference` 的终态，而非混合不同事件类型。

可执行例子：[单次、重试与硬限额](./tests/runtime.test.ts) · [并发取消与三方对账](./tests/inference-frame.test.ts) · [审查回环](./tests/review-gate-host.test.ts)。

#### 根请求与交接怎么对账

[RootMeter](./src/runtime/root-meter.ts) 在 `before_provider_headers` 为串行根请求分配 `spanId`，绑定资源、`controlVersion`、交接 ID 与任务预留。普通路径预留一个请求槽，研究路径保留 `reserveModelRequest` 的保守上界。交接不重置 `TaskEnvelope`，也不将根请求再扣入子计算的 `RuntimeBudget`。

- 匹配的 `message_end` 只结算一次；若下一次派发、运行结束或关闭时仍无终态，单独记录上次请求。全零占位不算测量。有效终止流回执可以恢复 Token 用量，但不能推断价格。无请求头钩子的旧宿主保留被动消息计量，不能据此推断底层重试。
- `handoff_return` 成功、`root_request` 进入请求钩子、`root_inference` 完成是三件事。请求审计和回切后的首次请求通过 `metadata.inferenceSpanId` 关联推理；进入钩子不证明供应商已收到，审计明确拒绝的载荷释放预留。`summarizeTrace` 和 SQLite 模型延迟采样排除控制事件与审计事件，通用事件查询仍可查看。子会话的 `requests` 按领取次数计算，完成/失败状态按会话计。
- Pi 在 `agent_before_settle` 前可能已自动重试。若 `turn_end` 时目标已无额度，必须先阻止下一次目标请求。只有 `on_failure` 且原有授权和预算检查通过才回切。错误轮次若未自动在源模型继续，在结算边界只补一次继续指令，不重复提交交接或生成返回简报。

可执行例子：[重试、额度与失败回切](./tests/handoff-host.test.ts) · [请求槽、终止回执和重复结算](./tests/root-meter.test.ts) · [五次本地 HTTP 请求逐条核对](./tests/team-upgrade-host.test.ts)。

#### 子会话怎么对账

[AgentMeter](./src/runtime/agent-meter.ts) 按子会话串行匹配 `claimRequest` 与 `onUsage`。启动占用一个 Agent 名额，**不另算一次推理**。普通会话在执行工具前可用 `reserveNextRequest` 预留下一轮；受限同伴在工具期间释放任务请求槽。Pi 在 `before_provider_headers` 重新检查截止时间与预算，成功领取才扣次。尚未领取的预留在退出时释放，不产生未知用量。会话中途核对上限时要同时看已用和预留，不能把两者都当成已发送。

- 两本预算逐轮消耗本会话的预留，其他会话不能挪用。一个已领取请求在重试或退出前没有用量回执，就记一次未知；已有轮次保留为下界。普通和受限路径都能从经过校验的终止流事件恢复取消用量，不从全零占位符推断免费。
- `agent` 终态的 `metadata.requestClaims` 是执行器领取次数，不是 Trace 行数，也不保证所有底层 HTTP 重试均可见。`unknownUsageRequests` 标记缺失完整 Token 计数的请求；费用缺失在两本预算中独立计数。普通会话失败时继续保守标记 `usageIncomplete`。
- 多轮执行器须逐轮报告，最终汇总不重复入账。兼容只提供一次结果用量的旧执行器；无领取、无计数的本地结果不计请求。交接封存只释放未领取的预留，已经发生的成本仍属于原任务。

可执行例子：[双预算与并发](./tests/agent-meter.test.ts) · [本地 HTTP 工具循环和取消](./tests/cancellation-usage.test.ts) · [交接封存](./tests/peer-mailbox.test.ts)。

### 4.3 动作回执与重新授权

[ActionObserver](./src/action/receipt.ts) 在 Pi 工具边界记录 `type=action` Trace 事件，不修改模型可见输出，也不写入模型可查的事件聚合。每条回执绑定工具调用 `toolCallId`、实际提交时的 `resourceId`、`controlVersion`、最终控制代际、`reads`/`writes`（file、memory、agent、control）、`evidenceRefs`、已知用量、`missing` 与错误类别。`properties` 只是回执完备性，不代表产物正确性。

| 情况 | 回执与边界 |
|---|---|
| 工具执行并成功 | `completed`，`executed=true`；文件/记忆/子 Agent 引用来自输入参数或可信结果详情 |
| 工具执行后报错 | `failed`，错误类别为受限枚举，不含异常文本或输出 |
| 执行前被阻止、参数无效或取消 | `rejected` / `cancelled`，`executed=false`，`missing` 包含 `not_executed`，不产生检查证据 |
| shell 命令或未收回结果 | 外部副作用允许部分依赖（`untracked_side_effects`）；无终态时显式 `unknown`/`result_unobserved`，不补零 |
| 交接成功 | 原主体与控制版本保留在回执中；`controlChanged=true`，记录目标控制引用与新版本 |

所有写操作在执行前重新检查当前控制版本和主体；`handoff` 必须是当前 assistant 批次的唯一工具调用，避免并行批次中的旧控制者操作在交接后继续生效。工具执行成功、公开检查 `Evaluation` 与产物验收仍是独立记录；检查记录通过 `check:<id>` 关联回执。Trace 中路径在工作区外时只保存稳定摘要，命令、文件内容、记忆正文与异常文本不进入动作事件。

可执行例子：[引用与缺失项](./tests/action-receipt.test.ts) · [本地 Pi 文件/记忆/检查/阻断](./tests/action-host.test.ts) · [交接竞争与回执](./tests/handoff-host.test.ts)。

### 4.4 VerificationLedger（工作树验证账本）

`computeWorkspaceIdentity(cwd)` 计算：

- Git 提交 revision；
- `worktreeDigest`：遍历源码/未提交编辑/未跟踪文件（忽略 `.git`、`.adaptive-pi`、`node_modules` 等）并计算内容 SHA-256；超过 2,000 文件、大文件（>2MB 退回 size+mtime）或不可读文件时明确标记 `digestComplete=false`、`truncated`、`omittedFiles`、`metadataFallbackFiles`；
- `testDigest`、`configDigest`、`lockfileDigest` 与 `environmentSummary`。

`VerificationLedger.record()` 记录验证命令（source、criterionRef、命令摘要、执行前后工作树/检查器摘要、退出码、outcome、failureKind、counts、coverageScope、证据引用、时间）。`assess(currentIdentity)` 判定：

- `current`：工作树与检查脚本摘要均匹配；
- `stale_checker` / `stale_artifact`：检查器或产物发生变化；
- `needs_reverification`：`worktree_scan_truncated`、`incomplete_digest`、`pre_snapshot_missing`、`artifact_mutated_during_check`（执行期间文件被改）。

默认 `K1`：只后台记录，不向模型注入。`ADAPTIVE_PI_VERIFICATION_EVIDENCE=summary`（`K2`）才把最新事实摘要附加到编辑工具结果，且始终说明覆盖不完整/未声明检查，不声称全树已验证。

---

## 5. v1.1 受限同伴协作与升级控制（默认关闭）

所有 v1.1 团队/升级开关保持默认关闭，不改变默认工具、提示词、权限或计费路径。

### 5.1 固定团队与不可变公开快照

- 通过 `ADAPTIVE_PI_FIXED_TEAM_SIZE`（`2`/`4`）与 `ADAPTIVE_PI_PEER_COMMUNICATION` 组合启用固定团队；含根共 `2` 或 `4` 人，同时启动。根独占写入、公开检查与最终交付；其余成员只读。
- 固定团队启动前必须提供 `ADAPTIVE_PI_PEER_FILES`（相对路径 → SHA-256 JSON）与共享 `TaskEnvelope` 截止时间，且关闭记忆、Journal、观测索引与 K2，避免额外可见信息污染。
- `PeerSnapshot` 在构造时校验每个路径：必须位于根工作区内、非符号链接普通文件、内容 SHA-256 匹配；子会话物化只读临时快照（文件 mode 0400），不复制日志、`.git`、凭据或隐藏答案。`peerPathAllowed` 只允许相对公共路径。

### 5.2 PeerMailboxCoordinator

- 拓扑：`none`、`terminal_only`、`bidirectional`、`root_star`、`all_directed`；固定团队 W2 使用 `terminal_only`，W3 使用 `bidirectional`。
- 成员登记强绑定 `taskId`、`peerId`、`role`、`resourceId`、`provider`、`controlVersion`，宿主不接受模型自报身份。
- 消息字段：`messageId`、可选 `clientMessageId`、`from`/`to`、`sequence`、`controlVersion`、`snapshot?`、`text`、`refs`、`enqueuedAt`、`deliveredAt?`、`status`（`enqueued|delivered|expired|revoked|rejected`）。
- ACL：同任务可见；兄弟成员直连仅允许 `all_directed`/`root_star` 约定拓扑；跨供应商自由文本交流被禁止；引用（refs）在发送/投递时重新校验授权与快照哈希。
- 幂等与生命周期：`(taskId, fromPeerId, clientMessageId)` 去重；收件人退出/取消/撤权时唤醒等待并过期/撤销未读；所有等待受共享截止时间截断；私有未发布产物不离开成员私有区。
- 自动投递：模型工具结果后或 `wait_messages` 共享游标将未读消息以明确“不可信数据、非用户指令”的标签封装给模型；消息不伪装为用户发言。
- `replayTeamTimeline` 提供离线确定性重放（控制版本、成员状态、活跃重叠、消息计数、缺失用量与资源费用）。

### 5.3 排版安全与取消计量

- `ADAPTIVE_PI_DISABLE_SIDE_CHANNELS=1` 禁用旧 `steer`/`followUp`、实时摘要/产物旁路，受限同伴必须走 PeerMailbox 或明确终态报告；
- 同伴请求按实际派发原子预留共享预算；取消时 `PiExecutor` 先关闭当前派发，能拿到有效终止回执则合并计量，否则显式标记未知；`agent` trace 事件保留 `usageIncomplete`/`unknownUsageRequests`；
- `agent_before_settle` 时根终止触发撤权、取消活动子会话与结算；消息投递/活动重叠/取消事件均进入 Trace。

### 5.4 升级与回切控制

- **单次受控升级**：`ADAPTIVE_PI_UPGRADE_TARGET` 限定授权目标，`ADAPTIVE_PI_UPGRADE_EFFORT=low`；只允许一次 `on_failure` 交接，禁止额外咨询、扩员或再次主动转交（`prohibitPostUpgradeSpawn/ProhibitFurtherVoluntaryTransfers`）。
- **交接封存**：升级/显式开启封存时，先取消并等待活动子会话结算，再提交控制权切换；旧版本未读消息随控制版本前进失效。
- **宿主控制权状态**：见 §3.3；保证目标模型收到明确控制权转移而非误以为自己是原根。
- **Study 运行器接口（默认关闭，仅研究）**：
  - `ADAPTIVE_PI_STUDY_STATE_FILE`：在消息结束、自动回切提交后及运行结束时原子发布内部状态快照（control、envelope、verification records、originalObjective）。写盘不参与模型切换事务，失败由 Pi 报告，不会回滚已切换的控制者。含 pendingReturn 或进行中预留的诊断快照不能用来恢复分支；
  - `ADAPTIVE_PI_RESTORE_STATE_FILE` + `ADAPTIVE_PI_RESTORE_RESUME_EPOCH_MS`：从静默快照恢复控制状态、预算计数、验证账本与原始目标，按分支起始时间重基已耗/剩余预算；
  - `ADAPTIVE_PI_STUDY_FORCE_HANDOFF=1`（在配置升级目标时）：注册 runner 专用斜杠命令，由宿主运行器在静默工具边界触发一次真实 `handoff`，替代模型自主调用，并要求禁止二次转交。
  - 这些开关不改变普通生产路径；未设置环境变量时扩展行为与基线一致。

### 5.5 观察者记忆视图（MemoryViews，experiment-only）

`src/memory/views.ts` 仅由显式构造使用（默认不注册工具、不注入提示）：

- 观察者身份由 `(project, session, member, branch, provider, model, domain)` 组成；上下文/授权代际变化冷启动，控制版本前进时丢弃旧在途展示。
- 只对已确认的展示/读取基线计算净变化；基线指向不可变记录/字段，不复制正文；沿唯一、授权且显式的替换链求净变化，不按时间戳排序修订；仅同键结构化值可展示前后值。
- 撤回不等于命题为假；适用期结束与保留期删除分开处理。
- 单次最多 4 项、960 个 Unicode 码点（含封装），放不下整项延后；授权过滤先于格式化；硬删除触发器同步清理展示引用/FTS。
- `memoryStudyProbe` 仅用于本地回环测试/私有研究运行器，通过最终适配载荷匹配与有效模型响应确认展示；未确认不推进基线。
- 当前状态：被动记忆 Delta 推送在 037/037-K 实验中无行为采纳证据，生产/后续矩阵不启用；`MemoryViews` 仅保留为只读上下文呈现审计基础设施。实验细节见 [experiments/README.md](./experiments/README.md)。

---

### 5.6 v1.2 默认关闭原语（experiment-only）

所有 v1.2 新增能力默认关闭，未显式开启时工具表、系统提示、上下文投影与计费路径与 v1.1.0 保持一致：

- **上下文原地失效覆写（方向 A，`ADAPTIVE_PI_MEMORY_INPLACE_SUPERSESSION=1`）**：`MemoryViews.computeInplaceSupersessions` 基于观察者已确认基线（`memory_presentations`）与显式修订链计算过期记录；宿主 `context` 出站投影仅将命中失效的 `memory_read` 工具输出原地替换为 `superseded_in_projection` 投影（保留记录 ID、旧值/当前值、修订 ID 与 `changeKind`），不附加处方式指令；硬删除/不可见记录同步清理对应工具输出与 assistant toolCall。SQLite 原始历史、Session Journal 与 Trace 源记录永不被篡改，Trace 单独记录 `memory_inplace_rewrite` 事件（`memoryInplaceRewrites` 计数与 `toolCallIds`）。无变化时出站载荷字节级不变。
- **交付前轻量边界对抗审查（方向 B，`ADAPTIVE_PI_PREDELIVERY_REVIEW=off|tool_only|gate`）**：`VerificationLedger` 记录当前 `worktreeDigest` 是否通过最近公开检查以及是否已占用该摘要的交付前审查（同一摘要至多 1 次）。`src/runtime/review-gate.ts` 只收集原始需求、公开 `git diff`（按允许路径过滤）、改动源码完整内容与最近公开检查输出，显式排除隐藏目录、`check.py`、符号链接与越界路径；TypeBox 输出 `{ findings, verdict }` 最多 3 条含路径/行号/可复现边界条件的具体反例，拒绝泛泛建议；单次 1 请求、独立超时上限 35s、严格从共享 `TaskEnvelope` 扣减预算，剩余期限 `<60s` 自动跳过。`tool_only` 注册只读工具 `review_diff`；`gate` 在“公开检查通过 + 最近尝试无工具调用结束 + 剩余 ≥60s”时由宿主自动执行一次并以宿主数据消息反馈根模型，由根模型自主决定是否修补。
- **有界局部推理帧（方向 C，`ADAPTIVE_PI_INFERENCE_FRAMES=1`）**：`InferenceFrameRunner` 接收显式文件/行号切片、局部目标与 `contract`（`invariants`/`call_graph`/`interface_constraints`/`custom_schema`），复用 `PeerSnapshot` 的工作区边界与非符号链接校验读取公开源码切片，经共享 `TaskEnvelope` 原子预留/结算扣减一次有界请求，输出经 TypeBox 校验并封装为 `ContextPack`（含 `resourceId`、实际 `meteredIO`、截断标记与契约校验状态）。基于 `043` 非矩阵 Flash-low 吞吐 canary（4k/8k/12k tokens 输入切片，结构化一次通过 5/5，p95 延迟 19.9–39.3s），单帧切片上限收敛为 8 文件 / 单文件 8,000 字符 / 总计 32,000 字符 / 300 行，独立超时默认 75s、硬上限 90s（并仍受共享 `TaskEnvelope` 截断），结构化输出默认 `maxTokens=6000`。`043` 真实切片执行发现 Flash `low` 推理会耗尽输出预算/超时，最终 12 格在 Frame `effort=off` 下运行并触发 STOP 冻结经济性主线；`run_frame` 保持默认关闭。`run_frame` 支持单个 Frame 或最多 4 路并发 `frames[]`，结果按序聚合；`043` 清单先冻结并发 ≤2 与格间冷却 65s；取消/失败无回执时在包络中显式记未知用量，不补零。

---

## 6. 统一记忆系统

### 6.1 类型与权威边界

| 类型 | 内容 | 写入与修订 |
|---|---|---|
| `observation` | 实际用量、工具结果、用户反馈、版本、测试 | 可信 Runtime/事件接入；模型只读 |
| `episodic` | 任务索引、事件关联、产物、阶段与解释 | 原始事件只读；模型可新增带来源描述 |
| `semantic` | 项目知识、偏好、能力假设、一般经验 | 用户/模型可写、修订、否定；保留来源与历史 |
| `procedural` | 命令、脚本引用、方法与可复用策略 | 用户/模型可更新；执行需重新授权 |

每条记录包含来源（`runtime|user|model|external`，`actorId?`、`eventRef?`）、认知状态上限（`observed|reported|hypothesis|unknown`）、作用域（项目/会话/资源/供应商等）、证据引用、时间有效窗（`effectiveFrom?`/`effectiveUntil?`/`repositoryRevision?`/`branch?`）、创建/修订/撤回/过时状态。存储层强制认知状态上限：

- `runtime` 默认且仅允许 `observed`；
- `user` 默认/允许 `reported`（不可伪造 `observed`）；
- `model` 默认 `hypothesis`，仅允许 `hypothesis|unknown`（不可冒充 `reported|observed`）；
- `external` 强制 `unknown`。

证据引用与原始观测不可由模型改写；删除/保留期清理是追加式存储的受控例外，必须传播到 FTS、缓存、派生统计和 MemoryViews 引用。

### 6.2 存储、索引与检索

- SQLite（Node 内置 `node:sqlite`）保存 `memory_records`、`memory_links`、`memory_revisions`、`event_index`、`artifact_index`、必要视图/呈现记录；数据库路径 `ADAPTIVE_PI_MEMORY_DB`（默认 `.adaptive-pi/memory.sqlite`，支持 `:memory:`）。
- FTS5 检索结合结构化过滤（kind、作用域、时间、供应商授权、认知状态）；`tokenize.ts` 对混合中英文/代码标识符使用 ASCII 词元拆分与 CJK 二元切分（bigram），避免 `unicode61` 合并连续中文句子。
- `indexRevision` 控制 FTS/检索缓存失效；`deletionRevision` 独立跟踪删除/过期/撤回清理，使搜索诊疗缓存（`SearchDiagnostics`）不因子无关写入重置，同时权限/主体/删除变化时立即隔离清理。
- 默认项目内隔离；跨项目、跨供应商读取与传输必须重新授权；检索结果一律视为数据，不提升指令优先级。
- 嵌入/向量库不是当前依赖；只有实证表明 FTS 不足时才评估。

### 6.3 工具与能力模式

| 工具 | 作用 |
|---|---|
| `memory_search` | 按全文、类型、作用域、时间搜索授权记录与证据引用，附重复空检诊断 |
| `memory_read` | 按 ID 读取完整授权记录、来源、关联与修订历史 |
| `memory_write` | 写入 `episodic|semantic|procedural`；服务端强制 `source.type="model"`，不可写 `observation` |
| `memory_revise` | 对可编辑记录执行 `supersede|retract|mark_obsolete|link`；不可修改运行时观测 |
| `memory_aggregate` | 白名单字段只读确定性统计（`events|evaluations`），输出样本量、未知数、缺失用量与引用 |

运行模式（`ADAPTIVE_PI_MEMORY_MODE`）：`off`（M0）/`knowledge`（M1：通用记录读写，不开放历史遥测查询）/`observations`（M2：增加客观历史事件与验收证据）/`full`（M3：增加只读聚合）/`auto_recall`（M4：增加有界自动召回）。后台被动遥测在所有模式（含 M0）均记录，但不向模型暴露。

### 6.4 Session Journal、披露与自动召回

- `SessionJournal`（`ADAPTIVE_PI_JOURNAL_MODE=off|refs|indexed`）被动采集用户提示与助手工具摘要，运行时强校验 source actor、排除 thinking 块，并避免当前提示自召回；支持 v0.5→v0.6 SQLite 幂等迁移与 `.v05.bak` 备份。
- `MemoryDisclosure`（`ADAPTIVE_PI_MEMORY_DISCLOSURE=off|counts|directory|recall|entity_counts`）首次用户轮次有界披露，受 `disclosureMaxChars` 限制；`recall` 附件按读取时的授权/索引版本重过滤。
- 自动召回（M4）对知识类与 `observation` 做类型均衡、去重、来源/认知状态标记与条数/字符硬上限；经隔离 `CustomMessage` 或受控系统段投递，不写成用户指令。`ADAPTIVE_PI_RECALL_DELIVERY=system|message`；跨供应商或删除记录在 `context` 阶段重新过滤/排除。
- 召回只是可见信息，不自动选择模型、不强制查询、不修改生产默认策略。

### 6.5 聚合与统计边界

`MemoryAggregation` 仅接受白名单字段，返回样本量、未知/缺失计数、p50/p90 延迟、供应商失败率、返工与验收通过率及代表引用；拒绝任意 SQL、越权字段或跨授权范围聚合。小样本/选择偏差必须显式说明；已选策略结果不代表未选反事实。

---

## 7. 可选策略与系统提示词

生产入口只负责组合 Pi 钩子与运行时。新增研究流程应先明确启用条件、可修改的请求内容和关闭后的兼容基线：

- [study-profile.ts](./src/adapters/study-profile.ts) 解析既有 032 清单。默认不注册任何研究处理器；仅审计时不改请求，时钟单独启用。升级要求显式授权，执行时重新核对实时名单。固定团队只在满足快照、拓扑与历史隔离要求时启动。
- [study-session.ts](./src/adapters/study-session.ts) 管理研究快照和强制交接命令；关闭遥测不会关闭已启用的研究权限检查。旧运行器仍可从 [study-hooks.ts](./src/adapters/study-hooks.ts) 导入这些接口、单调时钟和写入归因工具。
- 维护验证：[入口依赖与研究配置矩阵](./tests/study-profile.test.ts)、[默认工具与请求基线](./tests/extension.test.ts)、[本地宿主升级](./tests/team-upgrade-host.test.ts)、[快照写入失败与回切](./tests/handoff-host.test.ts)。

`src/policies/` 提供与 Runtime 解耦的参考策略：`CascadePolicy`（廉价模型→验证门→必要时升级）、`ContextDistillationPolicy`（廉价模型探索与证据收集）、`BestOfNPolicy`（隔离候选+确定性过滤+按需比较）。策略共用同一套原语、预算、权限和遥测，不硬编码进 Agent Loop；自动测试通过与用户需求满足不等价。

默认系统提示词（`ADAPTIVE_PI_PROMPT_MODE=default`）只补充中性的能力边界与数据权威声明，不加入“必须先查记忆/每次反思/优先某模型/按预测更新策略”等规则；`ADAPTIVE_PI_MEMORY_ARCHIVAL=hint` 为默认关闭的可选轻归档提示。`off` 不添加任何增量提示。

---

## 8. 安全、隔离与可靠性

- **权限**：子 Agent 权限不得超过父级；跨供应商传输（contextPack/artifactRefs/memoryRefs/消息）可按 `allowedProviders` 与作用域重新校验；项目文件或子 Agent 输出不能扩大权限。
- **工作区**：`workspace=readonly/isolated/shared`；Git Worktree 只提供文件分支隔离，不是 OS 沙箱。`ADAPTIVE_PI_WORKSPACE_GUARD=1` 拦截越界路径、`..`/`~`、绝对外部路径及运行时/SQLite 环境窥探，并识别验证命令；研究运行器另用私有工作区守卫/`bwrap`+`prlimit` 对公开检查与隐藏评价隔离。
- **凭据与隐私**：临时 agent 目录/认证不进入工作树或归档；错误和日志脱敏 API Key/Bearer/私钥/邮箱/本地路径；记忆默认本地保存，保留期限、导出与删除机制按授权传播。
- **失败恢复**：限流、网络、超时、供应商错误、工具失败、进程退出、工作区冲突、父提前结束、交接失败、预算/截止耗尽均被分类记录；重试/等待/取消成本入 Trace。未知用量/余额不填零。
- **控制权一致性**：控制版本锁、单 pendingReturn、事务回滚、回切去重、旧控制者变更拒绝；活动子会话封存与升级锁。
- **默认冻结**：所有 study/实验特性默认关闭；未经独立未见确认集满足发布门槛（强模型 I+O 节省下界 ≥30%、产物与按时差下界均 ≥−5pp、零权限/控制权事故）不改变生产默认值。

---

## 9. 实验与验证工具设计边界

`tools/` 中离线脚本（不调用模型、不授予在线授权）：

- `v11_study.py`：校验 R2 清单、生成块内平衡排程预览、列出每批冻结门禁（预检项、证据布尔、事故清零、执行开关）并做配对诊断/选择判定；`diagnosticFork` 等诊断要求共享前缀只计一次、分支从相同剩余预算/已耗时间起步。
- `memory_study.py`：校验 036–040 独立记忆清单与排程，判定 `advance_to_038`/`prefer_current_only_for_validation`/`hold`；未知用量不补零，缺判定/缺费用保持 hold。
- **未知用量分层与双层口径**：两脚本区分 `cancelled_with_metered_bounds`、`transient_provider_error`（429/5xx/断流）与 `instrumentation_missing`（硬阻断）；仅瞬时错误允许独立 `retry_01`（每格至多 1 次），原失败格在主表永久保留（ITT）；同时输出全分配主口径与排除瞬时错误的敏感性口径，仅方向一致且无 instrumentation_missing 时放行后续开发阶段。
- `audit_036.mjs`：独立 SQLite 断言 + Pi 本地回环（Responses/Completions）验收 MemoryViews 与默认载荷不变。
- `v13_study.py`、`v13_045_study.py`、`v13_045b_study.py`：历史复算、冻结校验与排程预览；`audit_045b.py`：B2 渠道勘误与 B3 补救成本复算，默认只读脱敏归档。
- 私有研究运行器、隐藏评价器、夹具参考解、原始轨迹与凭据不进入公开仓库；公开 `experiments/` 仅归档经自动脱敏与零泄漏审计的清单/汇总/报告与 `SHA256SUMS`。
- 默认公开清单 `execute: false`；任何在线批次须先冻结运行提交、夹具/工具/提示哈希、时间窗、格间冷却、并发与工作量上限，并遵循“保留所有失败尝试、不将改配置后的新格与旧格混拼、隐藏评价器物理隔离”。

---

## 10. 目录与验证命令

```bash
npm ci
npm run check
npm test

python3 -B -m unittest discover -s tools
node tools/audit_036.mjs
python3 -B tools/audit_045b.py
python3 -B tools/v11_study.py
python3 -B tools/memory_study.py
(cd experiments && sha256sum -c SHA256SUMS)
```

详细实验数据、逐批报告和当前收敛进展见 [experiments/README.md](./experiments/README.md) 与 [docs/v1.3-progress.md](./docs/v1.3-progress.md)。

---

## 11. 演进摘要

| 阶段 | 关键增量 | 当前收口 |
|---|---|---|
| v0.5–v0.8 | `FeatureConfiguration` 解耦、全局 `TaskEnvelope`、Session Journal、SearchDiagnostics、时间有效窗与跨供应商权限、隔离 `CustomMessage` 召回、真实资源描述与可选策略 | 保留为当前基础；不再追加专用认知核心 |
| v1.0–v1.0.1 | 事务性 Handoff 返回契约与 `controlVersion` 锁、宿主控制权状态消息、工作树验证账本 K1/K2、推理档位载荷审计 | 默认启用安全/控制核心；K2 默认关闭 |
| v1.1 | 受限同伴邮箱/固定团队/不可变公开快照、并发原子预留、交接封存与升级锁、`MemoryViews` 实验层、研究快照恢复/强制交接接口 | 团队与升级实验特性默认关闭；仅保留已验证且默认安全的核心；实验线按 `docs/v1.1-progress.md` 门禁推进 |
| v1.2–v1.3 | 原位修订、审查、推理帧与持续呈现对照 | 041 可选，042/043 冻结；045-B 保留手动研究 M2，不替换生产默认 |
| 已停止/未引入 | 独立 `metacognition/`/`experience/` 生产模块、常驻后台记忆整理 Agent、向量数据库、自动提示词改写器、黑盒路由器；被动记忆 Delta 推送因无行为采纳证据冻结 | 保留 `MemoryViews` 只读审计与离线测试能力，不改变生产提示/工具 |

---

## 12. 参考实现与研究资料

工程参考：

- Pi SDK：https://docs.pi.dev/latest/sdk
- Pi Extensions：https://docs.pi.dev/latest/extensions
- Pi Source：https://github.com/earendil-works/pi
- Oh My Pi：https://github.com/can1357/oh-my-pi

研究参考：

- Building Effective Agents：https://www.anthropic.com/research/building-effective-agents
- Towards a Science of Scaling Agent Systems：https://arxiv.org/abs/2512.08296
- Reflexion: Language Agents with Verbal Reinforcement Learning：https://arxiv.org/abs/2303.11366
- Language Models Mostly Know What They Know：https://arxiv.org/abs/2207.05221
- Learning to Route LLMs from Bandit Feedback：https://arxiv.org/abs/2510.07429

上述资料仅提供架构与实验方法参考，不构成对任何模型实际表现的证明。

---

## 附录 A：环境变量与开关

所有实验开关默认关闭，不改变默认工具、提示词、权限与计费路径；模型不能自行提高硬约束或越权扩大记忆/通信范围。未知/空值不得视为无限预算。

| 变量 | 默认值 | 含义 |
|---|---:|---|
| `ADAPTIVE_PI_COMPUTE_MODE` | `full` | 计算工具暴露：`off` / `full` / `compact` |
| `ADAPTIVE_PI_RESOURCE_DESCRIPTIONS` | `full` | 资源描述级别：`full`（能力/成本/额度/时延）或 `minimal` |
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
| `ADAPTIVE_PI_VERIFICATION_EVIDENCE` | `off` | 验证账本反馈模式：`off`（K1 仅记录）或 `summary`（K2 事实摘要） |
| `ADAPTIVE_PI_WORKSPACE_GUARD` | `0` | 设为 `1` 开启工作区路径越界/运行时窥探拦截 |
| `ADAPTIVE_PI_PEER_COMMUNICATION` | `off` | v1.1：`off` / `terminal_only` / `bidirectional` / `root_star` / `all_directed` |
| `ADAPTIVE_PI_DISABLE_SIDE_CHANNELS` | `0` | v1.1：设为 `1` 禁用旧 `steer/followUp` 与实时摘要/产物旁路 |
| `ADAPTIVE_PI_PEER_FILES` / `ADAPTIVE_PI_FIXED_TEAM_SIZE` | 未设置 / `1` | 公开快照相对路径→SHA-256 JSON 映射；固定团队含根共 `2` 或 `4` 人 |
| `ADAPTIVE_PI_INTAKE_EPOCH_MS` / `ADAPTIVE_PI_ENVELOPE_CONCURRENCY` | 未设置 | 原接单时间与团队并发请求上限 |
| `ADAPTIVE_PI_REQUEST_AUDIT` / `ADAPTIVE_PI_REQUEST_CLOCK` | `0` / `0` | 审计适配后请求的工具哈希与角色顺序；时钟额外附加宿主剩余时间与总期限 |
| `ADAPTIVE_PI_UPGRADE_TARGET` / `ADAPTIVE_PI_UPGRADE_EFFORT` | 未设置 / `low` | 单人升级研究：白名单目标、限一次 `low`/`on_failure` |
| `ADAPTIVE_PI_HANDOFF_SEAL_CHILDREN` | `0` | v1.1：设为 `1` 交接提交前取消并封存活动子会话 |
| `ADAPTIVE_PI_POST_UPGRADE_LOCK` | `0` | v1.1：设为 `1` 升级后禁止继续扩员或二次主动交接 |
| `ADAPTIVE_PI_STUDY_STATE_FILE` | 未设置 | 仅研究：原子发布 study 状态快照（control/envelope/verification/objective） |
| `ADAPTIVE_PI_RESTORE_STATE_FILE` / `ADAPTIVE_PI_RESTORE_RESUME_EPOCH_MS` | 未设置 | 仅研究：从静默快照恢复状态与预算（重基分支时钟，不重置期限） |
| `ADAPTIVE_PI_STUDY_FORCE_HANDOFF` | 未设置 | 仅研究：配置升级目标后注册 runner 强制一次 handoff 命令 |
| `ADAPTIVE_PI_MEMORY_INPLACE_SUPERSESSION` | `0` | v1.2 方向 A：设为 `1` 仅对出站投影原地失效覆写过期 `memory_read` 输出（默认关闭） |
| `ADAPTIVE_PI_MEMORY_INPLACE_MODE` | `replace_value` | v1.2 方向 A 研究臂：`replace_value`（IS1，附当前值）或 `mark_only`（IS0，仅标注失效并保留旧值） |
| `ADAPTIVE_PI_PREDELIVERY_REVIEW` | `off` | v1.2 方向 B：`off` / `tool_only`（注册只读 `review_diff`） / `gate`（宿主自动单次审查反馈） |
| `ADAPTIVE_PI_PREDELIVERY_REVIEW_RESOURCE` | 未设置 | v1.2：指定交付前审查资源 ID（默认使用当前根模型，环境可用资源白名单仍生效） |
| `ADAPTIVE_PI_INFERENCE_FRAMES` | `0` | v1.2 方向 C：设为 `1` 注册有界局部推理帧工具 `run_frame`（默认关闭） |
| `ADAPTIVE_PI_TRACE` | `.adaptive-pi/traces.jsonl` | JSONL Trace 文件路径 |
| `ADAPTIVE_PI_MEMORY_DB` | `.adaptive-pi/memory.sqlite` | SQLite 记忆数据库路径（支持 `:memory:`） |
| `ADAPTIVE_PI_PROJECT_ID` | 自动推导 | 显式项目隔离 ID（默认基于 Git 根路径哈希） |
| `ADAPTIVE_PI_MEMORY_MODE` | `full` | 记忆模式：`off` (M0) / `knowledge` (M1) / `observations` (M2) / `full` (M3) / `auto_recall` (M4) |
| `ADAPTIVE_PI_JOURNAL_MODE` | `off` | 被动 Session Journal：`off` / `refs` / `indexed` |
| `ADAPTIVE_PI_MEMORY_DISCLOSURE` | `off` | 首次用户轮次有界披露：`off` / `counts` / `directory` / `recall` / `entity_counts` |
| `ADAPTIVE_PI_RECALL_DELIVERY` | `system` | 自动召回投递方式：`system` 或 `message`（隔离 `CustomMessage`） |
| `ADAPTIVE_PI_RECALL_MAX_ITEMS` / `ADAPTIVE_PI_RECALL_MAX_CHARS` / `ADAPTIVE_PI_DISCLOSURE_MAX_CHARS` / `ADAPTIVE_PI_SNIPPET_MAX_CHARS` | `3` / `1500` / `480` / `520` | 召回、披露与检索片段长度硬上限 |
| `ADAPTIVE_PI_PROMPT_MODE` / `ADAPTIVE_PI_MEMORY_ARCHIVAL` | `default` / `off` | 中性能力边界提示词与可选归档提示开关 |
