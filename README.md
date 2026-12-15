# Adaptive Pi

资源感知、经验驱动的异构智能计算运行时。设计文档见 [DESIGN.md](./DESIGN.md)（v0.3 统一记忆架构）。

当前代码落地 **Phase 1 — Minimal Compute Runtime** 的基础骨架，基于 Pi Extension + SDK，不 fork Pi：

- 显式选择授权模型，不预设模型角色；
- 独立推理（`consult_model`）与独立会话 Agent（`spawn_agent`）；
- 运行时强制执行并发、请求数、Agent 数量、超时和子会话权限；
- JSONL 遥测记录开始/结束事件、状态、用量、来源模型/供应商/推理强度/Harness、父/子会话引用以及工作区和工具配置，不记录提示正文或凭据；
- 用量保留原始供应商记录与归一化口径，未知字段保持缺失而不填零；
- 离线测试使用可控执行器，不消耗真实模型额度。

## 开始使用

环境要求：Node.js >= 22.19.0，以及已由 Pi 配置好认证的模型。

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

| 工具 | 作用 |
|---|---|
| `list_models` | 默认仅列出已授权模型的 `id`；传 `{"verbose":true}` 获取提供商、模型名和能力 |
| `get_resources` | 查看资源可用槽位与运行时预算快照 |
| `consult_model` | 单次独立推理，无工具、无工作区访问 |
| `spawn_agent` | 启动独立 Pi 会话，异步运行，返回 `agentId` |
| `wait_agents` | 等待指定 Agent 结果，可设等待上限；超时不自动取消 |
| `inspect_agent` | 查看状态、会话、用量、产物与未解决问题 |
| `cancel_agent` | 取消运行中的 Agent 并等待会话释放 |

`list_models({})` 返回形如 `[{"id":"provider/model"}]` 的数组。旧调用方若依赖 `provider`、`model` 或 `capabilities` 字段，请改用 `list_models({"verbose":true})`。实时可用性和预算仍通过 `get_resources` 获取。

`spawn_agent` 当前支持：

- `workspace: "readonly"`（默认）：仅允许 `read`、`grep`、`find`、`ls`；
- `workspace: "shared"`：在当前工作区操作，默认仍只有上述只读工具。写入时显式指定工具，例如 `tools: ["read", "edit", "write"]`；
- `workspace: "isolated"`：明确拒绝，等待 Git Worktree 隔离实现；
- 子会话不支持 `bash` 或 `allowNetwork: true`，因为尚未实现网络隔离。需要运行测试时，可由有权限的父会话执行；
- 子会话禁用扩展发现（`noExtensions`），不暴露 Adaptive Pi 工具，默认阻止递归创建。

## 硬约束配置

运行时从环境变量读取配置；模型不能自行提高约束。

| 变量 | 默认值 | 含义 |
|---|---:|---|
| `ADAPTIVE_PI_MAX_CONCURRENCY` | `4` | 同时占用执行槽位的推理/Agent 上限 |
| `ADAPTIVE_PI_MAX_REQUESTS` | `64` | 运行时生命周期内供应商请求上限 |
| `ADAPTIVE_PI_MAX_AGENTS` | `16` | 累计创建 Agent 上限 |
| `ADAPTIVE_PI_TIMEOUT_MS` | `120000` | 单次推理/Agent 默认及最大超时 |
| `ADAPTIVE_PI_MAX_TOKENS` | 未设置 | 已结算 Token 总额达到后拒绝后续请求 |
| `ADAPTIVE_PI_MAX_COST_USD` | 未设置 | 已结算费用达到后拒绝后续请求 |
| `ADAPTIVE_PI_TRACE` | `.adaptive-pi/traces.jsonl` | 相对当前工作区或绝对路径的 JSONL Trace 文件 |

预算保证等级：

- 并发、Agent 数、请求数和超时是运行时硬约束；子 Agent 在首次提示前以及每次工具循环进入下一次请求前预留额度，并在供应商请求头组装时消费预留（额外捕获重试），超限直接中止会话；
- Token/费用上限基于已完成请求的结算用量阻止后续请求，并在已知时限制单次输出上限；由于输入 Token 和实际计费在响应前不可知，不构成严格的事前预留上限；
- 设置 `ADAPTIVE_PI_MAX_TOKENS` 或 `ADAPTIVE_PI_MAX_COST_USD` 时，如果已结算用量的对应字段未知，运行时保守拒绝后续请求，而不是按零继续放行。

## 目录

```text
src/
├── extension.ts             Pi 扩展入口、环境配置
├── adapters/pi-session.ts   Pi 模型与独立会话适配
├── runtime/agent-manager.ts 计算运行时、Agent 生命周期
├── runtime/executor.ts      执行器协议
├── resources/registry.ts    计算资源与 Registry
├── resources/budget.ts      硬预算计数
├── telemetry/usage.ts       用量归一化与合并
├── telemetry/trace.ts       JSONL Trace 与汇总
├── tools/agents.ts          Pi 工具注册
└── errors.ts                运行时错误类型
tests/
├── runtime.test.ts          离线运行时测试
└── extension.test.ts        Pi 加载器与适配器测试
```

当前 MVP 按 v0.3 第 25 节保留 Session/Trace 与证据引用，不实现 `memory_*` 工具、强制反思、自动评分、预测或策略更新。Unified Memory（SQLite/FTS 索引、来源与修订、作用域、search/read/write/revise、只读 aggregate、可选召回）、Handoff、Context Pack、Worktree 隔离和可选研究扩展属于后续阶段，尚未实现，也不放置占位代码。
