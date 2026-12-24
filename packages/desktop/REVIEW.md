# 决策、签收与 P04 浏览器回归（22 条）

```text
【模拟】桌面回归
├─ 决策
│  ├─ D01 选择活动形式
│  │  → 展示指令、候选和下游邀请函，空答案禁用，无上游隐藏打回。
│  ├─ D02 连接中断后重试
│  │  → 不报成功，保留答案并复用同一请求标识和版本。
│  ├─ D03 未决执行
│  │  → needsReview 时不能提交。
│  └─ D04 指定返工
│     → 只传所选上游和非空意见，回读核对反馈。
├─ 本人输入
│  ├─ H01 原文选项
│  │  → 选择含连续空格的选项，原样提交，不能自由改写。
│  ├─ H02 异常选项
│  │  → 重复选项禁用提交，不代为执行。
│  ├─ H03 无选项待办
│  │  → 缺 done 禁用，接入后按节点版本提交本人材料。
│  └─ H04 材料失败、双击与旧回读
│     → 保留输入并复用请求标识，旧回读不报成功。
├─ 逐件凭据
│  ├─ M01 缺清单或旧回执缺凭据
│  │  → 禁止签收或保持回读待核对。
│  ├─ M02 清单重复、漏项、多出素材或旧版
│  │  → 全部阻止签收并提示核对。
│  ├─ M03 同路径不同内容
│  │  → 路径冲突禁止签收。
│  ├─ M04 正文替换但未变更摘要
│  │  → 正文 SHA256 不符，不计入预览。
│  ├─ M05 部分预览和跨卡
│  │  → 只看一件不能签收，换卡后重新逐件查看。
│  └─ M06 逐件查看完成
│     → 按清单顺序传 previewed，打回不附带预览凭据。
├─ 签收
│  ├─ S01 查看当前版
│  │  → 历史 v1 不参与，打开 v2 全文后才启用签收。
│  ├─ S02 分层 Esc
│  │  → 先回预览触发器再回卡片，时间范围、滚动及条位置不变。
│  ├─ S03 预览后替换
│  │  → 保留旧流和卡版本，冲突提示刷新，v3 需重新查看。
│  ├─ S04 旧回读和断线
│  │  → 锁定提交，仅重试读取。
│  ├─ S05 签收记录摘要被替换
│  │  → 版本及卡片匹配仍不得报成功。
│  └─ S06 恢复一致
│     → 回读签收记录和当前产物一致才显示已签收，不追加写入。
└─ 多策略
   ├─ P04-A 原始快照
   │  → 桌面三种策略，通用 waiting 未列为活跃目标。
   └─ P04-B 完整投影
      → 正式入口显示双图标 +2，悬浮四种策略五个目标全部匹配。
```

## 操作与结果

上述 22 条均已用本机 Chrome 和 Playwright 执行。按 README.md 启动 5185 并运行 review-check.cjs、check.cjs，另起 5184 运行 timeline/check.cjs。三个脚本均通过。首轮创建、重拆、确认、策略、两档宽度九条时间条的回归亦通过。正式页面没有测试数据回退。

| 页面与操作 | 来源 | 证据 |
|---|---|---|
| 选择自由交流 | 浏览器注入模拟服务 | [决策](evidence/mock-decision.png) |
| 无选项待办与断线 | 浏览器注入模拟服务 | [本人补材料](evidence/mock-material.png) |
| 清单核验 | 浏览器注入模拟服务 | [缺少清单](evidence/mock-legacy.png)、[部分预览](evidence/mock-partial.png)、[全部查看](evidence/mock-manifest.png) |
| 邀请函 v2 预览及签收 | 浏览器注入模拟服务 | [全文](evidence/mock-preview-v2.png)、[签收](evidence/mock-signoff.png) |
| 预览后替换、签收摘要不一致 | 浏览器注入模拟服务 | [旧卡冲突](evidence/mock-conflict.png)、[回读不一致](evidence/mock-wrong-output.png) |
| P04 原图和重放 | 模拟原样本及 Progress 实际代码离线投影 | [原始](evidence/P04-raw.png)、[重放](evidence/P04-replay.png)、[逐目标与事件](evidence/p04.json) |

原始 input.json 无事件，按 running 加 waiting 的样本预期为四种。桌面只看明确活跃目标，review 缺少该信息，因此原图三种。当前直接调用 hive-evidence 的 v2 适配和重放脚本，按仓库 ES2023 编译 Progress，不再补任何节点类型。按 hive-evidence 提供的适配与重放脚本，在三个运行席位已满时将 index 转外部等待，再启动 format。review 由 decision 进入 waiting_human，正式投影明确列入反馈。交付包含 restore、index，指标为 sample，探索为 format，反馈为 review。另四个历史、暂停或未来目标均排除。浏览器测试不改原文件，也不从预期生成目标。

## 接口和交付边界

只读对照 hive-connect/packages/daemon/PROTOCOL.md、src/service.ts、web/client.js。按 p.cards 展示 decision、signoff，策略沿用 change。调用 service.decide(planId, {actor:'user',command}, {revision,requestId})。command 含 type=decide、cardId、version、approve，答案或打回意见传 note，打回另传 targets。回执匹配请求、计划及递增版本后，list 必须返回不早于回执的版本，旧卡消失。决策核对 answer 和 done。隐式最终签收需 stage=signed，显式阶段签收按 [第三轮规则](ROUND3.md) 验证节点和本卡。两者均核对 signed[].cardId，逐一比对 runId、版本、路径及摘要，并复查当前正文。签收记录本身可不含正文。签收命令不上传正文。逐件关闭已校验的全文后，按冻结的 card.manifest 顺序传 command.previewed，回读还需核对签收记录的 version、manifest、previewed。打回只附意见及目标。缺少新版凭据时无法确认成功。

human.choose 有效选项由 waiting_human 决策卡提交原文。空数组对应 kind=user 和 waiting_user，调用 service.done(planId,{actor:'user',command:{type:'done',nodeId,version,note}},{revision,requestId})，回读核对 done 和 answer。没有服务、选项异常或类型不符时禁用，不自动转 AI。持续回读不一致时需宿主检查，前端只允许重试读取。

本轮变更涉及 desktop.js、projection.js、timeline/timeline.js、policy-check.cjs、review-check.cjs、README.md、REVIEW.md 与 evidence/。基线 7f1fd49，快照范围五个文件见 [SHA256 清单](evidence/desktop.sha256)，在 packages/desktop 下运行 shasum -a 256 -c evidence/desktop.sha256 可复核。服务端需刷新固定快照。未启动真实守护进程，未验证模型、持久化、真实断网或跨设备并发。模拟截图不作为真实签收证明。
