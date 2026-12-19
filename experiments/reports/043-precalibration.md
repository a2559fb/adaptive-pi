# 043 预校准与夹具准入（非矩阵）

2026-12-19，运行时 `cd16332` 之后包含 `inference-frame` 切片/超时收紧修改。所有数据为在线前非矩阵预校准，不混入 `043-inference-frame` 正式 12 格矩阵；正式批次仍为 `execute: false` 草案。

## 1. 非矩阵吞吐 Canary（`USTC/deepseek-flash@low`）

使用真实 `InferenceFrameRunner`（TypeBox `invariants` 契约、`maxTokens=4000`、单帧超时上限 90s）在约 4k/8k/12k prompt tokens 切片上各测 5 次，独立文件/日志归档于私有 `rounds/v1.2/043-canary`：

| 输入档位 | 实际 prompt tokens 中位 | 结构化一次通过 | P50 延迟 | P95 延迟 |
|---|---:|---:|---:|---:|
| 约 4k tokens | 4,267 | 5/5 (100%) | 12,274ms | 28,713ms |
| 约 8k tokens | 8,199 | 5/5 (100%) | 13,369ms | 19,857ms |
| 约 12k tokens | 12,151 | 5/5 (100%) | 12,824ms | 39,344ms |

- Canary 结论：单帧输出预算需足够（早期 600-token 预算导致 JSON 截断失败，失败尝试独立保留）；12k 档 P95 达 39.3s，因此将单 Frame 推荐输入收敛到约 8k tokens 量级，独立超时默认 75s、硬上限 90s，避免 `042` 的 35s 长尾超时。
- 代码调整：`MAX_FRAME_FILES=8`、单文件 8,000 字符、总计 32,000 字符、300 行、默认 75s/上限 90s；`run_frame` 默认 `timeoutMs=75s`。实验清单冻结 `max_concurrent_frames=2`、`cooldown_s=65`。

## 2. 4 道大上下文夹具准入

新增 `l1-accessctl-xl`、`l2-workqueue-xl`、`l3-ratecore-xl`、`l4-docmerge-xl`（各自 13–16 源码文件、约 139–142KB 源码，基于已验收中等任务扩展 8 个大型扩展模块并附逐函数边界契约）。离线验证每道均满足：种子公开检查与隐藏验收失败、私有参考解公开与隐藏验收 100% 通过。为消除首轮 300s 下 F0 三题超时的分母未知隐患，扩展模块从 ~255KB 收敛至 ~140KB，并将 `043` 单格期限敲定为 480s。

| 夹具 | 源码文件 | 源码体积 | 离线种子/参考解 | F0 Kimi 非缓存输入 | F0 墙钟 | F0 用量状态 |
|---|---:|---:|---|---:|---:|---|
| `l1-accessctl-xl` | 15 | ~141KB | 种子失败 / 参考解通过 | 62,537 | 206.7s | 正常交付 / 已知 |
| `l2-workqueue-xl` | 13 | ~142KB | 种子失败 / 参考解通过 | 47,639 | 398.3s | 正常交付 / 已知 |
| `l3-ratecore-xl` | 14 | ~139KB | 种子失败 / 参考解通过 | 65,413 | 189.6s | 正常交付 / 已知 |
| `l4-docmerge-xl` | 16 | ~140KB | 种子失败 / 参考解通过 | 49,762 | 387.0s | 正常交付 / 已知 |

四道任务均满足 ≥10 源码文件与 F0 非缓存输入 ≥40,000 tokens，且全部在 480s 期限内正常交付并保留完整已知用量（无未知尾部）；F0 公开/隐藏通过结果如实保留（如 `l1`/`l4` 隐藏未过，不伪造）。准入校准与历次失败尝试独立归档在私有 `rounds/v1.2/043-admission*`；正式 `043` 12 格仍待私有清单冻结后执行。

## 3. 执行期补充校准（初轮失败尝试私档）

合成 Canary 虽显示 Flash `low` 在简单重复代码上 5/5 有效，但首次执行真实大上下文切片时，`USTC/deepseek-flash@low` 把 `maxTokens=4000` 全部消耗在 reasoning token（返回空正文）或在 90s 上限超时；`043-attempt1` 的全部 Frame 调用因此不可用。真实切片探针确认 Flash `effort=off` + 简洁 `invariants` 契约在约 6k-token 切片上 3.8s 返回有效 JSON（1.3k 切片 4.8s），故正式 043 Freeze 将 Frame 设为 `effort=off`、`maxTokens=6000`（仍 8 文件 / 32k 字符 / 75s 默认、90s 硬上限），并提高单格根请求上限至 64；尝试保留为私有 `043-attempt1`/`043-attempt2`。
