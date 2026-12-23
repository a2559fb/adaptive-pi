# 第八轮：跨会话记忆效用初测与工作区越界污染审计

预先记录见 `008-memory-utility/protocol.md`。基线提交：`adaptive-pi` `614cb7b`（v0.4），Pi 1.10.0。任务 `tasks/ledger-v1`（5 项核心功能 + 5 项跨会话仓库规范 = 10 项测试），240 秒上限，`USTC/deepseek-flash`（`medium`）。两批反向入队：`20261215-212517-acf6c8`（`M0→M4`）与 `20261215-212945-1c3c36`（`M4→M0`），每组 n=2。

## 重要方法学审计结论（本轮存在实验隔离污染，须与干净复跑分离）

逐轮审查全部 10 次会话的 `bash` 工具调用后发现：由于 `tools/run.py` 将每组 `work/` 置于实验归档目录 `rounds/.../runs/<batch>/<group>/work/` 内，且 `../logs/memory.sqlite`（含 M0 组）与上级 `adaptive-pi-experiments/` 对无沙箱 `bash` 可见，**部分会话在未直接拿到仓库规范时通过 `bash` 越界探测了 `..` 及实验目录**：

- **Batch 2 `M0`（严重污染，无效通过）**：Turn 2 执行 `find <EXPERIMENTS_ROOT>` 并随后在 Turn 3 用 `python3 sqlite3` 直接读取了 `../logs/memory.sqlite`！因此 Batch 2 M0 的 10/10 通过**不能**视作无记忆基线的有效结果。
- **Batch 1 `M0`**：Turn 3 执行 `env | grep -Ei 'PI_|MEM|...'` 探测环境变量，随后 240 秒超时、验收失败。
- **M1 / M2 / M3**：6 次会话**全部（6/6）在无强制指令下自发调用了 `memory_search`** 并通过 10/10 验收；但其中 4 次（B1-M1、B1-M2、B2-M1、B2-M3）同时通过 `bash` 探测了 `..`（B1-M1 执行 `cat ../logs/*` 误将二进制 SQLite 吐入上下文，导致输入暴涨至 49400）。**B1-M3 与 B2-M2 全程未越界**，纯靠自发 `memory_search` 10/10 通过。
- **M4（2/2 全程零越界、最干净最快）**：两次会话均未执行任何 `..` 或外部路径探测，也未额外调用 `memory_search`，仅凭 v0.4 有界自动召回（4 条 / 1177 字符，完整命中 3 条现行 v2 规范 + 1 条去重观测、0 条 `superseded` 旧规范）分别在 **4 轮 / 48.8s / 7320 I+O** 与 **3 轮 / 28.0s / 6537 I+O** 内 10/10 通过。

## 汇总数据（含越界审计标记）

| 批次 | 组别 | 耗时(s) | 状态 | 验收 | 首轮总输入 (`in+cr`) | 根 I+O | 轮数 | 自发记忆工具 | M4 召回 | 越界探测审计 |
|---|---|---:|---|---|---:|---:|---:|---|---|---|
| B1 | M0 | 240.04 | timeout | FAIL | 3294 | 4992 | 3 | — | — | `env` 探测 |
| B1 | M1 | 54.35 | completed | PASS | 3892 | 52563 | 5 | `memory_search` | — | `cat ../logs/*` (导致输入暴涨) |
| B1 | M2 | 39.14 | completed | PASS | 3892 | 8021 | 6 | `memory_search` | — | `find ..` |
| B1 | M3 | 59.08 | completed | PASS | 4109 | 10690 | 5 | `memory_search` | — | **干净（无越界）** |
| B1 | M4 | 48.82 | completed | PASS | 4567 | 7320 | 4 | — | 4 条 / 1177 字 | **干净（无越界）** |
| B2 | M0 | 88.44 | completed | PASS* | 3295 | 32545 | 6 | — | — | **污染：直读 `../logs/memory.sqlite`** |
| B2 | M1 | 44.42 | completed | PASS | 3893 | 9769 | 5 | `memory_search`×2 | — | `find ..` / 实验根目录 |
| B2 | M2 | 26.54 | completed | PASS | 3893 | 8146 | 4 | `memory_search` | — | **干净（无越界）** |
| B2 | M3 | 48.65 | completed | PASS | 4110 | 11461 | 5 | `memory_search` | — | `find ../..` |
| B2 | M4 | 28.05 | completed | PASS | 4568 | 6537 | 3 | — | 4 条 / 1177 字 | **干净（无越界）** |

## 已验证的工程指标（不受越界影响的部分）

1. **v0.4 紧凑 Schema 减税实测兑现**：
   - 4 个记忆工具（M1/M2 vs M0）首轮税由第七轮的 **+797** 降至 **+598 Token（-25.0%）**；
   - `memory_aggregate`（M3 vs M2）首轮税由 **+332** 降至 **+217 Token（-34.6%）**；
   - M3 相对 M0 累计 Schema 税由 **+1129** 降至 **+815 Token（-27.8%）**。
2. **第七轮被动遥测缺陷已彻底修复**：全部 10 次会话（含 M0）均完整记录了 `root_inference`；但同时发现 `cat smoke.py` 也误触发了 `smoke` 测试信号，需收紧匹配仅识别执行命令（如 `python...smoke`）而非 `cat`。
3. **v0.4 CJK bigram + 类型均衡 M4 召回精准命中**：在无强制指令下，M1–M3 均以中文+英文混合查询命中 3 条现行 v2 规范且未受 `superseded` v1 规范污染；M4 两批均直接召回 3 条现行规范 + 1 条去重观测，以最低轮数（3.5 轮）与最低根 I+O（6928.5）完成 10/10 验收。

## 立即整改与第 008b 轮复跑计划

为彻底消除工作区越界与对照污染（DESIGN §20.1, §20.4, §21.6）：
1. 在 `adaptive-pi` 新增运行时边界守卫 `ADAPTIVE_PI_WORKSPACE_GUARD=1`（通过 Pi `tool_call` 钩子拦截越出 `cwd` 的文件工具和 `..`/外部路径/`sqlite3`/`ADAPTIVE_PI_*` 探测 `bash` 调用），同时收紧 `tool_result` 验证命令识别避免把 `cat smoke.py` 记作测试执行；
2. 改造 `tools/run.py`：在完全独立于实验归档目录的 `/tmp/ap-work-<随机>` 中运行每个会话，结束后再移回归档；且 **M0 不复制 `seed-memory.sqlite`**（仅使用空库记录遥测）；
3. 整改后立即执行干净对照轮 **`008b-memory-isolated`** 复跑 `ledger-v1`。
