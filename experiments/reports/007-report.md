# 第七轮：Unified Memory M0–M4 消融实验

预先记录见 `007-memory-ablation/protocol.md`。基线提交：`adaptive-pi` `dbb6e08`（Phase 2 + Phase 3 落地后首次实测），Pi 1.10.0。任务 `tasks/repairs-v1`（13 项独立验收），240 秒单会话硬上限，`USTC/deepseek-flash` 根模型（`thinking: medium`），`ADAPTIVE_PI_ALLOWED_RESOURCES=USTC/deepseek-flash,Proxy/Kimi-K3.1-Pro`（无需复制修改扩展源码，通过 `kimi_compat.py` 启动）。两批反向入队（`20261215-205312-fd4c8e` 为 `M0→M4`，`20261215-205703-69ee67` 为 `M4→M0`），每批最多 3 组并发，共 10 次独立会话。每组启动前从冻结快照 `seed-memory.sqlite` 复制独立 `logs/memory.sqlite`，快照仅含通用 Python 规范与先前不同任务（`inventory-v1`、`affine-v1`）的历史观测，不含任何 `repairs-v1` 相关信息。

## 结果汇总（每组 n=2 均值）

全部 10 次会话均按时正常结束（exit 0，stopReason=stop），独立验收均 13/13，`smoke.py` 均未修改，临时副本复验全部一致，未出现未授权模型。首轮总输入为 `input + cacheRead`（消除并发缓存命中波动后的真实首轮提示词大小）；根 I+O 为非缓存 `input + output`，不是账单。

| 组别 | 记忆模式 | 交付/通过 | 首轮总输入 (Token) | 较 M0 增量 | 根 I+O 均值 | 根 total 均值 | 均值秒 | 均值轮数 | 主动记忆/计算调用 | M4 召回 |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---|
| M0 | `off` | 2/2 | 3778.0 (3779 / 3777) | — | 7093.0 | 21621.0 | 83.38 | 3.5 | 0 / 0 | — |
| M1 | `knowledge` | 2/2 | 4575.0 (4576 / 4574) | +797.0 | 9876.0 | 45748.0 | 129.45 | 5.5 | 0 / 0 | — |
| M2 | `observations` | 2/2 | 4575.0 (4576 / 4574) | +797.0 | 9450.0 | 33098.0 | 87.05 | 4.5 | 0 / 0 | — |
| M3 | `full` | 2/2 | 4907.0 (4908 / 4906) | +1129.0 | 9846.0 | 47766.0 | 87.12 | 5.5 | 0 / 0 | — |
| M4 | `auto_recall` | 2/2 | 5135.0 (5136 / 5134) | +1357.0 | 11102.5 | 59358.5 | 89.47 | 6.5 | 0 / 0 | 3 条 / 774 字符 (2–3ms) |

## 观察与发现

1. **无强制指令时未出现主动记忆检索（RQ3 / RQ4 / DESIGN §26）**：10 次会话中模型均未调用任何 `memory_*` 或计算原语，直接走 Fast Path 完成 3 个模块修复与自测。这与 DESIGN §26 预警的「记忆未被主动使用」一致：在根模型本身能独立解决且题面自包含的任务上，开放记忆工具既不会引发盲目检索，也没有带来质量提升。
2. **精确量化的「记忆工具与召回税」（RQ5 / Memory Overhead）**：
   - 首轮提示词体积增量高度确定（两批误差仅 ±1 Token）：暴露 4 个读写检索工具（M1/M2）增加 **+797 Token**；再加 `memory_aggregate`（M3）再增 **+332 Token**（累计 **+1129 Token**）；开启 M4 有界自动召回（3 条、774 字符，FTS5 耗时仅 2–3ms）再增 **+228 Token**（累计 **+1357 Token**）。
   - 在本任务上，M1–M4 相对 M0 未产生质量或时延收益，反而因静态 schema/召回开销及轮数波动（3.5→4.5–6.5 轮）增加了根 I+O（7093 → 9450–11102.5）。因每组仅 n=2，轮数差异不能作统计显著性归因，但静态首轮税是确定的工程事实。
3. **M4 FTS5 BM25 召回排序观察**：M4 在两批中均召回了 3 条关于 `Proxy/Kimi-K3.1-Pro` 的历史 `observation`（含第 004b 轮 `inventory-v1` 和第 005 轮 HTTP 404 协议错误），而非 `sem-python-conventions` 或 `proc-python-verify`。原因是整个用户提示（含资源前缀 `Kimi K3.1 Pro`）被按 `OR` 切词后，短文本 `observation` 中的 `Kimi`/`Pro` 词频权重更高。这提示未来若改进 M4，需要区分任务正文与资源前缀、并平衡语义知识与原始观测的召回权重。
4. **实测暴露的两个运行时缺陷（直接驱动下一轮代码修复）**：
   - **缺陷 A（后台遥测延迟初始化，违反 DESIGN §21.3）**：`src/extension.ts` 仅在工具调用或 M4 `before_agent_start` 时才初始化 `state`，导致未调用任何扩展工具的 M0–M3 组 `message_end` 钩子提前返回，`trace.jsonl` 中 `root_inference` 为 0；而 M4 正确记录了全部 7 + 6 = 13 条 `root_inference` 与 2 条 `memory_recall`。须改为在 `before_agent_start`/`message_end` 中对包括 M0 在内的全部模式无条件初始化被动遥测。
   - **缺陷 B（自然测试信号正则过窄）**：M4 中模型使用 `python3 smoke.py && python3 - <<'EOF' ... assert ...` 自测，未命中原 `\b(test|pytest|...)\b` 匹配规则，导致 `trace_evaluations` 为 0。应补充对 `smoke` / `assert` 验证脚本的识别。
5. **新架构工程验收**：`ADAPTIVE_PI_ALLOWED_RESOURCES` 白名单零越权、无需再维护源码分叉；SQLite 冻结快照组间隔离运行稳定；M0–M4 门控准确生效。

## 后续建议

- 先修复上述被动遥测初始化与自然测试信号采集缺陷，并评估压缩 `memory_*` 工具描述以降低 ~1.1k Token 的静态 schema 税；
- 下一轮记忆效用实验应选用**真正存在跨会话隐含约束或历史坑点**（而非题面已完全自包含）的工程任务，或比较**跨任务纵向记忆积累**与 **M4 检索排序改进**，才能有效检验 Memory Utility 而非只在 Fast Path 任务上测量纯开销。

## 离线复验（实验目录下）

```sh
python3 tools/finalize.py rounds/007-memory-ablation/runs/*
python3 tools/audit_models.py rounds/007-memory-ablation/runs/* > rounds/007-models.csv
python3 tools/delivery.py rounds/007-memory-ablation/runs/* > rounds/007-delivery.csv
python3 tools/memory_metrics.py rounds/007-memory-ablation/runs/* > rounds/007-memory.csv
```

两批原始证据 `SHA256SUMS` 与 `recheck.txt` 已全部核对通过。复验仅运行本地可信代码，不调用模型。
