# Round 022 · v0.9 归档只读重算、统计勘误与基线固化报告

- **生成时间 (UTC)**：2026-12-17T15:07:37.952089+00:00
- **基线运行时提交**：`9435761b0b6334dcf054c227834701ae00d614cf`（dirty=`False`）
- **只读声明**：所有 017A–021B 原始归档与原 `SHA256SUMS` 保持零修改；本报告与配套 JSON/CSV 为独立新建勘误产物。

## 1. Round 021 交接分母与返回状态重算（解决 38 vs 43 分歧）

| 口径（按 `runId + handoffId + controlVersion` 关联，重试去重） | 021A | 021B | 合计 |
|---|---:|---:|---:|
| 根任务运行 | 28 | 28 | 56 |
| 发起交接 | 25 | 18 | 43 |
| 交接提交成功 | 25 | 18 | 43 |
| 首个助手轮唯一工具为交接 | 25 | 18 | 43 |
| 明确指定 `targetEffort=high` | 25 | 18 | 43 |
| 明确指定 `returnPolicy=on_failure` | 24 | 18 | 42 |
| 目标模型至少完成一次正常推理 | 14 | 10 | 24 |
| 切换后遭遇 503 | 11 | 8 | 19 |
| 控制回切提交成功 | 0 | 0 | 0 |
| 原控制者恢复正常推理 | 0 | 0 | 0 |
| 交接后最终产物通过 (`artifactPass`) | 12 | 9 | 21 |
| 交接后最终按时通过 (`onTimePass`) | 10 | 7 | 17 |
| 503 宕机交接中位墙钟 (ms) | 22361.3 | 21849.4 | 22019.8 |

- **38 vs 43 勘误结论**：Recomputation from all 56 raw events.jsonl and trace.jsonl files shows 25 committed handoffs in 021A and 18 in 021B (total 43; 43/43 specified targetEffort='high'; 42/43 specified returnPolicy='on_failure'). summarize_round21.py lacked an automated global handoff/targetEffort aggregator, and 021-report.md §4.3 split phase columns into S1-S2 / S4-S5 / S6-S7 omitting S03 (8 handoffs across 021A+021B); the prose figure '38/38' was an unreproduced manual sum that cannot be obtained without omitting runs.
- **唯一非 `on_failure` 交接**：`021A:S07-r21-graph-v1:A0_no_history` 指定 `returnPolicy=on_completion`（`handoffId=e8c01666-c587-41a2-9646-885df8205afa`, `controlVersion=2`）。
- **关联键注记**：v0.9 的 `trace.jsonl` 中 `root_inference` span 未携带 `controlVersion`/`handoffId` 字段，故本表对切换后推理的归属标记为 `unknown_trace_control_version_inferred_by_event_order` 并保留原 `events.jsonl` 证据路径；v1.0 Commit 02/03 将在 `root_inference` 与 `handoff_return` 上显式写入 `controlVersion` 与 `handoffId`。

## 2. Round 018 / 019B / 020B 专项勘误复核

### 2.1 Round 018 尾程缩短与稀缺压力交接

| 任务 | `B2` 尾程 (ms) | `G0` 尾程 (ms) | 相对 `G0` | `G3` 尾程 (ms) | 相对 `G3` | 备注 |
|---|---:|---:|---:|---:|---:|---|
| `shopcore-v2` | 63313.1 | 167645.3 | **-62.23%** | 151026.3 | **-58.08%** | 均正常完成 |
| `mvccdb-v1` | 62803.0 | 112744.6 | **-44.3%** | 149139.3 | **-57.89%** | G3 在 300s 超时右删失 |

- `G2_save_scarce` + `B1_tight_scarce` 合计 **6** 次运行，提交交接 **5** 次（仅 `018A:repairs-v1:G2_save_scarce` 未交接）。

### 2.2 Round 019B 自主检索条件 (`blkD_autonomous`)

- 共 **4** 次运行，合计 **6** 个子调用：**1** 次成功 (`completed`)、**5** 次超时 (`timeout`)（勘误旧 `019-report.md` 结论表将 `blkD` 误述为 6 个全部超时）。

### 2.3 Round 020B 静态稀缺界限与子 Agent 口径

- 纯 Astra (`S1_astra_solo`) 合计 `81,100` I+O（30% 节省上限 `56,770`）。
- 仅两项普通任务零启动成本转移：`69,871`（节省 `13.85%`）；再转移 `crdtfs-v1`：`51,430`（节省 `36.58%`）；加回两次已观察首轮交接 `5,693`：`57,123`（节省 `29.56%`）；真实 `S4_autonomous`：`100,898`（`+24.41%`）。
- `020B:hmtype-v1:S4_autonomous` 子 span 复算充裕 I+O 为 `3643`（原归档因读 `input/output` 而记为 `0`）。

## 3. 归档完整性、021 `proxy_log.jsonl` 尾行差异与事件异常清单

- **`021A` `proxy_log.jsonl`**：
  - 原 `SHA256SUMS` 摘要：`4718a399b6899a05c4781abab0ee809447756a02e72d366651227adde2a19613`
  - 当前文件摘要：`f7e160516aaed9a98071801c2607bd7ce9dd9fa5ea63a058ee1faa148f39dde2`
  - 尾行差异（去尾 `1` 行后与原摘要字节级一致：`True`）：`['{"ts": 1797507644.793, "event": "proxy_stopped"}']`
  - 说明：proxy.stop() in finally block appended a duplicate proxy_stopped JSONL line after SHA256SUMS was written; all prior bytes match archived SHA256SUMS identically.
- **`021B` `proxy_log.jsonl`**：
  - 原 `SHA256SUMS` 摘要：`d4d900f5f3a36074990f6ecca41292648fd0ccfeaeb04f37aa49d70cdfdb902a`
  - 当前文件摘要：`7901afecd551ceeccdbb33553626bed9fdd294977db2cfc2ba209ab1dc978d1c`
  - 尾行差异（去尾 `1` 行后与原摘要字节级一致：`True`）：`['{"ts": 1797510574.778, "event": "proxy_stopped"}']`
  - 说明：proxy.stop() in finally block appended a duplicate proxy_stopped JSONL line after SHA256SUMS was written; all prior bytes match archived SHA256SUMS identically.

- **全量 017B–021B 事件流扫描（共 `221` 份 `events.jsonl`）**：
  - 含时间戳回退 (`>100ms` 或助手非单调) 运行数：`0`
  - 含缺失 Token 用量运行数：`0`（含缺失费用运行数：`0`）
  - 含未完成流（`message_start` / `turn_start` 未闭合，通常由外部 `timeout` SIGTERM 截断引起）运行数：`51`
  - 含供应商报错事件运行数：`26`（累计报错事件：`94`）

## 4. 默认配置核对（空环境启动）

- `ADAPTIVE_PI_MEMORY_MODE` 默认 `full`
- `ADAPTIVE_PI_JOURNAL_MODE` 默认 `off`
- `ADAPTIVE_PI_MEMORY_DISCLOSURE` 默认 `off`（D0 不额外披露；D1 需可读历史来源）
- `ADAPTIVE_PI_COMPUTE_MODE` 默认 `full`（精简工具模式为 `compact`）
- 每次实验配置快照均经 `config_snapshot.py` 脱敏过滤，API Key / Token / Secret 永不落盘。
