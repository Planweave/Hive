# 第三轮 · 显式签收与中断执行范围（9 条）

```text
【模拟】桌面第三轮
├─ 显式签收后补材料
│  └─ G01 撰写 → 显式签收 → 刷新 → 本人补材料
│     → 本卡落库后解锁，收尾后共一次签收、一次材料提交。
├─ 独立恢复样本
│  ├─ R01 前一轮仍运行却只列后一轮
│  │  → 不允许批准。
│  ├─ R02 缺少前一轮执行记录
│  │  → 不允许批准。
│  ├─ R03 退役记录指向错误的后继
│  │  → 不允许批准。
│  └─ R04 旧轮已退役，后一轮已登记
│     → 仅核实后一轮，可手动批准。
└─ 宿主保存的模拟响应
   ├─ H01 gap 首轮未决、次轮无快照
   │  → 清单保留两轮。
   ├─ H02 model 两轮均登记，首轮已退役
   │  → 清单只含第二轮。
   ├─ H03 retired 首轮已退役，次轮无快照
   │  → 缺少可核对清单，禁止批准。
   └─ H04 missing 宿主没有可信清单
      → 禁止批准。
```

## 失败先行与修复结果

先归档 [第二轮源码和证据](round3/round2.tar.gz)，再执行 G01、R01–R04。修改前 [断言日志](round3/before.log) 和 [观测](round3/before/result.json) 显示 G01 锁住，R01–R03 误放行。修改后全部 9 条通过，见 [结果](round3/after/result.json)、[宿主模拟记录比对](round3/after/host-records.json) 和 [回归日志](round3/full.log)。旧回读、正文替换、卡片切换、双击、材料、P04 和时间条回归均通过。

| 页面与来源 | 修复前 | 修复后 |
|---|---|---|
| 邀请函签收，模拟正文与实际 Progress 内存数据库 | [刷新仍锁定](round3/before/after-signoff.png) | [继续补材料](round3/after/after-signoff.png)、[收尾](round3/after/finished.png) |
| 前缀运行中，独立模拟数据 | [误放行](round3/before/running.png) | [要求回查](round3/after/running.png) |
| 前缀信息缺失，独立模拟数据 | [误放行](round3/before/unknown.png) | [禁用](round3/after/unknown.png) |
| 退役指向异常，独立模拟数据 | [误放行](round3/before/broken.png) | [禁用](round3/after/broken.png) |
| 旧轮合法退役，独立模拟数据 | [原行为](round3/before/retired.png) | [仅后一轮](round3/after/retired.png) |

## 复现及边界

从 packages/desktop 按 README 启动 5185 并配置 Playwright 的 NODE_PATH，执行 `node round3-check.cjs /tmp/hive-round3-local`。脚本读取同级 hive-progress 源码、TypeScript 及 hive-connect/dist/connect/r2-evidence/retry-*.json。G01 对应 progress.test.ts 的“已签收后的本人收尾不再出卡”，用本机 Chrome、内存 SQLite 和模拟正文。H01–H04 是离线投影核对，未启动守护进程、未发真实重试或验证外部停机。

显式卡要求对应 gate 已 done 并绑定 signedCardId，签收记录唯一、卡版本、清单、预览凭据、输出及当前正文均一致。隐式最终卡仍要求 signed。desktop.js 的回读锁保持不变，回执版本和卡片检查通过才释放。

恢复需要服务完整提供 node.runs 及逐轮 executions 的 id、version、state、snapshotAvailable、call.id。对中断前缀，须提供 failed 快照上的 retirement.stoppedRunIds、nextRunId、approvalCardId，并能比对后继的 approvalCardId。清单内首轮须有 running 快照且调用一致，后续空档必须明确标为无快照。缺证据时禁用，不能据此推断执行已停止。服务仍需核对真实执行、批准事件和卡版本。第二轮旧桩现显式标明快照存在性。

改动为 projection.js、timeline/timeline.js、recovery-check.cjs、round3-check.cjs、说明文档及本轮证据。基线 7f1fd49，[五文件校验清单](evidence/desktop.sha256) 的 SHA256 为 d1ca22d55886a5e8cc83571c4d261932f1cfb01a17868a8a6623d3c25d020551。
