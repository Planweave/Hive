# Hive 桌面前端

基线 hive-timeline 7f1fd49，无桌面壳。正式入口 index.html 从 window.hiveService 获取预注入对象。未接入时明确显示离线，禁用写操作。独立模拟预览在 timeline/index.html，与正式入口隔离。

在仓库根目录运行以下命令后访问 http://127.0.0.1:5185/ 。

```sh
cd packages/desktop
python3 -m http.server 5185 --bind 127.0.0.1
```

第三轮的显式签收、恢复清单和服务证据要求见 [第三轮回归记录](ROUND3.md)。

## 宿主接线

```js
import { mountDesktop } from './desktop.js'
const app = mountDesktop(host, service)
await app.ready
await app.refresh() // 宿主收到进度通知后刷新，或用户手动刷新
app.destroy() // 卸载时
```

宿主提供空容器、静态模块和样式，服务方法返回 Promise，业务失败抛出可展示的错误。宿主负责超时、持久化、并发版本校验和 requestId 去重。组件只保留当前实例的草稿，页面重载后不恢复。未接入的写操作禁用。

| 服务成员 | 约定 |
|---|---|
| source | 页面数据来源文字，缺失标为未知 |
| list() | 返回当前工作区 project(state) 数组，可用最小计划 JSON 只读展示 |
| plan(goal, {requestId}) | 对应 planner.plan，返回 Draft，按计划隔离 planner 实例 |
| revise(feedback, {planId, revision, requestId}) | 对应 planner.revise，返回同 id 更高 revision 的完整 Draft |
| confirm(draft, {requestId}) | 调用 planner.confirm 原样确认，宿主负责创建并批准 Progress 计划和调度，返回含 planId、revision、approved 的规划回执。回读须出现同 id 的 active 或 signed 计划 |
| decide(planId, request, {requestId, revision}) | 使用卡片版本。选项传原文 note，签收传逐件 previewed，打回传 note 和 targets。回执含 requestId、planId、revision |
| done(planId, request, {requestId, revision}) | 本人补材料使用节点版本，传 type=done、nodeId、version、note，回执结构同上 |

规划 revision 和进度 revision 独立。前端不调用 execute，确认前不派发。变更卡按整组处理，回读需验证进度版本、旧卡及提案消失、各变更节点策略符合选择。写失败保留意见，原样重试沿用请求标识。回执有效但回读失败时锁定写操作，只重试读取。持续不一致需宿主核对。普通决策和签收见 [操作与回归记录](REVIEW.md)。

projection.js 将 startedAt、endedAt、executor、rounds、instruction、waiting.reason、outputs 映射至阶段。缺少时间保留未排期，缺少 minutes 显示估时待补充，缺正文仅展示产物引用与摘要。缺关键标识、阶段状态会报错。缺变更卡或版本禁止处理。受提案暂停的阶段从活跃策略中排除，仍可在计划详情查看策略建议。

明确观察或 project.strategies 指定的 waiting 目标可参与策略去重。裸样本 P04 的 review 只有 waiting，严格筛选得到 3 种，按 p04-replay.mjs 合法事件重放后得到 4 种。浏览器读取完整 Progress 投影，无手工补目标。独立 suggestion 没有进度变更卡时不可提交。

## 中断恢复与重新规划

见 [第二轮接口、覆盖与限制](RECOVERY.md)。恢复卡仅按宿主返回的完整清单收集用户逐轮核实结果。redraft 保留旧计划并另建草稿，completed 无需签收。

## 复测与证据

保留 5185 服务，在另一终端从仓库根目录运行。需要本机 Chrome、Node 22.13+。最后一个参数指向只读样本，省略则跳过样本校验。时间条回归另按 timeline/README.md 启动 5184 后运行 timeline/check.cjs。

```sh
cd packages/desktop
deps=$(mktemp -d)
npm install --prefix "$deps" playwright@1.66.1 --no-audit --no-fund
export NODE_PATH="$deps/node_modules"
node recovery-check.cjs "$deps/screens" ../../../hive-connect/dist/connect/evidence/observations.json
node review-check.cjs "$deps/screens"
node check.cjs "$deps/screens" ../../../hive-evidence/fixtures/multi-policy
node timeline/check.cjs "$deps/geometry"
```

evidence/offline.png 为未注入时的真实离线页面。empty.png、draft.png、active.png、retry.png 分别为模拟空列表、重拆草稿、确认后阶段及产物、拒绝失败保留意见。均为 Chrome 组件截图，测试使用浏览器内注入的模拟回执，未调用真实模型、进度服务或用户数据。timeline/evidence 保留首轮独立模拟预览和定位记录。
