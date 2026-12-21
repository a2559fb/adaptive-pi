# v1.4.2 PR-2 · 047-D 重新核算

公开汇总核对：路径 A 强 I+O 46733，路径 F 强 I+O 36232，F Flash 21262，触发配对 2，物理汇总引用 {'requests': 62, 'strong_io': 64103, 'flash_io': 21262, 'cache_read': 271052, 'cache_write': 0, 'cost_usd_estimate': 1.39117506}（公开模式未独立去重）。

## 首请求分解（本地只读 trace）

- 合计 Δfirst = 11195（uncached input 10748, output 447, cache_write 0）；Δlater = -434；统一 Δ=10761。
- 输入输出分解见 `first-request-breakdown.json`；没有实际出站字节能进一步分离 tokenizer、序列化和历史重放，保持 unknown。

## 时间与证据

- 本地逐请求 trace 的 old-clock 指纹：negative=10, zero=2, positive=0；负时长保留为 `invalid_order`，相等标 `resolution_limited`，不取绝对值或补 1ms。
- 四条触发分支的 E/C/freeze/后续修改/交付偏序见 `evidence-timeline.jsonl`；旧 trace 没有声明必需套件清单，因此 G 保持 unknown，不能用隔离验收通过替代 G。
- `workqueue-review.md` 已移除旧审计对题名/隐藏错误的硬编码；公开失败未进入后续请求的证据缺失时标 unknown。

## 无法恢复项

- 原始用户/工具正文与最终出站字节不在公开档案，未重建；
- 工作树前后版本和隐藏验收细项仅在授权私有环境，公开报告只保留脱敏状态；
- 失败尝试与主尝试分列，不把失败重试耗用混入成功部署路径。

