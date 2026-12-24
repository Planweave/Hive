# 桌面中断与材料计划回归（10 条）

```text
【模拟】桌面回归
├─ 旧轮核对
│  ├─ R01 缺失或不完整清单
│  │  → 显示核对原因，不能批准。
│  ├─ R02 暂不重试、只读刷新
│  │  → 零写入，回到待核对。
│  ├─ R03 卡版本冲突
│  │  → 拒绝旧批准，刷新后勾选清空。
│  ├─ R04 请求超时和双击
│  │  → 原样重试复用请求标识，同时仅一笔提交。
│  ├─ R05 连续两次中断
│  │  → 第二次按完整轮次清单重新勾选，逆序点击仍按服务顺序提交。
│  ├─ R06 旧回读与断线
│  │  → 不报成功，重试读取且不追加写入。
│  └─ R07 取消整个计划
│     → 二次明确确认后提交拒绝，不带停止核实字段，回读 cancelled。
└─ 仅补材料
   ├─ E01 旧 active 空清单
   │  → 提供重新核对，不出现空签收或完成结论。
   ├─ E02 completed
   │  → 显示已完成，无需签收。
   └─ E03 redraft
      → 原目标、材料和反馈预填可编辑，点击生成后另建草稿，明确确认后才执行，旧计划仍可查看。
```

## 证据与复测

按 [README](README.md) 启动独立静态服务并运行四个脚本。本轮 10 条及首轮关键场景通过，见 [日志](evidence/regression.log)。P04 使用原始样本和正式 v2 重放适配，原始三种，投影四种五目标。双宽度九条时间条、策略、预览与签收回归通过。

所有页面截图来自本机 Chrome，使用 hive-connect/dist/connect/evidence/observations.json 的模拟计划和浏览器内协议桩。两次中断前后的执行来自观察样本，逐轮清单、无快照的第二轮、断线、取消与终态响应由脚本模拟。未启动宿主或真实模型。

| 页面 | 数据来源和截图 |
|---|---|
| 核对中断 | 模拟旧响应及 v2 清单，[缺清单](evidence/mock-no-chain.png)、[部分核实](evidence/mock-recovery-partial.png)、[逐轮核实](evidence/mock-recovery-all.png)、[结果回读](evidence/mock-recovery-result.png) |
| 空清单 | 旧模拟响应，[保护状态](evidence/mock-empty-protected.png) |
| 无需交付 | 模拟 completed，[已完成](evidence/mock-completed.png) |
| 缺少成品 | 模拟 redraft，[反馈](evidence/mock-redraft.png)、[预填草稿](evidence/mock-redraft-input.png) |

## 服务接口及限制

恢复入口优先调用 list 只读刷新。仅在 card.recovery 为 manual、stopSource 为 user、oldRunId 至 card.runId 顺序和节点历史一致时，允许本人逐项核实后单独批准。没有外部停止检测接口。页面不会把中断记录、无快照、关闭抽屉或取消计划当作旧调用已停止的证据。service.decide 使用当前卡 id、version 和原 revision，批准时额外传 confirmedStopped、oldRunId 和原顺序 stoppedRunIds。旧卡消失且 approvalCardId 和轮次匹配后才展示回读状态。ready 只报告已批准尚未启动。暂不重试不产生写入。

重新规划调用 service.plan(text,{planId,revision,requestId})，必须返回不同计划 id，后续沿用 revise、confirm。旧计划材料仍可在阶段抽屉查看。终态依据服务 stage。旧版宿主缺清单只能等待核对，需宿主同步 v2 并刷新桌面快照。未验证实际外部停机、宿主重启、模型执行、真实网络和持久化。

本轮涉及 desktop.js、projection.js、timeline/timeline.js、recovery-check.cjs、policy-check.cjs、README.md、REVIEW.md、RECOVERY.md 与 evidence。五文件快照见 [清单](evidence/desktop.sha256)。
