# Adaptive Pi

面向有限上下文模型、支持持续任务状态与异构计算的 Agent 运行时。基于 Pi Extension + SDK，不 fork Pi。宿主维护可核验的版本、权限、控制权与预算；模型决定是否重读、委托或交接。

| 想了解什么 | 从这里开始 |
|---|---|
| 运行时怎样工作、默认开启什么 | [架构与协议](./DESIGN.md) · [配置表](./DESIGN.md#附录-a环境变量与开关) |
| 哪些做法有效、哪些仍有风险 | [按问题查结论与勘误](./docs/research-index.md) · [v1.3 进度](./docs/v1.3-progress.md) |
| 如何复核某轮结果 | [脱敏数据、清单与报告](./experiments/README.md) · [离线验证](#安装与验证) |

**当前边界（截至 045-B3）**：提供升级能力不保证模型会及时求助。持续呈现修订在受控任务中有收益，但未通过首次成本门槛；不自动开启研究投影、固定团队、交付审查或分帧。

## 特性概览

- 异构计算与控制原语：模型列表/资源查询、独立咨询、异步子会话、推理强度调整、事务性控制权交接与自动回切。
- 全局不可重置预算包络（`TaskEnvelope`）：显式配置后，根会话、子 Agent、咨询、重试与交接共享截止时间和请求/Token/费用上限。
- 验证账本（`VerificationLedger`）：跟踪工作树/检查脚本摘要与验证结果，默认仅静默记录。
- 统一记忆系统：SQLite + FTS5 存储、权限与来源隔离、修订/撤销链、可选自动召回与披露。
- 宿主只读证据接口：[assessEvidence](./src/state/evidence.ts) 核对一次记忆读取或工作区检查的版本依据，不注册模型工具。
- 可选团队协作（v1.1，默认关闭）：受限同伴邮箱、不可变公开快照与拓扑 ACL；实验开关默认关闭，不改变生产默认行为。
- 可选 v1.2 实验原语（默认关闭）：出站投影原地失效覆写（`ADAPTIVE_PI_MEMORY_INPLACE_SUPERSESSION`）、交付前只读边界对抗审查（`ADAPTIVE_PI_PREDELIVERY_REVIEW`）、有界局部推理帧 `run_frame`（`ADAPTIVE_PI_INFERENCE_FRAMES`）。

具体机制、协议边界与全部配置项见 [DESIGN.md](./DESIGN.md)。

## 环境要求

- Node.js >= 22.19.0（内置 `node:sqlite` 建议 Node 24+）
- Pi CLI 与已配置的模型认证

## 安装与验证

```bash
npm ci
npm run check
npm test
```

Python 离线实验工具测试与实验档案校验：

```bash
python3 -B -m unittest discover -s tools
node tools/audit_036.mjs
python3 -B tools/audit_045b.py
(cd experiments && sha256sum -c SHA256SUMS)
```

## 使用

启动扩展：

```bash
npm start
# 或在已有 Pi 会话中加载：
pi -e ./src/extension.ts
```

`package.json` 的 `pi.extensions` 指向 `./src/extension.ts`，可作为本地 Pi 包安装。Pi 宿主提供 `@earendil-works/pi-*` 与 `typebox`，因此它们仅列在 `devDependencies`。

### 工具

- 计算与控制：`list_models`、`get_resources`、`consult_model`、`spawn_agent`、`wait_agents`、`inspect_agent`、`cancel_agent`、`send_message`、`set_next_effort`、`handoff`
- 记忆：`memory_search`、`memory_read`、`memory_write`、`memory_revise`、`memory_aggregate`
- 需显式启用：受限同伴 `list_peers`、`wait_messages`，局部推理 `run_frame`，只读审查 `review_diff`

工具参数与权限规则见 [DESIGN.md](./DESIGN.md)；`spawn_agent` 默认只读，隔离写入需 Git 仓库与显式 `edit`/`write` 工具，子会话禁用 `bash`、网络与递归创建。

### 常用环境变量

| 变量 | 默认值 | 含义 |
|---|---:|---|
| `ADAPTIVE_PI_COMPUTE_MODE` | `full` | 计算工具暴露：`off` / `full` / `compact` |
| `ADAPTIVE_PI_ALLOWED_RESOURCES` | 未设置 | 逗号分隔的允许资源 ID 白名单 |
| `ADAPTIVE_PI_DEADLINE_MS` / `ADAPTIVE_PI_ENVELOPE_MAX_REQUESTS` | 未设置 | 全任务截止时间（ms）/ 请求上限，区别于下行运行时上限 |
| `ADAPTIVE_PI_MAX_REQUESTS` / `ADAPTIVE_PI_MAX_TOKENS` / `ADAPTIVE_PI_MAX_COST_USD` | `64` / 未设置 / 未设置 | 运行时请求 / Token / USD 硬预算 |
| `ADAPTIVE_PI_TIMEOUT_MS` | `120000` | 单次推理/Agent 默认及最大超时（ms） |
| `ADAPTIVE_PI_WORKSPACE_GUARD` | `0` | 设为 `1` 开启工作区路径越界拦截 |
| `ADAPTIVE_PI_MEMORY_MODE` | `full` | 记忆模式：`off` / `knowledge` / `observations` / `full` / `auto_recall` |
| `ADAPTIVE_PI_MEMORY_DB` | `.adaptive-pi/memory.sqlite` | SQLite 记忆数据库路径（支持 `:memory:`） |
| `ADAPTIVE_PI_TRACE` | `.adaptive-pi/traces.jsonl` | JSONL Trace 文件路径 |
| `ADAPTIVE_PI_PEER_COMMUNICATION` | `off` | 受限同伴通信拓扑：`off` / `terminal_only` / `bidirectional` / `root_star` / `all_directed` |
| `ADAPTIVE_PI_MEMORY_INPLACE_SUPERSESSION` | `0` | v1.2：设为 `1` 仅在出站投影原地覆写已失效的历史 `memory_read` 输出 |
| `ADAPTIVE_PI_PREDELIVERY_REVIEW` | `off` | v1.2：交付前只读边界审查 `off` / `tool_only` / `gate` |
| `ADAPTIVE_PI_INFERENCE_FRAMES` | `0` | v1.2：设为 `1` 注册有界只读局部推理帧工具 `run_frame` |

完整环境变量、实验开关与默认值见 [DESIGN.md 附录 A](./DESIGN.md#附录-a环境变量与开关)。

## 目录

```text
src/            扩展入口、运行时、资源、遥测、记忆与工具实现
tests/          TypeScript 单元测试与 Pi 宿主集成测试
tools/          离线规划、排程、门禁与审计脚本
experiments/    脱敏实验清单、报告与结构化数据（见 experiments/README.md）
docs/           研究结论索引、历版计划与执行进展
```
