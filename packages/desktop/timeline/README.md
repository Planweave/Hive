# Hive 桌面时间线

基线为 hive-timeline 分支 7f1fd49。该目录独立运行，无构建依赖。首页、悬浮、详情、窄屏和抽屉均使用 preview.js 的固定模拟数据，时间固定于 2026-12-22T15:00:00-08:00。截图来自真实 Chrome 操作，无真实任务、发布或签收证据。

## 运行

从仓库根目录启动，访问 http://127.0.0.1:5184/ 。

```sh
cd packages/desktop/timeline
python3 -m http.server 5184 --bind 127.0.0.1
```

在另一终端运行组件测试，需要本机 Chrome 和 Node 22.13+。输出目录可替换，依赖装在临时目录。

```sh
cd packages/desktop/timeline
deps=$(mktemp -d)
npm install --prefix "$deps" playwright@1.66.1 --no-audit --no-fund
NODE_PATH="$deps/node_modules" node check.cjs "$deps/evidence"
```

已有 evidence/home.png、hover.png、parallel.png、narrow.png 分别对应总览、四策略提示、并行阶段与窄屏。geometry.json 按宽度记录九条时间条在打开前、打开正文、切配图、切回正文、收起时的边界及滚动、时间段与缩放。测试也断言零计划、单计划、百节点单行、长标题、同类目标、键盘焦点、策略回调、待拍板筛选、草稿与预览 Esc。

## 接线

```js
import { adaptPlan, mountTimeline } from './timeline.js'
const view = mountTimeline(host, plans.map(p => adaptPlan(p, items)), {
  source, offline, onOpen, onCreate, onDecision, onMessage
})
view.update(nextPlans, { source, offline })
view.destroy()
```

host 为独立空容器，组件使用 Shadow DOM，timeline.css 与脚本一起部署。onOpen 接收计划 id，onCreate 无参数。onDecision 接收 {planId,nodeId,suggestionId,decision}，decision 取 accept 或 reject。onMessage 接收 {planId,nodeId,text}。无提交回调或 offline 时按钮禁用。预览仅将建议事件记入 window.events。宿主负责去重、版本检查、错误提示、服务提交、定时刷新及通过 update 回填权威数据。刷新会收起抽屉，草稿保留在当前实例。

- 优先传约定的计划和节点 JSON。可选计划字段有 progress、status、startAt、endAt。节点起止字段为 startAt、endAt，使用带时区 ISO 字符串，按浏览器本地时区展示。进行中的实际阶段缺少结束时间时画至当前时刻。未开始节点不推测结束时间。
- running 或 waiting 且 observing 为 true 的观察节点可展示。普通 running 也展示。排除 confirmed 为 false、未来开始、已结束和非活动状态。shortTerm 缺失用 title。suggestion 为 {id,status:'pending',policy,why,impact}，保持现行 policy 不变。执行详情可传 actor、round、input、blocker、impact、artifacts，产物为 {name,version,text}。
- 基线 core.Plan 没有 nodes，适配器按 Item.planId 归并，以 direction 和 longTerm 补 goal 和 success。Item.halt.waiting 映射 waiting，其他 halt 暂映射 paused。planned 和 running 同名，selfTested、verified 暂归 waiting，signedOff 及之后归 done。这些为展示近似值，宿主显式 status 优先。core 未提供策略、观察标记、时间或版本正文，需由服务补充，未知策略留空。未接桌面壳、服务或 CLI。
