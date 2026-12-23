# 区间差集盲测

Pi 1.10.0，openai/gpt-6.3-astra，medium。项目 HEAD ea4b38c481324b46a928c0ba894983a11dd19944。A 关闭扩展，C 仅显式加载 src/extension.ts。两个新进程并行，独立空目录、相同 task.txt，未提示实验目的、调度或成本目标。目录隔离而非安全沙箱。验收脚本未发给模型。

|组|独立验收|CLI 墙钟|助手响应|首请求输入|累计 input|output|cacheRead|totalTokens|
|---|---|---|---|---|---|---|---|---|
|A|2005/2005|24.611s|4|1668|2386|807|5394|8587|
|C|2005/2005|31.920s|5|2222|3189|1041|9905|14135|

均使用排序扫描线，O(n log n)。C 可见计算工具但没有查询资源、咨询或委托，多一次 edit。首请求多 554 输入 token；其余差距还受轮数、缓存、自测和服务延迟影响。totalTokens 含缓存读取，不是账单。各组仅一次，无法推断稳定收益。无子调用，未生成扩展 trace；数据来自 Pi CLI 事件。

在此目录执行 `python3 summary.py` 查看事件汇总，`python3 -B check.py A` 和 `python3 -B check.py C` 复验。种子 317，2000 组随机差分（列表及迭代器）、3 组非法输入、超大坐标和 6 万区间各 1 组。重新执行模型时将 run.sh、task.txt、check.py、summary.py 复制到新空目录后运行 `bash run.sh`（会消耗额度）。logs-*/events.jsonl 为原始本地会话事件，请勿直接公开。
