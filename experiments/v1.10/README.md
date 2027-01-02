# ENV-K7C · 旧明细的必要观察与固定交付程序

[登记](../../docs/v1.10-env-k7c-plan.md) · [变体和动作](./k7c-cases.json) · [报告](../reports/v1.10-env-k7c-bounds.md) · [数据](../data/v1.10/k7c.json)

从仓库根执行，环境同 K7。只在临时目录执行合成 Git、禁网 Pi SDK 和固定接收函数，不需要认证或私有记录。内部 host 与 views 不单独运行。没有线上入口。

```bash
set -euo pipefail
umask 077
python3 -I -B experiments/v1.10/audit_k7c.py | cmp - experiments/data/v1.10/k7c.json
python3 -I -B experiments/v1.10/k7c_evidence_test.py
node --test experiments/v1.10/k7c.test.mjs
```

- `neighbors[].delta` 是相对原世界实际返回不同文本的动作；`changed` 是应交报告是否改变。动作码同下方 K7。只对改变答案的变体要求至少一次能区分的观察。`covers` 是极小集合，`orders` 为单批顺序数，`bounds` 是原项目查询数、旧明细返回字节、完整请求体字节三项独立下界。
- `actual` 是落盘及内存传输观测，`witness` 是相同路径独立重建的成本，`allPass` 包括登记变体上同一程序的反事实结果。只有三项均达界且交付同样正确才列入 `eligible`。`sameP`、`splitF` 是重新编码，不是额外样本。有权访问有限证据时可另用 `--saved` 离线复算。

# ENV-K7 · 已恢复文件与后续计算（实测首笔中断，已关闭）

[登记](../../docs/v1.10-env-k7-plan.md) · [任务](./k7-cases.json) · [旧工作](./k7-saved.json) · [报告](../reports/v1.10-env-k7-interrupted.md) · [预演](../data/v1.10/k7-preflight.json) · [中断](../data/v1.10/k7-live.json)

从仓库根执行。与 K6 一样使用固定 Linux、Git、Node 和 Pi SDK，另需 GNU timeout。只在临时合成项目重新生成旧工作和禁网预演。内部生产者与 SDK worker 不单独运行，不需要凭据，最后的验证器只复核已观察前缀。

```bash
set -euo pipefail
umask 077
python3 -I -B experiments/v1.10/k7_oracle.py
python3 -I -B experiments/v1.10/audit_k7.py | cmp - experiments/data/v1.10/k7-preflight.json
python3 -I -B experiments/v1.10/k7_live_verify.py
python3 -I -B experiments/v1.10/k7_evidence_test.py
node --test experiments/v1.10/k7.test.mjs experiments/v1.10/k7-results.test.mjs
```

- P 当前表和完整补丁，F 另有从同补丁恢复的 CSV。E 读、I 属性、L 目录、A/B 按第一/第二分类列求和；0 当前 CSV、1 补丁、2 旧 CSV。脚本仅用于覆盖编码和边界，非实测任务结果。
- `timesMs` 依次为打开、开始、传输尝试、SDK 返回、停止。全零 SDK 向量不是已知用量；`fullComparison=null`。可选的 `--saved` 需另行获准的本地有限证据。禁止重发或续跑旧格。

# ENV-K6 · 退出进程后的产物引用和多文件捕获

[登记](../../docs/v1.10-env-k6-plan.md) · [夹具](./k6-cases.json) · [报告](../reports/v1.10-env-k6-continuity.md) · [数据](../data/v1.10/k6.json)

从仓库根执行，Linux、Git 2.98.0、Node 26、Python 3 和锁定的 Pi SDK。默认复算在临时合成项目中启动两个先后退出的禁网 SDK 进程，另测隔离工作树，允许受控 Git；不单独运行内部 driver 或 host，不需凭据。链接替换只在独立本机组件测试中构造。

```bash
set -euo pipefail
umask 077
python3 -I -B experiments/v1.10/audit_k6.py | cmp - experiments/data/v1.10/k6.json
python3 -I -B experiments/v1.10/audit_k6.py --verify
python3 -I -B experiments/v1.10/k6_evidence_test.py
node --test experiments/v1.10/k6.test.mjs
```

- A：N 原生、S 去证据前缀、B 核对工作绑定。每个项目 `stages` 按原根、进程重启排列。各数组依次为 E0、I1、P2、E1/E0/E2、转交不读、同名普通文件，`delivered` 只计前四次整次分派。E 证据字符串，I 内部 ID，P 路径，X 展开为 ID、类型和路径，F 普通文件。`lines` 为去产物目录前缀的输入行，`wire` 为读回正文，均累计 JSON 转义和重放；`proof/loads` 计逐项核验/绑定载入。`controls.rejected` 为拒绝前已加载的绑定数和已验过的合法正文数，非实际出站次数。
- B：`scales[].git/exact` 按 G 逐个新增文件、T 临时索引批量顺序；`scratch` 为 T 各命令结束后测得的最大文件数、逻辑字节。只接受逐字绑定的合成差异，在独立副本实际应用。
- `--verify` 从已观察的接收形态和开销、冻结夹具重建协议算术与 Git 恢复；不代替现场观察。经授权，可用 `python3 -I -B experiments/v1.10/audit_k6.py --saved "$PRIVATE_K6"` 只读复核有限投影、原始合成补丁和读取结果、恢复后文件摘要及判断表。

# ENV-K5 · 宿主捕获、中断和跨会话交接

[登记](../../docs/v1.10-env-k5-plan.md) · [脚本](./k5-cases.json) · [报告](../reports/v1.10-env-k5-host.md) · [逐格数据](../data/v1.10/k5.json)

从仓库根执行。Linux、Git 2.98.0、Node 26、Python 3、锁定的 Pi SDK。只对合成仓库运行；Python 建临时 HOME、隔离 Git 配置，禁用 Node 网络，允许本地 Git。内存装载钩子只作用于临时进程。无需凭据，不单独启动 `k5-host.mjs`。四个超时格各实际等待宿主约 2 秒。

```bash
set -euo pipefail
umask 077
python3 -I -B experiments/v1.10/audit_k5.py | cmp - experiments/data/v1.10/k5.json
python3 -I -B experiments/v1.10/audit_k5.py --verify
python3 -I -B experiments/v1.10/k5_evidence_test.py
node --test experiments/v1.10/k5.test.mjs
```

- 默认命令实走 48 格 SDK，检验先前登记、子树见证、根会话与终态、磁盘补丁及两个独立副本的恢复。N 是原生，G 是受限候选；`disk/read` 分别按登记的原始文件和新根会话已知地址读回的完整内容应用。未通过检查时 `apply=null`，无产物格不纳入恢复分母。
- `frames` 顺序为根、隔离、只读；含 prior 和接收者。每个 `refs` 格的 `forms` 按原根 E/I/P、再新根 E/I/P 排列，记录证据字符串、内部登记 ID、路径在子端的实际形态。`git` 只计本次主任务捕获；`firstWire` 是新根第一次取全主补丁所带入的读取正文（含续页重放），`allWire` 计全部 `read` 正文重放。均按 JSON 转义字节，不含外引号。`total` 是主工作合成用量标签；`unknown=null` 不补成已知零。
- `--verify` 重建夹具、协议算术及应用结果；接收形态来自公开行，不由 Git 推断。经授权可用 `python3 -I -B experiments/v1.10/audit_k5.py --saved "$PRIVATE_K5"` 只读核验有限见证、实际读取页、登记补丁、接收投影、恢复文件和判断表。二者均不替代宿主现场核验；不向任意仓库提供应用外部补丁的入口。

# ENV-K4 · 隔离工作树、补丁和实际文件恢复

[登记](../../docs/v1.10-env-k4-plan.md) · [17 个写入脚本](./k4-cases.json) · [报告](../reports/v1.10-env-k4-recovery.md) · [逐项数据](../data/v1.10/k4.json)

从仓库根执行。原环境 Linux、Git 2.98.0、Node 26、Python 3 与锁定的 Pi SDK。只在临时 Git 仓库操作受权合成文件；默认命令由 Python 隔离配置并禁用 Node 网络，允许受控的本地 Git 子进程。无需模型或凭据，不单独启动内部 `k4-host.mjs`。

```bash
set -euo pipefail
umask 077
python3 -I -B experiments/v1.10/audit_k4.py | cmp - experiments/data/v1.10/k4.json
python3 -I -B experiments/v1.10/audit_k4.py --verify
python3 -I -B experiments/v1.10/k4_evidence_test.py
node --test experiments/v1.10/k4.test.mjs
```

- 默认命令实走 SDK 根、子、新根会话，核对工具回执、文件与索引。清理前子树由 `k4-capture.mjs` 见证；`k4_witness.py` 在子树清理后独立检查父端和留存产物。每种输入在新的同基线临时副本用普通 Git 应用，`k4_replay.py` 同时验业务值和逐文件原字节。
- `frames` 顺序为第一根端、子端、新根端；`parent` 按脚本写入顺序。N 为留存原字节，R 为新根端已知路径读回，L 只补 N 末尾 LF，G 为清理前旁路 Git 差异。`check/apply` 是退出码，null 表示检查失败未应用；`present` 可能只是旧文件还在。汇总 `presentAfterApply` 另要求应用成功。无变化对照不计入恢复分母。`rejected` 顺序为读取前、返回前、跨工作。
- `--verify` 用冻结夹具和公开投影核对协议、应用与验收，不重建实际会话。获授权后用 `python3 -I -B experiments/v1.10/audit_k4.py --saved "$PRIVATE_K4"` 只读复核保留的合成见证、回执投影、补丁、应用后文件及判断表。两种复算均不接受任意外部补丁。

# ENV-K3 · 多文件目录属性：常驻与按需

[登记](../../docs/v1.10-env-k3-plan.md) · [八个项目](./k3-cases.json) · [报告](../reports/v1.10-env-k3-directory.md) · [禁网预演](../data/v1.10/k3-preflight.json) · [实测投影](../data/v1.10/k3-live.json)

从仓库根执行。依赖 Linux、GNU timeout、Python 3、Node 26 内置 SQLite 和锁定的 Pi SDK。脚本不读用户配置，不联网。通过审计器在受限临时目录中调用 `k3-check.mjs`；其中一个模拟请求会故意阻塞至 5 秒外层超时。

```bash
set -euo pipefail
umask 077
python3 -I -B experiments/v1.10/k3_oracle.py
python3 -I -B experiments/v1.10/audit_k3.py | cmp - experiments/data/v1.10/k3-preflight.json
python3 -I -B experiments/v1.10/k3_live_verify.py
python3 -I -B experiments/v1.10/k3_evidence_test.py
node --test experiments/v1.10/k3*.test.mjs
```

- `audit_k3.py` 重建 26 个脚本，包括 3 个中断及清理前取证。`k3_oracle.py` 独立计算业务值和请求体，`k3_ledger.py` 核对事件与见证，`k3_score.py` 以全部项目计算 D−M。离线脚本不是任务样本。
- M 在每次 `read` 声明附全目录属性，D 仅按需取得。两侧均支持直接读表、分组和 `ls/stat`。`rows` 按实测顺序；`frames[].batch` 中 L 是目录，E/I 表示原表/属性，A/B 表示按第一/第二分类列分组，末位数字为文件名排序后的零基下标。同一数组是同一帧，实测末帧均单独写入。`usage` 为含缓存输入、输出、读缓存、写缓存、总量、其中推理，缺项为 null。`usdE7` 单位千万分之一美元。
- `attachedBytes` 计每轮声明新增字节；`listWireBytes/rawWireBytes` 包括实际重放的转义正文。`beforeList` 指此前未取得 L 回执且本轮未请求 L，不排除 M 已有常驻属性。分组的 `beforeRaw/withRaw/afterRaw` 仅看同文件。按项目去一的数对顺序为 M、D。
- 正式批已关闭。公开模式仅重算脱敏投影；授权核查者可用 `python3 -I -B experiments/v1.10/k3_live_verify.py --saved "$PRIVATE_K3"` 核对原始事件、独立文件见证、CSV 和摘要，预演另用 `audit_k3.py --saved`。均不执行实模请求。

# ENV-K2 · 文件属性与就地计算

[登记](../../docs/v1.10-env-k2-plan.md) · [八个新项目](./k2-cases.json) · [报告](../reports/v1.10-env-k2-locality.md) · [禁网预演](../data/v1.10/k2-preflight.json) · [实测投影](../data/v1.10/k2-live.json)

从仓库根目录执行，依赖 Linux、Python 3、Node 26 内置 SQLite 和锁定的 Pi SDK。只在临时目录中运行模拟，模型请求为零，不需要用户配置。由审计器启动受限的 `k2-check.mjs`，不要在项目根单独运行内部脚本。

```bash
set -euo pipefail
umask 077
python3 -I -B experiments/v1.10/k2_oracle.py
python3 -I -B experiments/v1.10/audit_k2.py | cmp - experiments/data/v1.10/k2-preflight.json
python3 -I -B experiments/v1.10/k2_live_verify.py
python3 -I -B experiments/v1.10/k2_evidence_test.py
node --test experiments/v1.10/k2*.test.mjs
```

- `audit_k2.py` 验证 23 个断网脚本。完整编码由 `k2_oracle.py` 从合成夹具重建；`k2_witness.py` 在子进程退出后、清理工作树之前独立核对挂载和文件。两个非零退出脚本各保留一个未完成目录的检查结果。`k2_evidence_test.py` 是事后回归，不计入预演或实测。
- B 为普通读取说明；M 仅附加文件属性，两侧均可 `stat`。实测 `rows` 按执行顺序列出 16 个起点。`frames[].batch` 中 E/I 为整表/属性，A/B 为按第一/第二分类列分组；每格均以单独写入结束。`usage` 顺序为含缓存输入、输出、读缓存、写缓存、总量和输出内推理，缺报为 null；`usdE7` 是千万分之一美元。
- `rawBytes` 只数返回的原表正文；`rawWireBytes` 计转义和每次重放，均不计本机分组的输入。`comparison.lessRaw/moreRaw` 限双方都通过的配对，主判据则保留全部八个项目。公开验证器复算脱敏投影，不是原始证据复核。
- 实测已关闭。授权核查者可用 `python3 -I -B experiments/v1.10/k2_live_verify.py --saved "$PRIVATE_K2"` 只读复核事件、计量、独立磁盘见证和 CSV；预演归档另用 `audit_k2.py --saved`。均无实模重放。

# ENV-K1 · 既有汇总与按需 SQLite 计算（实测已停）

[登记](../../docs/v1.10-env-k1-plan.md) · [八个项目](./k1-cases.json) · [报告](../reports/v1.10-env-k1-compute.md) · [断网结果](../data/v1.10/k1-preflight.json) · [实测投影](../data/v1.10/k1-live.json)

从仓库根目录执行。使用 Python 3、Node 26 的内置 SQLite、锁定的 Pi SDK 和临时目录；不读取用户凭据或联网。请通过审计器调用受限的 `k1-check.mjs`，不要在工作树根单独运行内部脚本。

```bash
set -euo pipefail
python3 -I -B experiments/v1.10/k1_oracle.py
python3 -I -B experiments/v1.10/audit_k1.py | cmp - experiments/data/v1.10/k1-preflight.json
python3 -I -B experiments/v1.10/k1_live_verify.py
node --test experiments/v1.10/k1*.test.mjs
```

- `k1-work.mjs` 只在显式分组动作执行时运行固定 SQL。共享前缀的只读结果凭本地作用域核验，不重算。19 个禁网脚本验证授权、分支、计量、停止和文件。预演完整路径由 `k1_score.py` 单独按物理事件和可比路径复核。
- 实测 **HOLD_INCOMPLETE**，无联网重放入口。`rows` 按已启动的项目和引擎排序。S 仅文件、Q 可选计算；P 是共享前缀，N/R 是读取不同汇总表后的片段。`frames[].batch` 中 E/T 为原表/汇总表，A/B 为按第一/第二分类列分组。`usage` 顺序为含缓存输入、输出、缓存读、缓存写、总量和输出内推理；`usdE7` 是千万分之一美元。
- `settledSegments` 不含中断的最后一段；`interrupted` 保留终端与用量缺失。已交付路径和两个子表均不能替代缺失的完整比较。公开模式只复算投影，授权核查可用 `python3 -I -B experiments/v1.10/k1_live_verify.py --saved "$PRIVATE_K1"` 核对私有事件、写后回读与 CSV，预演归档另用 `audit_k1.py --saved`。实测未完成独立现场磁盘取证。

# ENV-I18 · 既有样例和独立查证

[登记](../../docs/v1.10-env-i18-plan.md) · [八个项目](./i18-cases.json) · [报告](../reports/v1.10-env-i18-verification.md) · [预演数据](../data/v1.10/i18-preflight.json) · [逐帧实测](../data/v1.10/i18-live.json)

从仓库根目录执行，依赖 Linux、Python 3、Node 26 和锁定的 Pi SDK。下列步骤不调用真实模型，不需要用户凭据。Python 在临时目录中启动禁网的 Node；不要在工作树中直接启动内部 `i18-check.mjs`。

```bash
set -euo pipefail
python3 -I -B experiments/v1.10/i18_oracle.py
python3 -I -B experiments/v1.10/audit_i18.py | cmp - experiments/data/v1.10/i18-preflight.json
python3 -I -B experiments/v1.10/i18_live_verify.py
node --test experiments/v1.10/i18*.test.mjs
```

- `i18-work.mjs` 使用原生文件工具及确定性参考程序，`i18-run.mjs` 只接受注入的授权和传输。断网预演穷举 32 种配置、运行 17 个脚本并核对实际落盘。读取、接续检查和显式运行参考程序分别计量。
- `rows` 是按现场顺序的 16 个独立起点。`cell` 为项目零基下标和 N/R，`choice` 为落盘选项下标。`frames[].batch` 中 V 表示一次显式计算，F/H/O 表示文件、历史、已完成输出，一个字符串是一次动作。实测全部末帧均为单独写入。逐帧 `usage` 顺序为含缓存输入、输出、缓存读、缓存写、总量、输出内推理，缺失为 null；`usdE7` 单位为千万分之一美元。
- `comparison.routes` 只看**变化来源**与计算的相对时序，`previewOnly` 不表示没读文件或其他来源。`allSourceByteDelta` 是离线按相同全读动作重建的结果和接续体字节差，不是额外请求。分组和逐项目去一表都不增加样本量。
- 实测批已关闭。公开复核只重算投影，不能还原原始证据。授权核查者用 `python3 -I -B experiments/v1.10/i18_live_verify.py --saved "$PRIVATE_I18"` 核对独立事件、请求摘要、计量、文件见证和 CSV，预演归档另用 `audit_i18.py --saved`。二者均不发起联网请求。

# ENV-I17 · 同一读写入口，历史事实与落盘验收

[登记](../../docs/v1.10-env-i17-plan.md) · [六个项目](./i17-cases.json) · [实测报告](../reports/v1.10-env-i17-delivery.md) · [实测逐帧](../data/v1.10/i17-live.json) · [离线预演](../reports/v1.10-env-i17-preflight.md) · [预演数据](../data/v1.10/i17-preflight.json)

从仓库根目录执行，依赖 Linux、Python 3、Node 26 和锁定的 Pi SDK。以下命令无真实传输、无凭据、无模型调用。Python 以临时 HOME 启动禁网且不能再建子进程的 Node，在清理前从磁盘独立复查文件。不要直接在项目内启动内部 `i17-check.mjs`。

```bash
set -euo pipefail
python3 -I -B experiments/v1.10/i17_oracle.py
python3 -I -B experiments/v1.10/audit_i17.py | cmp - experiments/data/v1.10/i17-preflight.json
python3 -I -B experiments/v1.10/i17_live_verify.py
node --test experiments/v1.10/i17*.test.mjs
```

`i17-work.mjs` 调用 Pi 原生文件工具；`i17-run.mjs` 只接受注入的传输与授权。检查器使用合成目标和内存替身。四条写入脚本的请求体由 Python 独立重建，另有三条不交付与十条停止脚本。`i17_ledger.py` 分别核算一次实际发生和每条可比路径的成本。合成数据不计入实测。

- 实测批已关闭。`i17_live_verify.py` 没有联网入口。公开模式仅按投影复算，授权核查者可用 `python3 -I -B experiments/v1.10/i17_live_verify.py --saved "$PRIVATE_I17"` 从受限原始事件核对实际出站摘要、终态、文件见证及 CSV。合成预演另用 `audit_i17.py --saved`，两种目录不可混用。
- `rows` 按夹具顺序；P 是共享前缀，N/X/Y 为分歧后的实际片段。`frames[].calls` 中每个字符串是一次读动作，F/H/O 为三个来源；`choice` 是按字段顺序的零基下标。`usage` 为含缓存输入、输出、缓存读、缓存写、总量和推理子项，缺失为 null。`usdE7` 以千万分之一美元计。`comparison.checks` 各有两个布尔值，依次验收 X、Y；NN 与 XY 为等权比较，`physical` 才是本机逐次总账。

# ENV-I16 · 等信息的来源搬迁和配置交付

[登记](../../docs/v1.10-env-i16-plan.md) · [报告](../reports/v1.10-env-i16-relocation.md) · [任务](./i16-cases.json) · [结果](../data/v1.10/i16.json)

仓库根目录，Linux、Node 26.15.1、锁定的 Pi 1.10.0 依赖、Python 3。以下命令不需要联网、凭据或模型。只重建协议和验收，不重新生成真实答复。

```bash
set -euo pipefail
python3 -I -B experiments/v1.10/i16_oracle.py
python3 -I -B experiments/v1.10/i16_verify.py
node --test experiments/v1.10/i16*.test.mjs
repo=$(pwd -P)
scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT
(cd "$scratch" && env -i HOME="$scratch" TMPDIR="$scratch" LANG=C.UTF-8 TZ=UTC PATH=/usr/bin:/bin PI_OFFLINE=1 \
  node --permission --no-warnings --allow-fs-read="$repo/package.json" --allow-fs-read="$repo/node_modules" \
  --allow-fs-read="$repo/experiments/v1.10" --allow-fs-read="$scratch" --allow-fs-write="$scratch" \
  "$repo/experiments/v1.10/i16-check.mjs")
```

- `i16-check.mjs` 测试 170 个模拟传输和 10 种异常，子进程权限和网络均关闭。研究代码不默认提供任何传输、凭据或写入真实项目的能力。
- `i16_verify.py` 独立编码、重建预检摘要，复核 28 格配置及判据。授权核查者可另用 `python3 -I -B experiments/v1.10/i16_verify.py --saved "$PRIVATE_I16"` 核对逐次事件、实际出站摘要、三份原始清单和判定表。不要提交私有材料。闸门不是第 29 格。

# ENV-I15 · 终端证据、可选历史与不完整交付

[主登记](../../docs/v1.10-env-i15-plan.md) · [补查](../../docs/v1.10-env-i15-controls.md) · [报告](../reports/v1.10-env-i15-terminal.md) · [主表](../data/v1.10/i15.json) · [实测](../data/v1.10/i15-live.json) · [对照](../data/v1.10/i15-controls.json)

仓库根目录，环境同 I14。以下只在本机重建合成流或核查已记录数字，**不使用模型、认证或网络**：

```bash
set -euo pipefail
python3 -I -B experiments/v1.10/audit_i15.py | cmp - experiments/data/v1.10/i15.json
python3 -I -B experiments/v1.10/audit_i15.py --verify
python3 -I -B experiments/v1.10/i15_live_verify.py
python3 -I -B experiments/v1.10/audit_i15_controls.py | cmp - experiments/data/v1.10/i15-controls.json
python3 -I -B experiments/v1.10/audit_i15_controls.py --verify
node --test experiments/v1.10/i15*.test.mjs
```

- A 和 C 的两个 `audit` 命令会在禁网 Node 进程内用真实 SDK 解码合成 SSE。可分别加 `--retain` 和不同的仓库外新绝对路径留存；父目录须已存在。不要直接运行内部 worker。
- B 的 `i15_live_verify.py` 独立编码登记的 20 种可能请求体、检查预检摘要和已记录的部分结果。20 种形状不是 20 次实测。实际批次第三笔停止，无法复原该笔用量和原因，不上线补跑。三个 Python 入口均可加 `--saved` 和对应私有批次目录只读核对；B 还核验原有私有入口和预检清单的摘要。不要提交这些材料。

# ENV-I14 · 并发咨询、迟到用量与实模核账

[登记](../../docs/v1.10-env-i14-plan.md) · [报告](../reports/v1.10-env-i14-receipts.md) · [本地时序](../data/v1.10/i14.json) · [线上数值](../data/v1.10/i14-live.json)

Linux、Node 26.15.1、Pi 1.10.0、基线 Git 对象、/usr/bin/python3、干净 TMPDIR。仓库根目录运行以下命令，**全部离线，无模型请求**：

```bash
set -euo pipefail
python3 -I -B experiments/v1.10/audit_i14.py | cmp - experiments/data/v1.10/i14.json
python3 -I -B experiments/v1.10/audit_i14.py --verify
python3 -I -B experiments/v1.10/i14_live_verify.py
node --test experiments/v1.10/i14.test.mjs
```

- `audit_i14.py` 在临时目录内使用真实生产咨询与本地受控执行器，Node 子进程禁网。不要直接运行内部 worker。需要本地留存时给生成命令加 `--retain "$PRIVATE_CONSULT"`，必须为仓库外未使用的绝对路径且父目录已存在。回读：`python3 -I -B experiments/v1.10/audit_i14.py --saved "$PRIVATE_CONSULT"`。
- `i14_live_verify.py` 只核对已记录的两次真实 Kimi 请求，不提供联网运行模式。公开表可验算，不能据此重现真实响应。拥有该次原始授权材料的本地核查者可用 `python3 -I -B experiments/v1.10/i14_live_verify.py --saved "$PRIVATE_LIVE"` 另核出站摘要和底层证据；不要提交私有材料。

# ENV-I13 · 分派、结算与会话复算

[登记](../../docs/v1.10-env-i13-plan.md) · [补查](../../docs/v1.10-env-i13-controls.md) · [报告](../reports/v1.10-env-i13-accounting.md) · [分派](../data/v1.10/i13.json) · [会话](../data/v1.10/i13-controls.json)

Linux、Node 26.15.1、Pi 1.10.0、锁定的客户端 7.59.0、基线 Git 对象、/usr/bin/python3、干净 TMPDIR。仓库根目录执行：

```bash
set -euo pipefail
python3 -I -B experiments/v1.10/audit_i13.py | cmp - experiments/data/v1.10/i13.json
python3 -I -B experiments/v1.10/audit_i13.py --verify
python3 -I -B experiments/v1.10/audit_i13_controls.py | cmp - experiments/data/v1.10/i13-controls.json
python3 -I -B experiments/v1.10/audit_i13_controls.py --verify
node --test experiments/v1.10/i13*.test.mjs
```

- 只运行上述入口。主批用原生 SDK 流、本地适配器和内存传输替身，真实工具仅在指定格读取临时合成文件。补查独立重建主批后，在禁子进程的第二个 Node 进程中读新会话、抽出分支。两个 Node 进程均禁网，主批允许初始化临时 Git 所需的子进程，不是通用安全沙箱。无真实模型、认证或网络服务。
- 默认删除临时材料。分别给两条生成命令加 `--retain "$PRIVATE_DISPATCH"` 和 `--retain "$PRIVATE_RETRO"` 可存入两个未使用的仓库外绝对路径，父目录须为已有私有目录。不要提交原始材料。回读用 `python3 -I -B experiments/v1.10/audit_i13.py --saved "$PRIVATE_DISPATCH"` 与 `python3 -I -B experiments/v1.10/audit_i13_controls.py --saved "$PRIVATE_RETRO"`。`--verify` 只复核公开数据和绑定，不代替回读。

# ENV-I12 · 新交付、调度与计量

[主批登记](../../docs/v1.10-env-i12-plan.md) · [补充登记](../../docs/v1.10-env-i12-controls.md) · [报告](../reports/v1.10-env-i12-triggers.md) · [请求位置](../data/v1.10/i12.json) · [交叉对照](../data/v1.10/i12-controls.json)

Linux、Node 26.15.1、Pi 1.10.0（含 I11 原示例）、基线 Git 对象、带 FTS5 的 /usr/bin/python3、干净 TMPDIR。仓库根目录执行：

```bash
set -euo pipefail
python3 -I -B experiments/v1.10/audit_i12.py | cmp - experiments/data/v1.10/i12.json
python3 -I -B experiments/v1.10/i12_verify.py
python3 -I -B experiments/v1.10/audit_i12_controls.py | cmp - experiments/data/v1.10/i12-controls.json
python3 -I -B experiments/v1.10/audit_i12_controls.py --verify
node --test experiments/v1.10/i12.test.mjs
```

- 只运行上述入口。主批在临时项目使用真实排队、工具分派与自动重试；附加对照分别在 Agent 流入口和 SDK 本地物理适配器应答，不需要任何外部模型、提供者或配置。工具只读写合成工作树内固定文件。Node 子进程禁网，保留初始化临时 Git 所需的子进程能力，不是任意代码的安全沙箱。
- 默认删除临时文件。两条生成命令可分别在脚本名后加 `--retain "$PRIVATE_TRIGGERS"` 或 `--retain "$PRIVATE_METER"`，路径须为不同、未使用、仓库外的绝对路径，父目录为已有私有目录。不要提交原始材料。回读用 `python3 -I -B experiments/v1.10/i12_verify.py --saved "$PRIVATE_TRIGGERS"` 和 `python3 -I -B experiments/v1.10/audit_i12_controls.py --saved "$PRIVATE_METER"`。仅核公开数据不等于回读原会话与追踪。

# ENV-I11 · 路由输入与消息来源

[主批登记](../../docs/v1.10-env-i11-plan.md) · [首轮补充登记](../../docs/v1.10-env-i11-controls.md) · [报告](../reports/v1.10-env-i11-routing-inputs.md) · [回放](../data/v1.10/i11.json) · [首轮](../data/v1.10/i11-controls.json)

Linux、Node 26.15.1、Pi 1.10.0（含原始示例和文档）、基线 Git 对象、带 FTS5 的 /usr/bin/python3、干净 TMPDIR。在仓库根目录运行：

```bash
set -euo pipefail
node --no-warnings experiments/v1.10/audit_i11.mjs | cmp - experiments/data/v1.10/i11.json
python3 -I -B experiments/v1.10/i11_verify.py
python3 -I -B experiments/v1.10/audit_i11_controls.py | cmp - experiments/data/v1.10/i11-controls.json
python3 -I -B experiments/v1.10/audit_i11_controls.py --verify
node --test experiments/v1.10/i11.test.mjs
```

- 只运行上述入口。主批提取两段锁定的原路由回调并使用本地替身，不初始化真实提供者；子进程禁网、禁止再派生。首轮对照用真实 Pi 与 Adaptive Pi，仅允许本地合成项目和检查器，保留子进程能力供 Git 使用。分类与生成都不接模型。内部 `i11-host.mjs`、`i11-delivery.mjs` 不直接运行。
- 默认清理。可在两条生成命令的脚本名后分别加 `--retain "$PRIVATE_REPLAY"` 和 `--retain "$PRIVATE_DELIVERY"`。必须分别指向仓库外、父目录已存在、从未使用的私有绝对路径。**不要提交原始材料**。以 `python3 -I -B experiments/v1.10/i11_verify.py --saved "$PRIVATE_REPLAY"` 和 `python3 -I -B experiments/v1.10/audit_i11_controls.py --saved "$PRIVATE_DELIVERY"` 只读复核；无私有批次仍能按上面命令重新生成并独立核对。

# ENV-I10 · 路由与实际接收者

[登记](../../docs/v1.10-env-i10-plan.md) · [报告](../reports/v1.10-env-i10-recipients.md) · [脱敏数据](../data/v1.10/i10.json)

Linux、Node 26.15.1、Pi 1.10.0、基线 Git 对象、带 FTS5 的 /usr/bin/python3、干净 TMPDIR。仓库根目录执行：

```bash
set -euo pipefail
node experiments/v1.10/audit_i10.mjs | cmp - experiments/data/v1.10/i10.json
python3 -B experiments/v1.10/i10_verify.py
node --test experiments/v1.10/i10.test.mjs
```

- 只运行审计入口。先以冻结的 I9 宿主重建并复核 36 格，再由 `i10-host.mjs` 在 12 个合成截面上做直接与虚拟选择。真实路由只在本地检查器内运行；替换宿主流入口，不接通任何提供者，压缩在生成前中止。`i10-views.mjs` 只做离线反事实。禁用 Node 网络，保留临时 Git 初始化能力，并非通用安全沙箱。
- 默认删除临时文件。可选 `node experiments/v1.10/audit_i10.mjs --retain "$PRIVATE_BATCH"`，只接受现有私有父目录下、仓库外、从未使用的绝对路径。务必使用独立的私有存储，**不要提交原始批次**。只留存明确列出的合成源、观察、候选渲染、逐格 CSV、脱敏结果和文件校验清单，不复制整个临时项目。复核时用 `python3 -B experiments/v1.10/i10_verify.py --saved "$PRIVATE_BATCH"`，不重跑宿主，不写回旧批次。无参数时仅复核公开数据。普通与压缩路径、五种投影均为同批配对。

# ENV-I9 · 记忆删除、切换供应商与手动压缩

[协议](../../docs/v1.10-env-i9-plan.md) · [压缩补充登记](../../docs/v1.10-env-i9-controls.md) · [报告](../reports/v1.10-env-i9-replay.md) · [重开数据](../data/v1.10/i9.json) · [压缩数据](../data/v1.10/i9-controls.json)

Linux、Node 26.15.1、Pi 1.10.0、基线 Git 对象、带 FTS5 的 /usr/bin/python3 和干净 TMPDIR。仓库根目录执行：

```bash
set -euo pipefail
node experiments/v1.10/audit_i9.mjs | cmp - experiments/data/v1.10/i9.json
node experiments/v1.10/audit_i9_controls.mjs | cmp - experiments/data/v1.10/i9-controls.json
python3 -B experiments/v1.10/i9_verify.py
python3 -B experiments/v1.10/i9_compact_verify.py
node --test experiments/v1.10/i9.test.mjs
```

- 只从两个审计入口运行。首批 `i9-host.mjs` 在本地虚拟供应商间重开同一会话；隔离层只放行新的无关输入。`i9-views.mjs` 对同一原始输入离线比较四种投影，不交给脚本。第二批先复现首批，再由 `i9-compact.mjs` 重开同一批合成会话，手动压缩在摘要生成前取消，不启动模型。
- Python 在清理前直接查临时 SQLite 和 JSONL，核对授权、配对、前缀、切点与消息来源；独立执行只核对脱敏归档和摘要。`rows` 中的整数投影索引对应各自文件的 `profiles`，相同投影共用描述，不合并试验格。子进程禁用 Node 网络，保留固定 Git 子进程能力，并非通用安全沙箱。

# ENV-I8 · 工具声明、发现与历史回执

[协议](../../docs/v1.10-env-i8-plan.md) · [报告](../reports/v1.10-env-i8-tools.md) · [汇总](../data/v1.10/i8.json)

Linux、Node 26.15.1、Pi 1.10.0、基线 Git 对象、/usr/bin/python3、干净 TMPDIR。在仓库根目录执行：

```bash
set -euo pipefail
node experiments/v1.10/audit_i8.mjs | cmp - experiments/data/v1.10/i8.json
python3 -B experiments/v1.10/i8_verify.py
node --test experiments/v1.10/i8.test.mjs
```

- `audit_i8.mjs` 在临时 HOME 运行隔离的 `i8-host.mjs`。禁用模型网络，仅允许固定脚本与 Git 子进程；不是通用安全沙箱。`i8-tools.mjs` 只在试验子进程中注册入口、提供合成源和撤权后的投影守卫。行为脚本 `i8-program.mjs` 只看当前声明、输入和可见结果，不接收宿主条件或答案。
- 审计内的 `i8_verify.py` 在清理前直接核对原始 Pi 文件、工具增量、位置及消息字节；独立执行只验证归档及摘要。零真实模型请求。原生目录的说明与成本单列，未更改生产配置。

# ENV-I7 · 不建常驻事件表的按需查找

[协议](../../docs/v1.10-env-i7-plan.md) · [报告](../reports/v1.10-env-i7-on-demand.md) · [汇总](../data/v1.10/i7.json)

Linux、Node 26.15.1、Pi 1.10.0、基线 Git 对象、/usr/bin/python3。仓库根目录执行：

```bash
set -euo pipefail
node experiments/v1.10/audit_i7.mjs | cmp - experiments/data/v1.10/i7.json
python3 -B experiments/v1.10/i7_verify.py
node --test experiments/v1.10/i7.test.mjs
```

- `i7-samples.mjs` 仅构造临时会话，`i7-lookup.mjs` 比较完整投影和四种预筛，`i7-measure.mjs` 独立核对脚本真值、权限与逻辑扫描量。SDK 子进程禁网且不能派生子进程；不打开个人历史或模型，不给模型新增工具。
- `audit_i7.mjs` 在清理前通过本地管道把瞬时核对材料交给 `i7_verify.py`，用 Python 直接重算 26 个文件。独立运行 Python 只核对公开数字和绑定。两种历史长度使用相同查询和位置，不是两组独立任务。

# ENV-I6 · 首次登记与每次出现

[协议](../../docs/v1.10-env-i6-plan.md) · [报告](../reports/v1.10-env-i6-binding.md) · [汇总](../data/v1.10/i6.json)

Linux、Node 26.15.1、Pi 1.10.0、基线 Git 对象、带 SQLite 的 /usr/bin/python3 和干净 TMPDIR。在仓库根目录执行：

```bash
set -euo pipefail
node experiments/v1.10/audit_i6.mjs | cmp - experiments/data/v1.10/i6.json
python3 -B experiments/v1.10/i6_verify.py
node --test experiments/v1.10/i6.test.mjs
```

- `audit_i6.mjs` 校验绑定，在临时项目中启动 48 个成对对照的写入进程和 14 个停止点进程，复核文件后才另开 14 个重试进程。禁用 Node 网络和真实模型，保留固定 Git 子进程能力，并非通用安全沙箱。只允许由该入口运行 `i6-host.mjs`，主动退出仅作用于夹具自身。目录随本批清理。
- `i6-link.mjs` 只在实验中验证对象身份和分支，`i6-check.mjs` 在新进程按原权限核对落盘结果，`i6-controls.mjs` 核对边界和存储量。`i6_verify.py` 在审计中直接读取临时 JSONL 与只读 SQLite；独立执行时只复算公开汇总。重试行是累计截面，不能和首次停止行相加。

# ENV-I5 · 分支截面、中断与重试

[协议](../../docs/v1.10-env-i5-plan.md) · [重发对照协议](../../docs/v1.10-env-i5-controls.md) · [报告](../reports/v1.10-env-i5-branches.md) · [汇总](../data/v1.10/i5.json) · [重发数据](../data/v1.10/i5-controls.json)

Linux、Node 26.15.1、Pi 1.10.0、基线 Git 对象、带 SQLite 的 /usr/bin/python3 和干净 TMPDIR。仓库根目录执行：

```bash
set -euo pipefail
node experiments/v1.10/audit_i5.mjs | cmp - experiments/data/v1.10/i5.json
node experiments/v1.10/audit_i5_controls.mjs | cmp - experiments/data/v1.10/i5-controls.json
python3 -B experiments/v1.10/i5_verify.py
node --test experiments/v1.10/i5.test.mjs
```

- `i5-tree.mjs` 只核对合成会话的原始父链、有效投影及边界。`i5-stop.mjs` 仅由两个审计入口启动：每个用例在自己的限权临时目录运行，指定回调只退出该测试子进程，不向其他进程发信号。父进程验证停止点并清理本次目录。两批分别新建 20 和 15 个世界，使用原生扩展和固定进程内脚本，不访问真实模型或个人历史。保留固定 Git 命令的子进程权限，不是通用安全沙箱。
- 首批审计先用 `i5_verify.py` 直接解析仍在临时目录的 JSONL 和 SQLite，再用新 SDK 进程核对。独立执行 Python 时只复算公开归档中的符号树、停止点与摘要；不会收集本机会话。子进程入口与参数仅供审计脚本使用。

# ENV-I4 · 内容、修订与发言身份

[首批协议](../../docs/v1.10-env-i4-plan.md) · [时序对照协议](../../docs/v1.10-env-i4-controls.md) · [报告](../reports/v1.10-env-i4-occurrences.md) · [汇总](../data/v1.10/i4.json) · [对照](../data/v1.10/i4-controls.json)

与 I3 的 Linux、Node、Pi、Git 和干净 TMPDIR 条件相同。输入全部合成，使用 Python 3 标准库。仓库根目录执行：

```bash
set -euo pipefail
node experiments/v1.10/audit_i4.mjs | cmp - experiments/data/v1.10/i4.json
node experiments/v1.10/audit_i4_controls.mjs | cmp - experiments/data/v1.10/i4-controls.json
python3 -B experiments/v1.10/i4_verify.py
node --test experiments/v1.10/i4.test.mjs
```

- `audit_i4.mjs` 在独立临时目录运行 `i4-sources.mjs` 的端点对照和 `i4-session.mjs` 的真实宿主重开。前者的强制 ID 重用不是正常修订；后者的 Journal ID 全由原生存储生成。原始会话只在授权夹具内核对，不送到续作会话。`i4-samples.mjs` 提供同一组等长输入。
- `audit_i4_controls.mjs` 观察公开扩展事件，显式条目 ID 仅在事后回放传入。`i4_verify.py` 另算截断、行位置、重复次数与分组，并核对两批摘要。仅从两个审计入口启动；保留实验使用固定 Git 命令的本地子进程权限，非通用安全沙箱。

# ENV-I3 · 下一步读取、版本和现有 ID

[首批协议](../../docs/v1.10-env-i3-plan.md) · [无内部观察器复核协议](../../docs/v1.10-env-i3-controls.md) · [报告](../reports/v1.10-env-i3-reference.md) · [汇总](../data/v1.10/i3.json) · [复核](../data/v1.10/i3-controls.json)

在仓库根目录，Linux、Node 26.15.1、锁定依赖、Git 基线对象和带 FTS5 的 Python 3。与 ENV-0 相同，需干净 TMPDIR。只用临时项目和公开 Git 文档，无模型或私有归档。

```bash
set -euo pipefail
node experiments/v1.10/audit_i3.mjs | cmp - experiments/data/v1.10/i3.json
node experiments/v1.10/audit_i3_controls.mjs | cmp - experiments/data/v1.10/i3-controls.json
python3 -B experiments/v1.10/i3_verify.py
node --test experiments/v1.10/i3.test.mjs
```

- 两个审计入口先检查基线，再在单独临时 HOME 和限权进程中加载 Pi。不可直接运行子进程文件。宿主子进程仅使用固定本地脚本，留有建 Git 项目的子进程能力，不是通用安全沙箱。
- `i3-host.mjs` 在实际检索和读取边界透传观测，不替换原生结果；`audit_i3_controls.mjs` 则完全不安装观测器，只读工具可见回执及关闭后的合成 SQLite 计数。后者不执行候选。
- `i3-view.mjs` 的同页解析和纯追加核对只适用于独占、正常 API 写入的实验连接，拒绝未知推进和外连接提交。不是跨进程版本协议，也没有注册生产工具。`i3-controls.mjs` 检查失效、同名文件、重开和补丁路径；`i3-measure.mjs` 对齐 I2 的原生、临时路径和两种消息编码。Python 独立重算文档字节和计数，不是另一轮宿主试验。

# ENV-I2 · 多位置寻址和展开开销

[协议](../../docs/v1.10-env-i2-plan.md) · [消息复核协议](../../docs/v1.10-env-i2-controls.md) · [报告](../reports/v1.10-env-i2-locations.md) · [汇总](../data/v1.10/i2.json) · [编码对照](../data/v1.10/i2-controls.json)

与 I1 使用相同环境和已提交的文档，但 39 段同时入库。无额外工具、模型或网络。需 Node 26.15.1、锁定依赖、带 FTS5 的 Python 3。仓库根目录执行：

```bash
set -euo pipefail
scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT
run_i2() {
  env -i HOME="$scratch" TMPDIR="$scratch" LANG=C.UTF-8 TZ=UTC PATH=/usr/bin:/bin \
    node --no-warnings --permission --allow-child-process --allow-fs-read="$(pwd -P)" \
    --allow-fs-read="$scratch" --allow-fs-write="$scratch" "experiments/v1.10/$1.mjs"
}
run_i2 audit_i2 | cmp - experiments/data/v1.10/i2.json
run_i2 audit_i2_controls | cmp - experiments/data/v1.10/i2-controls.json
python3 -B experiments/v1.10/i2_verify.py
node --test experiments/v1.10/i2.test.mjs
```

`i2-access.mjs` 只在内存中生成并复核位置。使用 I1 的真实工具声明和地址作用域，保留 P 响应；`i2-measure.mjs` 核对所有可见行号，但只把固定分支需要的读取列入成本。消息对照仅用 `i2-messages.mjs` 本地渲染和反解析工具交换，不经任何模型或传输服务。`i2_verify.py` 独立重建语料、FTS 和三种字节口径。不要将实验地址当成默认宿主已经提供的路径。

# ENV-I1 · 命中后的局部阅读

[事前方案](../../docs/v1.10-env-i1-plan.md) · [补充对照](../../docs/v1.10-env-i1-controls.md) · [结果](../reports/v1.10-env-i1-locality.md) · [首批数据](../data/v1.10/i1.json) · [复核数据](../data/v1.10/i1-controls.json)

只用基线 Git 的三个文档和独立合成记录，不是原 132 格宿主实验。Linux、Node 26.15.1、锁定依赖，仓库根目录执行。首批用内存 SQLite 和实际工具定义，补充批对照同入口全文，Python 另行复算字节差。临时地址随机等长，不保存地址。无需模型、个人配置或实验归档。

```bash
set -euo pipefail
scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT
run_i1() {
  env -i HOME="$scratch" TMPDIR="$scratch" LANG=C.UTF-8 TZ=UTC PATH=/usr/bin:/bin \
    node --no-warnings --permission --allow-child-process --allow-fs-read="$(pwd -P)" \
    --allow-fs-read="$scratch" --allow-fs-write="$scratch" "experiments/v1.10/$1.mjs"
}
run_i1 audit_i1 | cmp - experiments/data/v1.10/i1.json
run_i1 audit_i1_controls | cmp - experiments/data/v1.10/i1-controls.json
python3 -B experiments/v1.10/i1_verify.py
node --test experiments/v1.10/i1.test.mjs
```

`i1-display.mjs` 只处理展示和临时授权引用，`i1-samples.mjs` 保存抽样与核对位置，`i1-replay.mjs` 记录每次实际工具文本，`i1-score.mjs` 汇总可见性、配对字节与停止条件。数据中 `complete/old_only` 只对合成布局有定义，仓库文档下的零为不适用；`gain/loss` 相对 P。候选使用相同工具声明，临时路径只在这个内存实验中可用。

# ENV-0 · 默认宿主访问审计

[设计](../../docs/v1.10-plan.md) · [首批协议](../../docs/v1.10-env0-plan.md) · [原生捷径](../../docs/v1.10-env0-controls.md) · [上下文来源](../../docs/v1.10-env0-context.md) · [报告](../reports/v1.10-env0-access.md) · [数据](../data/v1.10/env0.json)

从仓库根目录运行，需 Linux、已安装锁定的依赖、可用的基线 Git 对象及干净的临时目录。实测 Node 26.15.1、Git 2.98.0、ripgrep 16.0.0；精确字节比较使用相同版本。脚本只接受与基线 `17e0948` 一致的 `src/`、`package.json` 和锁文件。

```bash
node --test experiments/v1.10/env0.test.mjs
node experiments/v1.10/audit_env0.mjs | cmp - experiments/data/v1.10/env0.json
(cd experiments && sha256sum -c --quiet SHA256SUMS)
```

- `audit_env0.mjs` 是唯一入口。验证计划和基线，重建空环境与临时 HOME，限制 Node 网络和文件权限。若临时目录的上级已有 Pi 上下文文件，直接拒绝；不要删除个人文件来运行实验。清理仅限本次创建的临时目录。保留本地子进程能力供固定 Git、shell 和文本搜索使用，**不是运行任意输入的安全沙箱**。
- `env0-host.mjs` 用进程内脚本适配器提供固定动作，根、子均无远程模型、真实认证或 HTTP 端点。首帧只记录声明、字节和标记出现情况，后继动作只消费可见工具结果。`root_sessions` 计打开次数，含重开；`script_frames` 是脚本应答次数，不是模型请求。组间不共享任务成绩。
- `env0-probes.mjs` 与 `env0-controls.mjs` 只用合成材料。`idle.bytes.first` 按 `JSON.stringify({system,tools,user})` 的 UTF-8 字节，工具只取名称、说明、参数；临时根目录及日期规范化，SDK 文档中的安装路径规范到与首轮等长的 38 字节仓库前缀。`system` 计未转义正文，不能直接用分项长度之和还原整包。字符串 `units` 计 UTF-16 单元。
- `env0.test.mjs` 重建真实宿主、核对输出及中止清理，并检查对照关系。第一批与原生反例的独立摘要见两个补充协议，脚本复核摘要时固定首批环境标签，输出仍报告实际 Node 版本。未执行 ENV-I、ENV-K、ENV-T；草案清单不是执行配置。
