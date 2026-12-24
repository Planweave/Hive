# Hive v1 本地运行、回归重放与隔离合包说明

> 仅用于本机隔离联调与开发复测。严禁连接用户生产库、严禁擅自发布上线、严禁覆盖历史封存目录 `dist/connect-r4-5ab1ca06bc23`、严禁修改其他工作区或历史样本原件。

## 本机试用与独立检查

从 `hive-connect/dist/hive-trial` 双击 `启动 Hive.command`，再次启动复用现有实例。停止用同目录 `停止 Hive.command`。此入口对应 42559eb67667，保留本机 Hermes，个人目标在本人要求规划和确认执行后可能产生模型费用。选【模拟】门缝里的信或【模拟】屋顶读书会无需真实模型。禁止将试用版的用户数据目录用于开发测试。

另有独立的 `dist/hive-trial/isolated/review2a/启动 Hive.command` 和同目录停止入口，使用 `Review-review2a` 数据目录与独立随机端口，此候选禁用真实模型。两套入口不能互相停止。个人试用版升级前先核实当前工作和存储，不在使用中切换。新版本各用独立目录，具体版本和脚本见 `dist/hive-trial/REPORT.md`。

运行文件按清单验证后加载。服务仅在回环地址监听，连接信息仅存于专用目录的 daemon.json。刷新使用本机浏览器会话。停止不会删除计划记录。后续章节记录试用版之前的隔离流程。

## 1. 环境要求

- Node `24.17.0`（本机可通过 `fnm exec --using=24.17.0 ...` 调用，亦兼容 Node `>=22.13`）
- `pnpm`（仓库已有 `node_modules`）
- 浏览器联调依赖本机 Chrome 及已有 `dist/connect/browser/node_modules/playwright`
- 真实 Hermes 小目标抽检依赖本机已有 `.hive-python/bin/python` 与已登录 Codex（不复制依赖缓存或用户配置）

## 2. 保护性核对（R4 封存副本与冻结快照）

```sh
# 确认 R4 封存副本完全未改动
(cd dist/connect-r4-5ab1ca06bc23 && shasum -a 256 -c runtime.sha256 && shasum -a 256 -c host.sha256)

# 校验当前 29 份真实源文件快照与 packages/daemon/sources.json 一致
fnm exec --using=24.17.0 node packages/daemon/snapshot.mjs
```

## 3. 第 2 轮返工的固定副本复跑

在 hive-connect 根目录运行。每次创建新的隔离目录，不写已封存候选。输入为【模拟】计划、事件和停机故障，模型使用桩或已有真实 Hermes 虚构报价响应的离线副本。脚本不启动新付费调用。Chrome 使用临时数据目录。

```sh
bash dist/v1-host-rework-2-3Zwbtk/REPLAY.sh build
bash dist/v1-host-rework-2-3Zwbtk/REPLAY.sh
```

首行给出结果目录。候选 `acbd06788baa` 的两次严格编译须与封存的运行清单及宿主清单匹配。完整命令会保留旧断言失败并返回非零。查看 `check/first.tsv`、`targeted/first.tsv`、`recovery/14/index.json` 及 `review/` 的业务观察。三组旧断言包括内置 review 的 409、缺原题事实时强行撤回和旧矛盾正文期待签收。负例独立核对，详见同目录上级的 `REPORT.md`。复审复现脚本成功完成采集不代表业务满足预期。

### 第 1 轮返工的隔离复跑

使用 Node 24.17.0，从 hive-connect 根目录运行。脚本读取归档输入，每次新建目录编译，首行打印实际目录。测试使用【模拟】模型、真实 Hermes 响应的离线副本、隔离临时库和 Chrome 临时用户目录。不会调用付费模型或访问用户库。

```sh
node packages/daemon/test/rerun-host.mjs before
bash dist/v1-host-rework-1/resumed/replay.sh
bash dist/v1-host-rework-1/resumed/replay-desktop3.sh
bash dist/v1-host-rework-1/resumed/replay-question.sh
```

- `before` 使用原宿主和 023ea078，复现 11 项审查发现和 7B 事件。旧 `repro-review-defects.mjs` 中的 7B 结果是硬编码，不能用于判断。原脚本、原报告只作留档。
- `replay.sh` 使用 c891b31415ee。规划器为 5f0c4e1ea9f9，核心第 3 轮，桌面第 2 轮。检查 29 个输入与两份构建清单，实跑 HTTP、重启、浏览器、预算及历史样本。U04 并行例复现 409 单独记录。
- `replay-desktop3.sh` 使用 9de09e4a3d0c，桌面第 3 轮，其他运行源码同上。首次编译后按清单核对新版测试脚本，在单独目录执行。复合硬约束 4 组业务失败使进程退出码为 1，查看输出目录的 `check/multi.log`。三份 replay 脚本均可加参数 `build`，仅做隔离构建复核。
- `replay-question.sh` 使用 71863049eb9e，包含新增的原题事实及原视角重启核对，也保留独立双稿和复合条件失败。
- `rerun-host.mjs host` 和 `contract` 仅供回溯核心第 2 轮和规划器旧对照。旧版实测材料见 `dist/v1-host-rework-1/resumed/integration/docs-pre-integration/`。
- 原 `.connect-src` 仍为旧开发快照。直接在根目录运行 connect:build 会覆盖历史编译目录，不能用于复现返工后结果。

## 4. 旧快照的隔离样本入口

每次启动均绑定 `127.0.0.1` 随机端口并使用全新 `0700` 临时目录，严格校验 `Host`、`Origin`、`Authorization: Bearer`、`Content-Type: application/json`、`Sec-Fetch-Site` 与严格 CSP（`script-src 'self'`）。请使用终端打印的完整本机链接访问，切勿分享口令，Ctrl-C 停止并清理 `daemon.json`。

```sh
# 按需切换隔离模型桩/样本入口（每次新临时目录和随机端口）
fnm exec --using=24.17.0 node packages/daemon/test/isolated.mjs p04
fnm exec --using=24.17.0 node packages/daemon/test/isolated.mjs outcome
fnm exec --using=24.17.0 node packages/daemon/test/isolated.mjs human-last
fnm exec --using=24.17.0 node packages/daemon/test/isolated.mjs gap
fnm exec --using=24.17.0 node packages/daemon/test/isolated.mjs model
fnm exec --using=24.17.0 node packages/daemon/test/isolated.mjs retired
fnm exec --using=24.17.0 node packages/daemon/test/isolated.mjs missing

# 内置 review 样本（单独跟踪 409 存在未汇总分支，未修改原样本）
fnm exec --using=24.17.0 node packages/daemon/test/isolated.mjs review
```

## 5. 同版联调安排

本轮使用已核对的固定清单生成独立候选。原目录快照仍为 023ea078。最新的两次真实 Hermes 虚构报价响应只供离线回放。U04 独立双稿 409 与内置 `review` 409 分列。复合条件、取消图表误撤上限和指标不一致均保留原始记录，不用新模型结果替换。

## 6. 交接文件

- `packages/daemon/TEST_PLAN_V1.md` 列出 29 条用例与证据范围。
- `packages/daemon/PROTOCOL.md` 说明 HTTP、草稿、恢复、决策和来源校验协议。
- `dist/v1-host-rework-1/resumed/REPORT.md` 列出 11 项审查发现、证据更正、源码清单与限制。
