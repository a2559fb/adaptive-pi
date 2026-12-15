# Adaptive Pi

资源感知、经验驱动的异构智能计算运行时。设计文档见 [DESIGN.md](./DESIGN.md)（v0.3 统一记忆架构）。

当前实现覆盖 **Phase 1（Minimal Compute Runtime）**、**Phase 2（Observable Runtime）** 与 **Phase 3（Unified Memory）**，并结合多轮实证实验数据持续迭代（基于 Pi Extension + SDK，不 fork Pi）：

- **异构计算原语**：显式授权模型调用（`consult_model`）、异步独立会话（`spawn_agent` / `wait_agents` / `inspect_agent` / `cancel_agent`）、运行中通信（`send_message`）、推理强度调节（`set_next_effort`）及事务性控制权转移（`handoff`）；
- **实验驱动的运行时改进**：
  - 同步前置权限校验（解决第 002/003 轮中 `spawn -> wait` 才发现权限拒绝并浪费根轮次与 Agent 配额的问题）；
  - 子会话失败/超时/取消时保留已结算的部分用量并标记 `usageIncomplete`（解决第 004–006 轮中途取消用量丢失问题）；
  - 原生资源白名单 `ADAPTIVE_PI_ALLOWED_RESOURCES` 与 `ctx.scopedModels` 支持（无需再为实验复制修改扩展源码）；
  - 遵循第 006 轮负结果与 Minimal Core 原则，**不**在生产核心内置 `get_time_budget` 或每轮时钟自动注入；
- **可观察运行时（Phase 2）**：
  - 并发预算预留（`Available = Total - Settled - OutstandingReservations`）与显式保证等级；
  - 供应商失败分类（`rate_limit`、`protocol_error`、`auth_error`、`network_error` 等）与资源可用性状态降级/恢复，不将协议或限流错误混作模型能力标签；
  - Git Worktree 隔离工作区（`workspace: "isolated"`），自动捕获 diff 补丁产物并清理临时工作树；
  - 标准化 `ContextPack` 与产物/证据引用表（`ArtifactStore`）；
  - 被动根遥测与自然质量信号记录（`Evaluation`，保留冲突信号而不合并为单一 reward）；
- **统一记忆系统（Phase 3）**：
  - 基于 Node.js 内置 `node:sqlite` + FTS5（零新增原生依赖），支持 `observation` / `episodic` / `semantic` / `procedural` 四类记忆；
  - 服务端强制来源与权威边界（模型不可伪造 `runtime`/`observed`，不可改写或删除可信观测）；
  - 作用域与跨供应商访问隔离、凭据自动脱敏、修订链与授权删除传播（同步清理 FTS5、关联与修订）；
  - 白名单只读确定性聚合统计（`memory_aggregate`，禁止任意 SQL，始终报告分母、未知/缺失数与小样本提示）；
  - 通过 `ADAPTIVE_PI_MEMORY_MODE` 原生支持 DESIGN §21.3 的 M0–M4 消融组（含默认关闭的有界自动召回 M4）；
- **可选解耦策略（`src/policies/`）**：提供 `CascadePolicy`、`ContextDistillationPolicy`、`BestOfNPolicy` 参考实现，共用同一套 `ComputeRuntime` 原语，不硬编码进运行时核心。

## 开始使用

环境要求：Node.js >= 22.19.0（内置 `node:sqlite` 建议 Node 24+ / 当前验证于 Node 26），以及已由 Pi 配置好认证的模型。

```bash
npm ci
npm run check
npm test
npm start
```

或者在已有 Pi 会话中加载扩展：

```bash
pi -e ./src/extension.ts
```

`package.json` 中的 `pi.extensions` 指向 `./src/extension.ts`，可作为本地 Pi 包安装。Pi 宿主提供 `@earendil-works/pi-*` 与 `typebox`，因此它们仅列在 `devDependencies`。

## 工具

### 计算与控制原语

| 工具 | 作用 |
|---|---|
| `list_models` | 默认仅列出已授权模型的 `id`；传 `{"verbose":true}` 获取提供商、模型名和能力 |
| `get_resources` | 查看资源可用槽位、供应商健康状态、并发预算预留快照与当前任务控制权状态 |
| `consult_model` | 单次独立推理，无工具、无工作区访问 |
| `spawn_agent` | 启动独立 Pi 会话，异步运行；支持 `context`（文件/产物/记忆引用/`contextPackId`），权限同步校验 |
| `wait_agents` | 等待指定 Agent 结果，可设等待上限；超时不自动取消 |
| `inspect_agent` | 查看状态、会话、用量（含部分已结算用量）、产物、失败类别与未解决问题 |
| `cancel_agent` | 取消运行中的 Agent 并等待会话释放 |
| `send_message` | 向运行中的子 Agent 发送 `followUp` 或 `steer` 消息 |
| `set_next_effort` | 调整当前会话后续轮次的推理强度 |
| `handoff` | 事务性转移主任务控制权（保存检查点、递增控制版本号、支持失败回滚与返回策略） |

`spawn_agent` 工作区与权限规则：

- `workspace: "readonly"`（默认）：仅允许 `read`、`grep`、`find`、`ls`；
- `workspace: "isolated"`：在 Git 仓库中自动创建独立 detached worktree，结束后提取修改文件与 `.patch` 产物并清理工作树（需要显式工具列表如 `["read", "edit", "write"]`）；非 Git 目录会同步拒绝；
- `workspace: "shared"`：在当前工作区操作，默认仍只有只读工具，写入需显式指定工具；
- 子会话仍禁止 `bash` 与 `allowNetwork: true`（等待 OS 级网络沙箱），并禁用扩展发现以阻止递归创建。

### 统一记忆工具

| 工具 | 作用 |
|---|---|
| `memory_search` | 按全文检索（FTS5）、类型、作用域与时间搜索授权记录与证据引用 |
| `memory_read` | 按 ID 读取完整授权记录、来源、关联与修订历史 |
| `memory_write` | 写入 `episodic` / `semantic` / `procedural` 记忆（不可写 `observation`，服务端强制 `source.type="model"`） |
| `memory_revise` | 对可编辑记忆执行 `supersede` / `retract` / `mark_obsolete` / `link`（不可修改运行时观测） |
| `memory_aggregate` | 对白名单字段执行只读确定性统计（`events` / `evaluations`），输出样本量、未知数、缺失用量数与代表引用 |

## 环境配置与消融开关

运行时从环境变量读取配置；模型不能自行提高硬约束或越权扩大记忆范围。

| 变量 | 默认值 | 含义 |
|---|---:|---|
| `ADAPTIVE_PI_MAX_CONCURRENCY` | `4` | 同时占用执行槽位的推理/Agent 上限 |
| `ADAPTIVE_PI_MAX_REQUESTS` | `64` | 运行时生命周期内供应商请求上限 |
| `ADAPTIVE_PI_MAX_AGENTS` | `16` | 累计创建 Agent 上限 |
| `ADAPTIVE_PI_TIMEOUT_MS` | `120000` | 单次推理/Agent 默认及最大超时 |
| `ADAPTIVE_PI_MAX_TOKENS` | 未设置 | Token 硬预算（结合并发预留与已结算用量强制执行） |
| `ADAPTIVE_PI_MAX_COST_USD` | 未设置 | 费用硬预算（结合并发预留与已结算用量强制执行） |
| `ADAPTIVE_PI_ALLOWED_RESOURCES` | 未设置 | 逗号分隔的允许资源 ID 白名单（与 Pi `scopedModels` 叠加生效） |
| `ADAPTIVE_PI_TRACE` | `.adaptive-pi/traces.jsonl` | JSONL Trace 文件路径 |
| `ADAPTIVE_PI_MEMORY_DB` | `.adaptive-pi/memory.sqlite` | SQLite 记忆数据库路径（支持 `:memory:`） |
| `ADAPTIVE_PI_PROJECT_ID` | 自动推导 | 显式项目隔离 ID（默认基于 Git 根目录路径哈希） |
| `ADAPTIVE_PI_MEMORY_MODE` | `full` | 记忆模式，对应 DESIGN §21.3：`off` (M0) / `knowledge` (M1) / `observations` (M2) / `full` (M3) / `auto_recall` (M4) |
| `ADAPTIVE_PI_RECALL_MAX_ITEMS` | `3` | M4 自动召回最大条数 |
| `ADAPTIVE_PI_RECALL_MAX_CHARS` | `1500` | M4 自动召回最大字符数 |
| `ADAPTIVE_PI_PROMPT_MODE` | `default` | 系统增量提示词模式：`default`（DESIGN §19.1 中性能力边界）或 `off` |

## 目录

```text
src/
├── extension.ts                  Pi 扩展入口、环境配置、被动遥测与钩子
├── errors.ts                     运行时错误类型与失败分类
├── adapters/
│   └── pi-session.ts             Pi 模型与独立会话适配、同步校验、Worktree 接入
├── resources/
│   ├── registry.ts               计算资源 Registry、白名单过滤、健康降级/恢复
│   ├── provider-status.ts        供应商/协议/限流/网络故障分类
│   └── budget.ts                 硬预算计数与并发预留
├── runtime/
│   ├── executor.ts               执行器协议与消息通道接口
│   ├── agent-manager.ts          ComputeRuntime、生命周期、通信、Effort 与 Handoff 调度
│   ├── handoff.ts                单控制者锁、控制版本号、检查点与事务回滚
│   └── worktree.ts               Git Worktree 隔离、补丁提取与清理
├── context/
│   └── context-pack.ts           ContextPack、ArtifactRef 与 EvidenceRef 存储
├── telemetry/
│   ├── usage.ts                  用量归一化与合并（未知不补零）
│   ├── trace.ts                  JSONL Trace 记录与汇总
│   └── evaluation.ts             独立 Evaluation 质量信号协议
├── memory/
│   ├── provenance.ts             来源权威边界、作用域检查与敏感信息脱敏
│   ├── store.ts                  SQLite + FTS5 持久存储、修订与删除传播
│   ├── indexing.ts               确定性遥测/产物/评价索引器（无 LLM 调用）
│   ├── retrieval.ts              作用域 FTS5 检索与读取
│   ├── aggregation.ts            白名单只读确定性统计
│   └── recall.ts                 可选有界自动召回（M4）
├── policies/                     可选策略（非核心依赖）
│   ├── types.ts                  Policy 与独立 VerificationGate 接口
│   ├── cascade.ts                Cascade 策略
│   ├── context-distillation.ts   Context Distillation 策略
│   └── best-of-n.ts              Best-of-N 策略
└── tools/
    ├── agents.ts                 计算与控制工具注册
    └── memory.ts                 统一记忆工具注册（按 M0–M4 门控）
tests/
├── runtime.test.ts               运行时、预算预留、供应商状态、通信、Effort 与 Handoff 测试
├── worktree.test.ts              真实 Git 仓库 Worktree 隔离与补丁捕获测试
├── memory.test.ts                SQLite/FTS5、权威边界、隔离、脱敏、删除传播、聚合与召回测试
├── policies.test.ts              Cascade / ContextDistillation / BestOfN 策略测试
└── extension.test.ts             Pi 加载器、M0–M4 门控、白名单与端到端工具集成测试
```
