# new_multimodule_2 / workqueue 失败复盘

- 正常交付：True；按时/产物通过：False；强模型 I+O：8147；时长：59565 ms。
- 请求数：8；请求类别：[{'category': 'read_explore', 'kinds': 'read_explore', 'noncached_io': 1409}, {'category': 'read_explore', 'kinds': 'read_explore', 'noncached_io': 1201}, {'category': 'modify', 'kinds': 'modify', 'noncached_io': 1975}, {'category': 'modify', 'kinds': 'modify', 'noncached_io': 392}, {'category': 'modify', 'kinds': 'modify', 'noncached_io': 932}, {'category': 'modify', 'kinds': 'modify', 'noncached_io': 1360}, {'category': 'verify', 'kinds': 'verify', 'noncached_io': 662}, {'category': 'delivery', 'kinds': 'none', 'noncached_io': 216}]。
- 可见公开检查通过：True；可见失败反馈：False。
- 私有隔离信息：public ci_gate passed after edits; final delivery followed; hidden suite raised LeaseError on engine lease validation。
- 不可由现有记录推断：无法确认模型是否看见隐藏要求、是否存在未追踪 Shell 修改、公开套件是否覆盖租约 fencing 语义。
- 结论：公开全绿后直接交付、隐藏验收发现 lease 校验错误，属于“公开证据覆盖不足”的过早完成风险案例；不能用隐藏通过替代公开 G，也不重新计入独立成功样本。
