# Hive 宿主第 2 轮联调与开发自测

本机试用入口在 `dist/hive-trial/启动 Hive.command`。两款【模拟】体验任务使用本地响应。真实目标可能使用付费模型。独立检查入口、数据目录和结论边界见 [LOCAL_RUN.md](LOCAL_RUN.md)、[TRIAL_TEST_PLAN.md](TRIAL_TEST_PLAN.md) 及 `dist/hive-trial/REPORT.md`。下文保留旧版说明。

工作区 `hive-connect`，基线 `7f1fd4999bab17259de45c5b60c475d13bf67a8e`。本轮只改 packages/daemon。以下是开发自测，独立验收另行安排。

## 固定副本与独立启动

当前源码用 `pnpm connect:build` 直接从 `packages/` 编译。本节及下文的 snapshot.mjs、sources.json 和 .connect-src 仅存在于已封存的历史副本。

在 hive-connect 根目录进入第 2 轮固定副本。使用 Node 24.17。副本含已编译的宿主、规划器与核心、正式桌面、原始白名单源码、测试脚本和开发证据。无需构建、切换分支或访问并行工作区。副本下 dist/connect/app 是指向副本内 app 的相对链接，供测试脚本使用。

```sh
cd dist/connect-r2-c92759c0c826
shasum -a 256 runtime.sha256 host.sha256 packages/daemon/sources.json
shasum -a 256 -c runtime.sha256
shasum -a 256 -c host.sha256
node packages/daemon/snapshot.mjs
node app/daemon/main.js --isolated
```

最后一条启动真实 Hermes / Codex 入口，每次新建空白模拟目录。只输入无敏感信息的【模拟】目标。实际模型调用需要已有的本机 .hive-python 环境、已登录的 Codex 和网络，可能消耗额度。页面来源显示所配置的环境，具体调用以 planningCall 和 executions[].call 为准。缺环境或调用失败时没有模拟成功结果。本轮验证了真实配置入口的启动和隔离，未调用真实模型。第一轮真实调用证据单列。

另开终端进入同一固定副本，按需选一条命令。每次启动只使用自己的全新临时目录和系统分配的 127.0.0.1 端口。模型桩和 P04 均复用真实 Service、HTTP、SQLite、mountDesktop，页面显示来源，未新增生产测试接口。

```sh
node packages/daemon/test/isolated.mjs p04
node packages/daemon/test/isolated.mjs review
node packages/daemon/test/isolated.mjs gap
node packages/daemon/test/isolated.mjs model
node packages/daemon/test/isolated.mjs retired
node packages/daemon/test/isolated.mjs missing
node packages/daemon/test/isolated.mjs delivery
node packages/daemon/test/isolated.mjs outcome
node packages/daemon/test/isolated.mjs human-last
```

- p04 自动运行冻结的正式 v2 重放脚本，把原样本的合法事件写入隔离进度库，以实际事件 ID 替换轮次引用。没有规划器绑定，计划只读。进入总览悬浮双图标查看清单。
- review 进入空白模型桩空间，新建【模拟】目标后可补材料、选活动、预览和签收。其他模型桩入口已预置指定状态，见下表。模型桩按场景固定返回内容，不能检验模型是否理解改写要求。
- 用该进程终端输出的完整本机链接访问，勿分享口令。Ctrl-C 停止。模拟目录权限 0700，正式入口 daemon.json 权限 0600，退出清理端点文件，保留临时数据。HTTP 校验 Host、Origin、Bearer、请求格式和允许的操作。不要去掉 --isolated，否则默认使用工作区持久化 .hive-simulation 目录。
- 本轮没有生产空间入口、外部工具写入、联网检索、发布、导出、真实暂停、定时唤醒或外部进程停止检测。页面中的本人核实由使用者负责，模型桩断点用已退出的子进程验证。

## 版本和构建核对

| 清单 | SHA256 |
|---|---|
| 副本内 sources.json，23 份依赖源码及样本 | c92759c0c8262694830ab4799abd1a99cc41376dd44ee48837621526aaff51a9 |
| 核心，定版清单中的 7 份运行源码 | 89fd91ec4e274fb253d8fa5a36289d635c0b55071ffd1d177237d76861fab8c9 |
| 规划，6 份运行源码 | 9d4d5ce77e464e46feeaa294d97774971aeb3bf4829d180c20ed52b19be908bc |
| 桌面，5 份源码 | b6f63f21524d782a79c4b2b5a66c2566ff5a3021b592d1b7d82eb9b71d6cee5a |
| host.sha256，宿主源码、装配和复验脚本 | 6e802ad6232eacaf4338b39206446cd06602fb837730bffb8b21205898604d97 |
| runtime.sha256，实际运行的 28 个文件 | 52ed7bac80dc9d6a1dbd478f5b4d3e01c3f2c5d94a5987e4f345caf7f3d1ce5d |

另 5 项为 P04 正式 v2 原始输入、预期、适配说明和脚本。snapshot.mjs 仅按白名单复制，前后核对基线与摘要。已有 .connect-src 时只校验本地内容。本次保留第 2 轮本地快照，未再读取第 3 轮源码。

移开旧 dist/connect/src 和 app 后，通过 pnpm connect:build 从固定 TS 编译。未引用 planner/dist/latest。核心 engine.ts 与构建输入同为 2c4cbd34e7dfcc3167d20eefda014fe038c56908431c616b05a05dff3ccd8d96，app/core/src/progress/engine.js 为 1540f50f47619109a07606ca314f8ef92e25ef78edbcd1bfb41dd061bde80ed7。另执行 pnpm exec tsc -p packages/daemon/tsconfig.json --outDir dist/connect/r2-recompile，19 个 JS 和运行目录、固定副本逐个一致。详见 sources.txt、rebuild.txt。

## 回读与证据

证据在工作区 dist/connect/r2-evidence/，固定副本另存 evidence/。所有业务数据均为【模拟】，浏览器为 Playwright 驱动的本机 Chrome。除明确说明的核心内存对照外，页面与请求均通过真实本机 HTTP 和持久化服务。脚本只在隔离空间代点人工操作。协议见 [PROTOCOL.md](PROTOCOL.md)。

| 页面或接口 | 数据来源和观察结果 | 证据文件 |
|---|---|---|
| 中断卡 gap | 真实子进程在模型桩 A 内退出 42。本人核实 A 后，B 已派发、A 尚未退役时退出 43。B 无快照，仍占用的是 A。回读 [A,B]，只勾一项按钮禁用。完整核实后执行 C 一次，总模型桩调用 A、C | retry-gap.json、chrome-gap.json、gap-partial.png、gap-result.png |
| 中断卡 model | A、B 都在模型桩内退出 42，A 已有退役凭据。第二次只需核对 [B]。批准后执行 C 一次，总调用 A、B、C | retry-model.json、chrome-model.json、model-pending.png |
| 中断卡 retired 和 missing | A 已退役，B 登记前退出 44，或首轮在登记前退出 43。无占用记录可供核对。批准禁用，未自动重试，猜测清单被拒，新增调用零。当前只能保留待核对或取消计划 | retry-retired.json、retry-missing.json、chrome-retired.json、retired-pending.png、missing-pending.png |
| 重启和防重 | 上述 gap、model 从旧卡、旧 revision、错版、遗漏、重复、错序、未知轮次等请求中拒绝不符项。已落盘请求重发只回原收据，提交途中退出的旧请求提示未决。旧批准事件没有核实凭据时冻结 | retry-gap.json、retry-model.json、legacy-recovery.json |
| delivery 末端仅本人步骤 | 真实规划器，模型桩原样本指定 delivery。提交材料后 redraft，含缺少交付物的 feedback，无空签收。Chrome 预填原目标、成功标准、本人回答和反馈。生成独立新 ID 草稿，原计划保留，二次确认后才进入新计划。本人仍须重新提交，没有复用旧回执 | mode-delivery.json、chrome-redraft-confirmed.json、delivery.png、new-draft.png、new-confirmed.png |
| outcome 本人任务 | 模型桩指定 outcome。本人完成后 completed，页面已完成、无需签收，零文本执行 | mode-outcome.json、chrome-outcome.json、outcome.png |
| human-last | delivery 文本成品后还有本人核对。本人完成后签收清单只含 n1 成品，HTTP 逐件预览回执后 signed | mode-human-last.json |
| 同 ID 重拟对照 | 同一编译核心的独立内存库，使用模拟材料事件。原生 chief/redraft 保留用量和省略的 mode，已完成同名节点升至 v2，要求重新批准，原 v1 回执报 NOT_TODO。宿主桌面走独立新 ID，无同 ID 用量迁移或节点版本继承 | core-redraft.json |
| 总览和策略 | 正式 P04 v2 合成事件。裸快照只有三种有效策略。三席满时第四路 NOT_READY，index 进入等待后 format 才启动。正式 HTTP 与 Chrome 双图标 +2，交付关联 restore、index，指标 sample，探索 format，反馈 review，无新增目标 | adapter.json、p04-http.json、p04.png |
| 草案、本人输入、拍板和签收 | 模型桩与 Chrome。改稿 v2，补材料后本人选择。部分预览、错摘要、混入素材和旧卡均不能签收，重看两件后签收，刷新仍绑定 [2,1] | review-http.json、material.png、decision.png、partial-13.png、conflict.png、signed.png |
| 隔离与回归 | 两个正式空白入口、模型桩和 P04 四个进程，临时目录和端口各异，跨进程口令被拒。宿主 24 项、原仓 27 项、两组类型检查及 Chrome 自测通过 | test.log、isolated-copy.log、baseline.log、browser.log、observe.log |

服务从规划库按节点查仍为 running 的占用，再对照核心同版本中断历史，不把最近一轮缺快照解释为停止。本人按顺序核实后，宿主把清单与计划、节点、卡版本和请求写入 SQLite。派发前复查核心本人批准事件、轮次与规划库。派发后按新任务单和原清单退役旧轮，再登记新调用。宿主独占写锁仅隔离回执，无法证明实际外部进程已停。真实模型强杀、未决外部导出未测。

## 开发复测

在 hive-connect 根目录运行，使用本机既有依赖。独立验收请使用上方已冻结副本，避免重建。

```sh
pnpm connect:test
pnpm test && pnpm typecheck
pnpm connect:browser
node packages/daemon/test/observe.mjs
```

开发环境首次准备需要 pnpm install --frozen-lockfile --ignore-scripts，Chrome 驱动安装命令为 npm install --prefix dist/connect/browser playwright@1.66.1 --no-audit --no-fund --ignore-scripts。真实模型依赖已有 .hive-python/bin/python 和 hermes-agent 0.19.0，未复制依赖缓存或用户配置。

## 历史版本

第一轮 3ad100943edf 的宿主、协议、源码、开发记录和截图保留于 dist/connect/r1-3ad100943edf/{daemon,source,evidence}。真实 Hermes 首轮证据在 dist/connect/smoke-gKLNZW/http.jsonl 与 dist/connect/rework-7lS8oI/http.jsonl。更早的 caf08a9804b2 记录保留于 dist/connect/before-caf08a9804b2/。以上均为历史证据，未计入本轮结果。

## 第 3 轮桌面字段兼容性补记

仅对照桌面 ROUND3.md 与本轮 retry-*.json，未替换固定副本或接入 d1ca22d55886。服务提供完整 node.runs、逐轮 executions 的 id、version、snapshotAvailable。规划器已登记的轮次有 state、call.id，退役的 failed 快照有 retirement.stoppedRunIds、nextRunId、approvalCardId。后继轮已有宿主调用记录时可核对其 approvalCardId，model 样本 A→B 和 gap 恢复后的 A→C 均匹配。

无快照的轮次显式为 snapshotAvailable=false，缺 state、call.id。后继尚未写宿主调用记录时也无 executions[].approvalCardId，包括 retired 样本的 B，不能据此证明停止或补出批准。若只写了规划器快照、未写宿主调用记录，批准卡绑定也可能缺失。缺证据须禁用批准。当前宿主仅支持末端显式签收，签收之后再补材料的 G01 结构会被 graph 拒绝，需后续单独接入。
