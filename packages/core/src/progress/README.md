# Hive 推进模块接入

从 `packages/core/src/progress/index.ts` 导入。模块在服务进程运行，桌面端只接收 JSON。未改 `@hive/core` 公共导出。基线看板的 `Plan`、`Item.step` 和 `events` 表继续归看板使用。推进图用 `PlanInput`、`Task.phase` 和独立的 SQLite WAL 表 `progress_events`，复用 `RuleError.code`。两类计划共享 ID 时，由调用方传入已确认的目标、验收条件、上下文路径与节点。没有从旧看板推测依赖或迁移数据。

## 本地运行

在仓库根目录用 Node 22.13+ 和 pnpm 执行。

```sh
pnpm install --frozen-lockfile
pnpm exec vitest run packages/core/test/progress.test.ts --reporter=verbose
pnpm exec tsc -p packages/core --outDir packages/core/dist/progress-demo
node packages/core/dist/progress-demo/test/progress-demo.js
```

[完整调用示例](../../test/progress-demo.ts) 输出三路并行、调整两路、策略切换、重复签收与全部事件的 JSON。演示和[单测](../../test/progress.test.ts)中的任务、时间、AI 结果、观察、检查点、门禁及产物引用均为模拟数据。状态转换和 SQLite 写入、重开与重放由本模块实际执行。示例不读取用户数据，不产生外部文件交付。

## 调用链

```ts
import { Progress } from './progress/index.js'

const db = new Progress(':memory:', { workspaceId: 'demo', deviceId: 'local' })
const { view } = db.apply('p', 'draft-1', {
  actor: 'chief', command: { type: 'create', plan: {
    id: 'p', name: '【模拟】回访提纲', goal: '明确读者需求', success: '交付三个开放问题',
    nodes: [{ id: 'q', kind: 'ai', title: '【模拟】拟问题', policy: '探索', status: 'planned',
      why: '尚不清楚原因', gate: '本人审阅', dependsOn: [] }],
  } },
})
const card = view.cards[0]!
db.apply('p', 'answer-1', { actor: 'user', command: {
  type: 'decide', cardId: card.id, version: card.version, approve: true,
} })
const ready = db.show('p')
const run = db.apply('p', 'run-1', { actor: 'system', command: {
  type: 'dispatch', nodeId: ready.dispatchable[0]!, revision: ready.revision,
} })
if (!run.duplicate) console.log(db.packet('p', 'q'))
db.close()
```

- 服务用受信的 `actor` 和每次操作稳定的 `requestId` 调 `apply(planId, requestId, { actor, command })`，返回 `{ eventId, duplicate, view }`。重试相同请求返回最新投影，`duplicate` 为真时不要再启动进程或导出。不同请求复用键会报 `REQUEST_COLLISION`。外部调用必须在服务层认证、绑定本轮节点权限，禁止直接透传自报角色。
- 规划器发 `create`。未指定 Scope 时归入 main，执行类型必须明确，缺省或互相冲突会拒绝建图。工具由服务在构造参数 `tools` 注册。G0 打回或原计划全部完成但缺少要求的交付物时进入 `redraft`，从 `view.feedback` 读意见。有上下文的目标每次开计划都需填 `contextFiles`。
- 服务逐次从最新 `dispatchable` 选取节点并带 `revision` 派发，单计划最多三个运行中节点。每次写入后刷新版本。用 `packet(planId,nodeId)` 读取任务单和 `runId`。执行者只能 `submit`、`wait` 或 `fail`。回执 `result` 含摘要、非空 `artifacts: [{path,sha256}]` 和可选 `assessment: {verdict,finding,basis}`。判断与个人签收分开，签收不推导现实效果。
- 服务核验产物及门禁后，用同一 `nodeId/runId` 发 `verify`，附 `ok/reason/usage`。个人用 `done` 提交本人待办的 `nodeId/version/note`。决策用 `decide` 传 `cardId/version/approve`，方向选择写入 `note`。G2 打回可用 `targets` 指定签收清单中的成品节点，省略则打回卡内全部成品。共享结果已被其他活动路径使用时会拒绝返工。所有步骤完成后按下述交付条件决定是否出最终签收卡。签收批准必须传完整的 `previewed`。按 `signed[].cardId` 去重消费签收记录。
- 启动时先确认旧进程已停止，再对活动计划发 `recover` 隔离旧轮次。定期和休眠恢复后发 `tick`，按持久时间补唤醒，等待超时默认 30 天。时间为带时区 ISO 字符串。接入方负责启动和停止实际进程、扫描时钟、校验检查点、核验字节与 SHA256、内容去重及导出。这里只持久化产物引用及签收快照，同计划所有历史产物的取回路径都不能复用于不同摘要。预算按计划运行时段并集和服务校验时提交的用量累计。

## 收尾状态与交付清单

规划器通过 `toProgress(draft)` 传入 `PlanInput.mode`，取值为 `delivery / outcome / explore / practice`，事件重放和 `show` 保留该值。是否需要交付由计划指定，不能靠目标文案猜测。旧计划没有 mode 时无法还原原规划意图，请接线时传入原值。

| 所有步骤完成后的条件 | 返回值 | 建议界面提示和下一步 |
| --- | --- | --- |
| 有尚未签收的成品 | `stage=active`，`inbox.signoffs` 有非空清单 | 逐件预览后签收或打回 |
| `mode=delivery` 或声明了交付物，但没有成品可签 | `stage=redraft`，`feedback` 说明缺件，`cards=[]`、`signed=[]` | 展示缺件原因并引导重新规划。用原计划 ID 发 `chief/redraft`，新稿须再过 G0。旧材料回执可在事件中查阅，复用节点 ID 时按新版本提交 |
| 无成品要求且未发生签收 | `stage=completed`，`cards=[]`、`signed=[]` | 已完成，无需签收。仅表示计划步骤完成，不推断真实效果 |
| 已签收且后续本人步骤或导出完成 | `stage=signed`，保留原 `signed` | 已签收，无需重复签收 |

### 节点用途和检查

`policy` 描述推进策略，不决定签收范围。节点 `purpose` 的取值如下。规划器会在交给核心前去掉本人任务、决策、签收、等待步骤上的 `none`。

| purpose | 核心处理 |
| --- | --- |
| `deliverable` | 成品。隐式收尾优先取全部明确标记且未签收的成品，保留各节点的每个文件 |
| `material` | 素材、草稿或中间结果。可供后继使用，不进入签收清单 |
| `check` | 检查。要求 `capability`、`toolId` 均为 `verify.review`，并且只直接依赖一个成品节点。检查回执保留在原节点，清单只指向被检查的成品 |
| `export` | 导出。仅消费上游已签收清单 |

显式 `signoff` 直接依赖成品或对应的检查节点。直接引用成品又引用它的检查时，卡内按成品节点去重。检查不能绑定素材或多件成品节点。打回成品会让受影响的检查重新执行，旧检查结果和旧预览凭据都不能复用，其他并行成品保持原版本。

对历史无用途的交付型计划和未传 `mode` 的旧计划，按依赖图取各分支最后的可交付产出。本人、决策、观察和 `verify.review` 不会替代上游成品。更早的输入、检索和网页材料、检查日志、导出、已签收内容不进入清单。旧数据中若素材与成品完全同构，核心无法根据标题或策略区分用途。新计划应明确标注每个产出的用途。

缺件重拟时，省略 `mode`、预算或禁用工具标签会沿用上一版相应设置，已用预算保留。新稿再次经过 G0，不复用旧产物和授权。完成过的节点 ID 即使曾从中间草稿移除，再次出现时也使用更高版本。仅打回未执行的 G0 不消耗节点版本。

未提供产物的执行回执仍返回 `MISSING_ARTIFACT`，执行者可以在原轮次补交。尚在执行、等待本人、等待外部或待门禁的节点不会因缺件提前收尾。空预览不能批准签收，历史空签收请求也不能产生签收记录。

## 复审后接口变化

以下字段与当前 JSON 协议配套。旧演示日志若缺执行类型、签收预览凭据，或记录了未核对的重派，不保证能按新规则重放。不要用最新内容为旧签收补凭据。本次未迁移现有数据。

| 审查项 | 接入方式 | 测试定位 |
| --- | --- | --- |
| 1 未决运行 | 重启先调 `system/recover`。AI 和导出节点保留 `runId`，进入 `phase=unresolved`、`status=paused`，禁止派发，`packet` 返回 null。服务核对原运行快照后可用 `reconcile` 导入结果，再走 `verify`。没有可导入的结果时，用户批准 `recovery` 卡才可重试，拒绝会取消计划。预算恢复不能代替重试授权。 | A1.2、A1.6、R1、R7 |
| 2 签收范围 | `card.manifest` 只含卡内直接交付目标的逐件引用。用户签收时 `command.previewed` 必须与出卡清单逐件匹配，顺序不限，不得遗漏、重复、增添或替换。部分返工后重新出卡。签收记录保存两份清单及卡内输出。 | A1.15、R2 |
| 3 保存失败 | `saveFailed` 后可重试保存，也可交原轮 `submit/wait/fail`，自然结束会撤销该提议。 | R3 |
| 4 任务单 | 执行前调用 `db.matchesPacket(planId, packet)` 核对原样 JSON，按 `runId` 去重。使用任务单里的 `instruction/version/modelTier/feedback/inputs`。其中 `approvalCardId` 追溯最近授权，`inputDigest` 是对 `JSON.stringify({inputs,signedManifest})` 的 SHA256。节点 `version`、事件 `revision` 与规划器草稿修订各自独立。只有同版本拒绝改向后保留检查点，改向和返工升版均清除旧检查点。 | A1.17、R4 |
| 5 人工与工具 | 指定 `kind`、`executor` 或已知的规划器 `type/capability`。缺失、未知或冲突时拒绝。无选项 `human.choose` 映射 user，提交 `{type:"done",nodeId,version,note}`。有选项映射 decision，`decide.note` 须为所选原文。`ai.compose` 对应 ai，`timer.delay` 按激活时间加 seconds 进入 observation。其他支持的工具能力需按完整能力名注册，工具仍受红线约束。 | R5 |
| 6 脚本失败 | `fail` 撤销受影响提议并发 `failure` 卡，用户批准后原版重试，拒绝取消计划。门禁不通过同样撤销提议，普通工具转返工，导出需人工处置。 | R6、R7 |
| 7 导出 | 用 `{kind:"tool",purpose:"export",toolId,dependsOn:[签收节点ID]}` 明示签收后导出。其任务单附 `signedManifest`，完成后不再签收。普通工具和 `purpose:"deliverable"` 仍按新增交付处理。实际导出服务需自行保证写文件幂等。 | R7 |
| 8 观察 | 批准调整时立即更新 `waiting.reason`，原有 `since/until` 不重置。 | R8 |

### 预览和恢复请求

```ts
// 桌面端每实际预览一件后记录其版本与取回凭据。服务按这些引用核验不可变字节。
// previewed 由桌面提交，不得由服务复制最新清单代填。
const previewed = [{ nodeId, runId, version, path, sha256 }]
db.apply(planId, requestId, { actor: 'user', command: {
  type: 'decide', cardId: card.id, version: card.version, approve: true, previewed,
} })
// 服务已核实快照确实属于原轮次后，导入未决 AI 的结果。
db.apply(planId, reconcileId, { actor: 'system', command: {
  type: 'reconcile', nodeId, runId, version, reason: '已核对原运行快照', result,
} })
```

核心校验逐件引用及批准状态。模型调用、逐件打开预览、字节核对、检查点可用性和实际导出由服务与桌面联调验证。测试用的预览和回执均为模拟。单独复验复审项可运行 `pnpm exec vitest run packages/core/test/progress.test.ts --reporter=verbose -t 'R[1-8]|A1\.(2|6|15|17) '`。

## 甘特图和调整

- `show(planId)` 保留 `id/name/goal/success/nodes`。节点按拓扑顺序返回，`status` 将 pending、ready、needs_rework 映射为 planned，将 submitted 和 waiting_* 映射为 waiting，运行、完成、失败沿用英文值。暂停层显示 paused，`phase` 保留原业务状态。`runs[].start/end` 为真实执行片段，未结束没有 end。本人、观察与拍板看 `startedAt/endedAt`。避免把未开始步骤画成已执行。
- 每个节点代表一个短期目标。`strategies: [{policy,targets:[{id,title,why,gate}]}]` 只取已批准且处于 running 或 waiting 的节点，按策略合并并保留同策略所有目标。策略为空返回 `[]`，不回退到上一条或下一条。`inbox` 分为本人待办 todos、外部观察 observations、待校验 checks、决策 decisions、签收 signoffs。受暂停影响的卡片可从 cards 查阅，操作受内核校验。
- `propose` 提供 `revision/reason/changes`，只允许修改现有未完成节点的 `instruction` 与可选 `strategy: {policy,why,gate}`。单项也经确认。一次保留一个提议。新提议可扩大范围，缩小前先撤销。受影响后继一并阻塞，其他路径继续。按 `proposal.saving` 逐项验证恢复点，再用 `save` 传 `proposalId/nodeId/runId/checkpoint`。失败发 `saveFailed` 并注明 reason，此时原任务仍在运行。若随后自然提交、等待或失败，核心撤销整个不安全的提议，保留原轮回执并释放席位。短脚本允许自然提交并校验，结果暂扣。
- 全部保存后，用最新 change 卡决定。范围或输入变化会换卡。确认只更新指定指令和策略，拒绝沿用原版本。未决定时可关闭视图，或用 `withdraw` 和 `proposalId` 撤销。原手动暂停独立保留。保存未完成便熔断或恢复进程时，系统撤销不安全提议，已保存的检查点仍可查。手动 `pause` 用于未运行任务，`resume` 解除手动暂停或结束外部等待。
- `events(planId)` 可按 ULID 查证。用 `project(replay(events))` 重建投影。离线 `auditMerge(...logs)` 按事件 ID 去重，同一工作区同一计划同一修订出现不同事件即保守报冲突，返回双方 ID，不写入本地。仅支持本机单写，当前读写全量重放，尚未作大规模性能验证。
