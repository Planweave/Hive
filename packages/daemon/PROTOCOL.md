# 本机桌面注入协议 · Hive v1 正式增量修订（兼容 R4）

`mountDesktop(host, service)` 调用异步方法。所有写请求带新 `requestId`，传输失败原样重试复用该值。联调只接【模拟】空间。来源由 `service.source` 说明。页面不得向此空间提交真实业务数据。

本修订以 R4 现有原语（`planId`、`revision`、`requestId`、`nodeId`、`runId`、卡 `version`、`card.manifest`、`command.previewed`）为基础向后兼容扩展，落实协调统一字段并供 `hive-planner`、`hive-progress`、`hive-timeline` 协同读取。模块内部若已有等价名称，由宿主单点适配，不重复建模、不改写历史。

---

## 组合修订第 2 轮

- 规划库每次执行、成品检查和调研判断的成功或失败日志，均用原 `call.id` 交给受信的 `system.recordUsage`。执行和检查带 `runId`，判断与补证以决策节点和调用标识绑定。查看 `usage` 已知小计和 `usageUnknown` 各指标缺数的调用次数。已知的零仍为零。规划和修复草稿的调用不在本次三类计量内。旧 `verify.usage` 原样回放，已结算记录不补账。新核验只核结果。HTTP 没有写用量入口。
- 规划器 `beforeModelCall({phase,nodeId,runId})` 在调用前同步核对本库的计划和批准，汇入已返回日志。执行结果落库时也立即同步一次。识别器 `cancelledBeforeStart(snapshot)` 必须核回原包和已释放的原始占用，且无新占用，才可作为未启动依据。该结果不授权重试。未能取回快照本身不能证明调用已停止。
- `RECEIPT_PENDING` 表示已返回的结果待交接。先读最新规划快照、运行原包和批准。有效的结果按原调用交件，保留确已失败的状态。若恢复卡已生效而实际失败在后，保持冻结并交人。已退役调用的迟到费用仍按原调用记账，不能替换后继运行。
- 每次推进先核对归属与已记调用。计量也会增加 `revision`。触顶时保留在途实包与已交结果，禁止新派发、检查或比较。本人扩额后按原调用和回执继续，不能将预算暂停当作已经停机。收到停机成功答复后，该服务拒绝新请求，返回 `SERVICE_STOPPING`。
- 半确认时核心可能停留在旧草稿。按宿主已保存的历史顺序补齐中间修订，保留原核验状态，只有最新可确认稿可获批准。同一计划下争议原件按原始标识和实际正文摘要保留，即使中间版本已经删空。新原件仍要逐项核对、明确授权。
- 调研选择的初答和纠正须匹配唯一选项，或提交可核回且只有一项满足的结构化条件。普通人工选择保持原流程。`CHOICE_REQUIRED` 提示重选，`CONDITION_REQUIRED` 提示明确条件或选项，`CONDITION_UNMET` 提示无匹配项。拒绝时保留原卡、原稿及当前输入。
- 并行纠正仅在 `status=needs_user` 且 `actions` 非空时可操作。用 `minutes` 展示原计划总排期，用核心 `eta` 展示当前关键路径剩余时长。
- `list()` 中 `pendingComparisons[]` 提供 `nodeId, ticket, status, source, message, canResume, draftRevision, evidenceVersion`。状态为 `interrupted`。先核对已批准原件与节点现状，按调用前登记和原判断输入查规划库回执。有效回执直接接续，无需重复核准，也不重新调用。本人先答时保留该决定并重新核实输入。已有生效选择的节点可以是 `done`。在途的比较不提供续办按钮。预算不足、来源缺失或仍有待核对事项时禁用。
- 对于 `canResume === true` 的中断项，用户确认上次调用已停止并知悉可能再次计费后，调用 `resumeComparison(planId,{nodeId,ticket,revision,requestId,confirmedStopped:true})`。同名 POST 仅收 `{planId,meta}`。成功返回 `{planId,nodeId,ticket,revision,requestId}`，表示单次授权已落库，版本可与提交时相同。完成状态需刷新查看。原号同载荷重读同一回执，变更载荷为 `REQUEST_COLLISION`。旧版本、旧票、仍在途、预算不足、证据不全、未确认停止分别拒绝为 `STALE_REVISION`、`STALE_COMPARISON`、`REQUEST_IN_PROGRESS`、`BUDGET_REQUIRED`、`MISSING_EVIDENCE` 和 `STOP_CONFIRMATION_REQUIRED`。接口不接受模型回执、原文或任何自报核实字段。

## 本机试用版增量

此节优先于以下历史兼容说明。最新 HTTP 及桌面示例见 `dist/hive-trial/contract.md`。路由使用同一回环实例和鉴权。个人目标不强加模拟标识，真实模型仅在本人启动的有模型入口使用。模拟任务显式传 `meta.demoId` 和 info 中对应的固定目标，宿主把本地模型选择绑定至规划库，派生库沿用。体验任务不通过关键词选择模型。

- 全局设置用 `getSettings()`、`updateSettings({autoCorrectionLimit,revision,requestId})`，同名 POST。值为非负安全整数，缺省 1。原值 0 必须保留。建稿时取当时默认或用户给定值，改稿省略保留。仅调整次数用 `revise("",{planId,revision,requestId,autoCorrectionLimit})`，升版本且不调模型。确认时核对草稿、转换值和核心实际投影。全局变更不修改存量计划。
- `previewCorrection(planId,meta)` 和 `correctBranch(planId,meta)` 走同名 POST，正文为 `{planId,meta}`。meta 包含 nodeId、revision、action。待办用 correctionId，写请求另带 requestId。动作 restart、revise、retry、supplement、stop 须服从当前核心权限，revise 和 supplement 必须有 instruction。按新版本重新预览影响和复用节点。回执 eventId 可关联 corrections 中的 id，旧版保留在 previous，当前分支按 branchId、current、version 读取。
- 宿主只派发当前核心给出的节点。已提交的 AI 成品由 engine.reviewOutput 按运行号幂等检查，核对引用的实际依赖路径、原文、版本、快照和批准。pass 提交成功核验，correct 提交有真实来源的失败核验和修正建议，needs_human 或无法核实的内容直接交人。是否自动分叉、计数和暂停由核心单个事件决定。文本检查不会重写正文。原材料和本地 verify.review 不重复发起模型检查。
- 只从已批准规划库的调用日志提取已知用量，逐笔计入核心。没有余量不再调模型。预算、普通失败、业务纠错和中断核回分别处理，不把业务重来当作执行已停止的证明。任务范围不包括外发或购买。手动选择模型的个人入口可能使用付费文本服务。
- 已确认的调研来源按当前生效依赖过滤，保留原始来源顺序。显式未核实记录不得作为原文，用户上传自身不授予 verified。已批准的本次原文须逐条核对。交付上下文由规划器结合生效决定和已核实事实构造，新的普通写作不要求候选比较或复制固定句。桌面和服务不得自行添加落选支线。

### 逐跳核回、停止与附件

- 服务把核心 show、events 和 reconciliationProof 传给规划器。核回 A 后检查失败、再派 B 时检查两份真实任务包、完整核回证明和运行快照。相邻同批准保留四事件。更换批准或跨多个版本时按事件顺序重放 versionSteps，每一跳确认实际影响、授权和目标版本。本人只核对仍需处理的运行号，批准返回预览的 evidenceDigest。
- stoppedNodeIds 和节点 branchStopped 标记停用范围，原 phase 供历史回读。仍有独立工作或待签收文件时保持 active，最后一件签收后可处于 stopped 并保留 signed。并行合并待办保留 issues，使用最新 revision、actions 和范围，普通失败单独批准。
- 建稿和改稿沿用 meta.materials。当前上传逐件给 id、name、字节 size、kind、UTF-8 的 content、原始字节小写 sha256。客户端不发送核实结论。保留项维持身份，替换时换新 ID。未编辑时省略材料，调整后发留存全量，全部删除发 []。正文不进入原始规划提示。单次 JSON 请求上限 262144 字节，按实际 UTF-8 及转义计算。超过时客户端提示 REQUEST_TOO_LARGE，直接请求返回 HTTP 413。
- materialRefs 逐节点列出有序的 {id,sha256}。仅用户确认该版提议后生效。核对时先核文件自身的原文，再比对批准稿、规划库、核心视图和运行包。null 表示没有声明，省略仅在原归属、有效前置与原件都不变的改稿下可继承。[] 明确清空并参与批准和派发摘要。共享需各节点分别声明。历史记录不回填引用，不按文件名继承授权。用户原件可被指定的 AI 步骤用于写作和检查，禁止借汇合读取其他节点原件。
- 提取时以当前有效上游的逐件范围核对，补证文件和其依据均须获准。普通附件检查会核实独立原件引句和关键值。未能核回交人。字面引文及数值校验不能保证整篇事实无误，签收前仍请预览。

## 一、R4 → Hive v1 增量差异总表

| 维度 | R4 基线 | Hive v1 增量约定（向后兼容） | 强约束与责任归属 |
|---|---|---|---|
| 服务入口与静态文件 | `list/plan/revise/confirm/propose/done/decide`，HTTP `/api/drafts`、`/api/info`；桌面 5 文件 + `index.html` | `service` 保持 R4 全部方法，显式暴露 `drafts()` 和可选 `capabilities`；桌面保持 5 文件 + `index.html` | 宿主单点适配，不另起替代服务 |
| 新建与重拟来源 | `plan(text, {requestId})`；`redraft` 传 `{planId, revision, requestId}` | 空白新建不传来源；显式复制重拟传 `plan(text, {requestId, fromPlanId, fromRevision})`；`redraft` 保留 `{planId, revision, requestId}` | 服务端判定并持久化 `origin`、`ruleVersion`，禁止客户端伪造来源或版本；重拟与复制均不继承旧批准 |
| Draft 草稿字段 | `id, revision, name, goal, success, minutes, mode, limitation, policies, nodes, sourceGoal, feedback, planningCall` | 新增 `origin, ruleVersion, fromPlanId, fromRevision, fromSummary, startAt, endAt, deadline, budget, authorization, deliverables, materials, planningCalls, executionCount, validation` | 新草稿缺 `validation` 或 `validation.canConfirm !== true` 禁止确认；每版最多自动补齐 1 次；服务端确认时复核同版清单、预算与授权 |
| Plan 计划投影 | `project(state)` + R4 宿主补充字段 | 新增可选 `summary, startAt, endAt, deadline, deadlineAtRisk, eta, waitMinutes, readOnly, isolated, isolationReason, origin, ruleVersion, deliverables, authorization, budget, planningCalls, executionCount, withdrawals, logs, verifiableHistory` | 历史误签或规则歧义条目逐条只读隔离，不阻断同库其他计划；禁静默认签、禁改写原库 |
| 决策证据与系统撤回 | `human.choose` 仅静态 `choices` + `note` | `Node/Card` 按需带 `reusable`、`decision{questionVersion, evidenceVersion, prompt, recommendation, hint, scope, allowFreeReply, allowCorrection, options, basis}`、`withdrawal{questionVersion, originalQuestion, reason, evidenceVersion, basis, at, actor}` | 有版本偏好卡提交时 `meta` 须原样携带 `questionVersion` 与 `evidenceVersion`，`command` 仅保留 R4 合法键；普通 R4 决策卡不强加偏好字段；系统撤回 `actor='system'` 永不记为用户偏好或批准 |
| 核回证据与顺序核对 | `reconciliation = {eventId, runId, version, callId, sha256, verifyEventId, ok:false}` | 保留 R4 全部字段，新增 `planId, dispatchRevision, reconcileRevision, verifyRevision, successorRunId, successorVersion, successorDispatchRevision, reason, verifyReason, events[]`；卡侧补充 `card.recoveryEvidence` | 必须在同一计划可信事件流验证 `reconcileRevision < verifyRevision` 且逐条绑定事件类型、轮次、原输出和失败检查（含 `verifyReason === output.check.reason`）；缺原因/错序/错源前后端均禁用批准 |

---

## 二、客户端与服务端责任边界

| 能力 | 客户端（桌面）责任 | 服务端（宿主 + 规划 + 核心）责任 |
|---|---|---|
| 计划标识与草稿隔离 | 空白新建不传来源；空白返回不发建稿请求；按独立草稿 ID/版本切换与恢复输入；禁止跨计划携带材料、偏好或授权 | 为每份草稿分配独立 `id`、独立规划 SQLite 文件与单调 `revision`；持久化 `origin`、`ruleVersion='hive-v1'`；拒绝客户端自报 `origin`/`ruleVersion` |
| 确认前校验与补齐 | 展示 `deliverables`、预算、授权、`validation.message` 及澄清问题；`validation?.canConfirm !== true` 时禁用确认；保存/恢复未确认草稿但不自动循环调模型 | 校验节点类型、用途、依赖和交付清单；每版最多自动补齐 1 次且禁止改变目标、范围、依赖、预算、权限或用户决定；迟到旧响应不得覆盖新草稿；确认时锁定同版清单、预算与授权，重复确认幂等返回原回执；规划调用 `planningCalls` 与执行次数 `executionCount` 分开计数 |
| 调研判断与等待并行 | 在原节点展示 `decision` 的得失、依据表、来源和选项；提交有版本偏好决定时在 `meta` 原样传 `questionVersion` 与 `evidenceVersion`；展示 `eta`、`waitMinutes`、`deadlineAtRisk`；收到 `QUESTION_WITHDRAWN` 时展示撤回原因并允许纠正 | 先核对硬性要求与本次计划内偏好，再以同一组证据按不同偏好排序比较；推荐一致不提问；缺证先在授权内补证，仍不可比标缺口；等待期间仅并行派发 `reusable=true` 且已授权/预算内节点，暂停依赖结论及选项专属动作；按 `(cardId, questionVersion, evidenceVersion)` 原子串行化用户回答与系统撤回；系统撤回记录 `actor='system'`，绝不记为用户偏好或批准 |
| 签收与历史隔离 | 仅对 `card.manifest` 当前原件逐件完整预览后提交 `command.previewed`；清单/版本变更清空已看记录；`isolated=true` 计划只读展示可核实信息与「复制目标与材料新建草稿」入口，禁普通写操作 | 核验 `previewed` 与存储字节及 SHA256；局部打回仅重做受影响成品及直接检查；按可信版本隔离误签或规则歧义旧库，不写回原库、不静默认签，保证其他计划可读可操作 |
| 中断核对与恢复 | 核对 `runs[].reason`、`executions[].reason` 与 `reconciliation` 的 `planId`、`reconcileRevision < verifyRevision`、`events[]`、`verifyReason === output.check.reason`；逐轮手动勾选停止确认，版本/清单变化清空勾选；证据缺失或不一致显示「暂时无法确认上次执行状态」并禁用批准 | 独占写锁隔离旧回执；从可信事件流与规划快照生成 `reconciliation`、`card.recovery` 与 `card.recoveryEvidence`；批准前复核 `revision`、卡版本、`oldRunId`、`stoppedRunIds` 与前序证明；核实批准前零新增派发，批准后最多派发一次，重启防重 |

---

## 三、HTTP 入口与服务接口

HTTP 接口只接受本机授权 POST JSON（校验 `Host`、`Origin`、`Authorization: Bearer <token>`、`Content-Type: application/json`、`Sec-Fetch-Site`）。

- 必备方法与路由：
  - `POST /api/info` → `{ source, capabilities }`
  - `POST /api/list` → `Plan[]`（含已确认计划、只读历史计划及 `isolated: true` 隔离历史条目；不含未确认草稿）
  - `POST /api/drafts` → `Draft[]`（所有未确认的独立草稿，供刷新/重开恢复）
  - `POST /api/plan` → `{ text, meta }` → `Draft`
  - `POST /api/revise` → `{ text, meta }` → `Draft`
  - `POST /api/retryValidation` → `{ planId, meta: { requestId, revision } }` → 同版完整 `Draft`
  - `POST /api/confirm` → `{ draft, meta }` → `Approval`（返回原 `Approval` 并附带只读锁摘要字段或由 `list()` 回读确认）
  - `POST /api/propose` → `{ planId, request, meta }` → `Receipt`
  - `POST /api/done` → `{ planId, request, meta }` → `Receipt`
  - `POST /api/decide` → `{ planId, request, meta }` → `Receipt`
  - `POST /api/correctDecision` → `{ planId, request, meta }` → `Receipt`（已答复或系统撤回后的用户纠正入口，受 `meta.revision`、`requestId` 幂等与 `questionVersion`/`evidenceVersion` 版本约束，不放宽 `decide` 的 R4 键白名单）
- `client(post, source, capabilities)` 同步暴露：`source`、`capabilities`、`info`、`list`、`drafts`、`plan`、`revise`、`retryValidation`、`confirm`、`propose`、`done`、`decide`、`correctDecision`。
- 无公开工作者回执和调度命令。

### 新建、修改、重拟与确认

```js
// 1. 空白新建（不传来源）
const draft = await service.plan('【模拟】调研三款收款工具，给我一页建议', {
  requestId: crypto.randomUUID(),
  materials: [{ name: '报价单_模拟.xlsx', size: '42 KB', kind: '表格', source: 'local_mock' }], // 可选
})

// 2. 显式复制重拟（来自已有计划或隔离历史计划；不继承批准）
const replanDraft = await service.plan('【模拟】改成 5 天并交付预算表和执行清单', {
  requestId: crypto.randomUUID(),
  fromPlanId: oldPlan.id,
  fromRevision: oldPlan.revision,
})

// 3. redraft 终态重拟（保留 R4 形式；服务端归一化为 origin='replan'）
const redraft = await service.plan(prefilledText, {
  requestId: crypto.randomUUID(),
  planId: p.id,
  revision: p.revision,
})

// 4. 修改草稿（回答交付范围澄清或调整计划，草稿 revision 递增）
const next = await service.revise('对比表也要交付', {
  planId: draft.id,
  revision: draft.revision,
  requestId: crypto.randomUUID(),
})

// 5. 确认并启动（仅当 next.validation?.canConfirm === true）
const approval = await service.confirm(next, { requestId: crypto.randomUUID() })
```

- 禁止客户端在 `meta` 或 `draft` 中伪造 `origin`、`ruleVersion`、`trustedRuleVersion`（传非法值返回 `409 FORBIDDEN_SOURCE`），亦禁止客户端传入 `recoverySnapshots`（返回 `409 FORBIDDEN`）。`trustedRuleVersion` 只可由服务端可信旧库记录传给 `inspect`/`replay`，绝不从客户端或模型输出推定。
- 空白输入不创建草稿（返回错误提示）。重拟/复制时原目标、可核实材料和原决策文字进入 `fromSummary`（过期选择标记 `status: 'needs_review'`，`inheritedApproval: false`），不继承旧批准，旧计划保留历史只读/原态。
- 重拟的 `meta.materials` 省略时沿用源材料，显式数组为本次保留的完整集合，空数组删除全部。历史文件没有 id 时保持缺省。保留材料按原始 id、SHA-256、名称、来源和内容核对。仅给摘要时必须能唯一匹配同名源项。仅文件名、来源无核实记录、缺原摘要、正文或名称矛盾都不得升级为已核实。客户端的 `verified` 不作为凭据。活动材料与 `fromSummary.materials` 分开，后者只保存可核实来源的只读元数据，删掉的材料不能从摘要补回。
- 同一标识和摘要下的不同名称各自保留。只传摘要时同时检索具名与匿名记录。相同身份出现来源、正文、类型、大小或核实记录冲突时，显式输入只保留调用方本次提供的字段，标为未核实，不回填正文或出处。正常重放可核实当前图内的完整材料。隔离旧库只能从可核实的历史前缀复制。
- 以用户实际预览的同版草稿分别核对规划库、确认回执及 `toProgress` 输出。锁定图、交付物全部属性、预算、能力、禁止的工具标签、授权范围、排期、材料身份和正文、原决定、校验及规划次数。预算的 `usd:null` 表示未设置美元上限。仅在转换边界允许省略空材料数组、将合法数字大小表示为相同字符串。保留 `validation` 中的 null 和空数组。无来源计划时，已有决定可放在 `fromSummary.priorDecisions`，不得生成来源计划编号。
- 核心授权含 `capabilities, denyToolTags, scope, allowExternalActions, allowPurchase`。草稿的 `externalActionsAllowed` 与 `allowExternalActions` 必须相容，`requiresExplicitConfirmation` 必须为真。核心省略该字段时仍须由真实的用户确认事件锁定。别名矛盾、扩大授权、跳过确认或范围不匹配，均在执行前拒绝。
- 新建、改稿和重试先在独立规划库候选副本处理。异步结果返回后须检查最新句柄、草稿版本、正文摘要和批准状态。确认完成后用同一宿主事务切换句柄、存批准和回执。半确认只创建了核心草稿时仍可见于草稿列表，不执行。已提交事件由持久请求记录回查，批准与回执保存后才推进。
- 新建、改稿、重试核验先在 `simulation.db.draft_jobs` 绑定请求号、宿主载荷摘要与规划库标识。重启只读该规划库已提交回执，再核对活动版本、批准和源稿。当模型可能已接收请求但尚无可核回结果时，同号同载荷返回 `409 REQUEST_IN_PROGRESS`，不会新建另一库重调。同号异载荷返回 `409 REQUEST_COLLISION`。显式新号按当前状态校验。完整备份应同时保留事件库、宿主库和对应规划库。
- 核心仅落下创建事件后，宿主会从已保存的实际修订逐版更新核心草稿，将明确删除的全部材料保留为 `[]`，折叠后核实确认范围。提交或重发结果遵循下列规则。
  - 同一 `requestId` + 相同请求载荷：返回原回执（不重复调模型、不重复派发）。
  - 同一 `requestId` + 不同请求载荷：拒绝并返回 `409 REQUEST_COLLISION`。
  - 对已确认草稿换用新 `requestId` 再次 `confirm`、或提交旧版草稿：按协议过期拒绝并返回 `409 STALE_DRAFT`。
- 校验未通过或缺 `validation` 或 `validation.canConfirm !== true` 时，`confirm` 返回 `409 VALIDATION_REQUIRED`，零派发。
- `service.retryValidation(planId, {requestId, revision})` 对应 `POST /api/retryValidation`，请求体为 `{planId, meta:{requestId, revision}}`。仅在未确认且 `validation.status === "unavailable"` 时由用户点击，成功返回完整同版 Draft。仍不可用时保留草稿，可用新号再次点击。其他状态返回 `409 REPAIR_LIMIT_REACHED`，错版、缺版本、异步期间改稿或已确认返回 `409 STALE_DRAFT`。同号改版本返回 `409 REQUEST_COLLISION`。网络失败可重发原载荷取原回执，已改稿或确认也只返回原回执，绝不写回或自动重试。
- 草稿超时或模型服务不可用时，保留已落盘草稿并返回 `计划已保留，暂时没能核对交付内容`，允许重试或继续编辑；重开通过 `drafts()` 恢复，不自动反复调模型。
- 用户改口或发起新版 `revise` 后，迟到的旧版规划/补齐响应被丢弃（返回 `STALE_DRAFT`），绝不覆盖新稿。
- 同一份草稿同 `requestId` 重复确认返回原回执；换新 `requestId` 对已确认草稿确认返回 `STALE_DRAFT`（或已锁状态），永不二次启动。

---

## 四、调研判断、等待并行与系统撤回

### 调研证据来源和首评

- 只有已确认的 `human.choose` 决策节点且 `choices` 非空、`researchEvidenceNodeIds` 非空时启用。引用必须去重，指向同图已声明依赖链中用途为 `material` 的 AI 或已授权工具节点，不能自引、跨图或引用未完成结果。缺省、null 和空数组保持普通人工选择。禁止依据标题、选项文案或没有 decision 推断调研身份。来源字段本身不给予授权。
- 每项依据须来自该计划当前版本、当前轮次、已通过检查的产物。核对派发任务单、批准摘要、规划与宿主快照、调用号、产物字节。产物 SHA-256 取 UTF-8 正文，模型 `outputHash` 取 `JSON.stringify({text})`。通过规划器 `parseResearchMaterial(text)` 读取 `options, priorities, evidence`。格式错误为 `BAD_RESEARCH_MATERIAL`。证据 `source` 只能指向已确认材料中可唯一定位原文的非空 id 或 SHA-256，或同计划已获授权且可核实的上游工具原始结果 SHA-256。当前宿主仅开启 AI 调研材料，`verify.review` 是检查工具，不能作为原文。不得引用当前 AI 汇总本身。
- 服务端核对候选、指标、值、单位、口径和逐字连续摘录，拒绝歧义来源、缺失原文、摘要与正文不符、口径冲突及候选覆盖不足。解析时丢弃外部自报的 `verified, appliesToPlan`。仅在原文与该计划一致时由宿主标注。缺证或冲突在节点展示待补证状态，禁止自动推荐、回复、撤回或循环调用。
- `evidenceVersion` 由批准摘要、目标节点、来源版本、运行号、调用号与产物摘要确定。正式推进在 `waiting_external` 且无 decision 和 decisionRecord 时发起首评，核实前零可答卡。调用 `system.updateEvidence`，传核实过的 `expectedRevision, expectedPhase, decision`。首评无旧版本时不传旧问题或证据版本，后续同时检查 `expectedQuestionVersion, expectedEvidenceVersion`。并行材料完成时重读相关输入，核对依赖、来源、节点、偏好、权限、卡片与版本均未变化后才可用最新 revision 提交，相关信息变化则丢弃或重新评估。
- “有分歧才让我选”且各视角首选一致时应由系统记 `auto_resolved`，零询问，撰写一次。首选不同且无适用偏好只问一次。“无论推荐是否一致都由我亲自决定”对应 `requireUserDecision=true`，只出一张亲决卡，未答前零撰写。已有结构化问题后收敛，必须通过 `withdrawDecision` 资格核验，传原 `expectedEvidenceVersion`，使用实际候选、排序、符合条件信息与新证据，保留系统撤回归属。
- 固定第 3 轮核心在首评前保留来源和等待状态。旧版缺少来源投影和首评等待状态，宿主拦截无依据卡片并保留原事件。模型给出的 `metric` 必须在原文摘录中可核实，并与限制的 `field` 对应。英文标识不会自动转译，无法核实的比较返回 `MISSING_EVIDENCE`，保留节点等待补证。新材料的外部自动采集未接入。

### 原题事实与后续补证

- 调研产生真实待答卡后，宿主将本次已核实的候选、逐条事实和比较视角以只增方式存入 `simulation.db.question_facts`。键为工作区、计划、节点、题版和证据版，另绑定发题事件、节点版本、卡标识及版本、批准摘要与记录校验值。卡片生效与撤回仍由核心事件决定。旧卡无绑定记录时，仅当重新核对原始执行及产物得到完全相同的证据版，且能与原发题事件和视角逐项核对，才可恢复事实。
- 在评估器入参中，`previousQuestion.evidence` 是原题的 `EvidenceRecord[]`，`previousQuestion.priorities` 是原题的 `PriorityLens[]`，均与当前轮分离。禁止用新事实、排名或展示摘要倒填。无法核回返回 `ORIGINAL_EVIDENCE_UNAVAILABLE`。规划器第 3 轮使用这两项复核原题。宿主在提交前后独立复核候选、指标、单位、口径和原视角的标识、标签与描述。
- 服务端 `reviewResearchSupplement(planId, nodeId, {materialId, cardId, version, questionVersion, evidenceVersion})` 选取本计划已确认且正文与摘要相符的结构化材料。仅传已有标识，逐项核实该材料引用的原始报价。无客户端写接口，不自动采集外部资料。正式推进对新执行产物重新核验后同样核对原题。仅换版本、来源、展示说明、行序或摘要，返回 `UNCHANGED_FACTS`。候选、原题视角 ID 与标签、可核对指标、单位或口径不完整时拒绝，不得撤回或开始撰写。
- 仍有取舍时可升版出题。答复按当前卡、题版和证据版核实已采纳的材料及原发题事件，允许对经核实的新题正常作答。旧首评包即使仍可读，也不能再用于打开已消费的问题。系统先撤回时，仅匹配原卡号、卡版、题版、证据版的答复可收到撤回详情。错误证据版返回 `STALE_EVIDENCE_VERSION`。
- 首评的证据版取 `SHA256(JSON.stringify([approval.approved, node.id, sources]))`。每项为 `[sourceNodeId, version, runId, callId, artifactSha256]`，顺序与确认的 `researchEvidenceNodeIds` 一致。补证取 `SHA256(JSON.stringify([planId, nodeId, initialEvidenceVersion, material.id, material.sha256]))`，连续补证也引用首评证据版。两者均用 UTF-8 和小写十六进制，无前缀，无额外排序。
- 尚无可答题且处于首次缺证等待时，服务端可以用 `{materialId, revision}` 选取同计划的完整替代材料。原执行身份和候选仍须核实。已有卡时须提交其原标识和版本。两条路径均不允许客户端提供事实或核实标记。
- 每次服务端补证用 `simulation.db.comparison_jobs` 记录待核对的节点、目标证据版、材料引用和本次计算标识。用户先答时只保留本人答复，原评估迟到不采纳，基于新事实和本人选择再评，待核对期间暂停该节点下游。适用时沿用本人答复。条件失效或不能沿用时先要求重新核对。中断后先按下节核回同一次比较的回执。无可信回执时只能在本人确认旧调用已停并授权一次后续办。补证来源仍由服务端限定，未开放客户端提交新证据。
- 撰写仍调用 `execute(packet, directInputs, save)`。宿主保持原始直接依赖。规划器依据生效决定、已确认的物料及邻接执行记录生成 `researchDecisions[]`，包含节点、归属、版本、批准条件、选项、事实和所需引文。输出仍为 `{text}`。不可核回来源或检测到正文冲突分别为 `MISSING_EVIDENCE`、`RESEARCH_CONCLUSION_MISMATCH`，不能以失败调用当作成品。现有文本检查仍会放过部分矛盾、错单位及错归属，也会误拒部分带比较的说明，签收前须独立核对全文。

### 已确认的硬性要求

- 用户原目标和改稿文字原样传给规划器。明确且可验算的限制以 `hardConstraints` 进入草稿、确认输入、核心事件和视图。每条仅含 `id, field, operator, value, label`。label 应保留原话，field 与证据的 metric 相同，0 是有效门槛。“必须当天到账”对应 `到账天数 lte 0`，一般偏好不转成硬性限制。显式取消保留空数组，不能从旧目标恢复已撤回的要求。核对草稿 validation.message 和原文，校验未完成的冲突或不可验算条件以 `HARD_CONSTRAINT_REQUIRED` 阻止确认。
- 宿主从已确认核心视图映射 `{id,label,description:JSON.stringify(c),mustSatisfy:true,source:"plan"}`。同一规则逐候选检查来源、指标、数值、单位和口径，覆盖不足不得自动淘汰。仅 B 满足时保留核对依据并直接推荐 B。若全部不满足则保留 gap、候选及未满足条件，不自动推荐或撰写。
- 同一原文与运行版本产生的首评已写入事件后，后续补证不得让推进循环重新消费旧输入。证据更新或撤回须核对最新 decisionRecord、版本、适用范围和原用户选择。
- 多项硬性条件须全部保留。取消图表不构成撤销上限。规划器 5fdf31e59e7e 已核对连写条件、删图和明确撤销上限。仍有误判。取消月费下限或其他数值的限制可能误删现有上限。“月费200元以内”可能与万元报价直接比较。首评缺整项指标、模型在理由中颠倒比较方向也可能误荐。见 `TEST_PLAN_V1.md` 的 Q03、Q04。

### 有版本偏好决定提交

- 当活动 `decision` 卡片带有 `card.decision` 时：
  - `command` **严格保留 R4 合法键**：`{ type: 'decide', cardId: card.id, version: card.version, approve: true, note }`（拒绝/打回时 `approve: false, note, targets?`）。
  - `meta` **必须原样携带**：`{ revision: p.revision, requestId: crypto.randomUUID(), questionVersion: card.decision.questionVersion, evidenceVersion: card.decision.evidenceVersion }`。
  - 桌面自由回复将文本传入 `note`。具有来源映射的调研题在只收到“只要周五前能到账就选便宜的”等条件文本时返回 `409 CONDITION_REQUIRED`。当前仅能识别部分条件短语，不提供通用自然语言解析。HTTP 明确提供选项与 `meta.condition={id, label, field, operator, value}` 后，由核心核实条件，未满足返回 `409 CONDITION_UNMET` 并保留原题。
- 当活动 `decision` 卡片**不带** `card.decision`（普通 R4 卡片）：
  - 沿用 R4 规则，不要求 `meta.questionVersion` / `meta.evidenceVersion`，`note` 须精确匹配 `node.choices` 原文。
- 原子校验错误码：
  - 缺失偏好版本字段 → `409 DECISION_VERSION_REQUIRED`
  - 问题版本已过期 → `409 STALE_QUESTION_VERSION`
  - 证据版本已过期 → `409 STALE_EVIDENCE_VERSION`
  - 问题已被系统撤回 → `409 QUESTION_WITHDRAWN`（响应体包含 `withdrawal` 详情，页面展示撤回原因并允许用户发起纠正）
- 系统撤回约束：
  - 仅在证据适用于本次计划、主要选项已比较、原取舍确实消失且节点未标记 `requireUserDecision: true` 时触发。
  - 写入 `withdrawal`（`actor: 'system'`），移除活动待办与「等你选择」提示，恢复结论节点并刷新 `eta`。
  - 永不记为用户偏好、永不视为用户批准、永不扩大授权、永不替代签收。
  - 若用户回答与系统撤回并发发生，服务端按 `(planId, nodeId, cardId, questionVersion)` 单写者原子裁决，仅接受一次状态变更；回答先落盘则保留用户归属并结合新证据重算，撤回先落盘则拒收旧回答并返回撤回原因；两种顺序下结论均只启动一次，重启后不再弹出旧问题。
- **用户纠正决定（`POST /api/correctDecision`）**：
  - **适用范围**：仅用于已完成（`answered` / `auto_resolved`）或已被系统撤回（`withdrawn`）且 `decision.allowCorrection !== false` 的决策节点。禁止以过期活动卡片（`POST /api/decide` 旧 `cardId`/`version`）覆写决定，亦绝不把系统撤回记作用户确认或用户偏好。
  - **请求体**：
    ```json
    {
      "planId": "<planId>",
      "request": {
        "actor": "user",
        "command": {
          "type": "correctDecision",
          "nodeId": "n2",
          "questionVersion": 1,
          "evidenceVersion": "ev-2",
          "note": "我更看重服务响应，改选工具 B",
          "condition": { "id": "c1", "field": "days", "operator": "lte", "value": 1, "label": "次日内到账" }
        }
      },
      "meta": {
        "revision": 9,
        "requestId": "<uuid>"
      }
    }
    ```
    （`questionVersion`、`evidenceVersion`、`condition` 可在 `command` 中提供，若 `command` 未带则可由 `meta` 补传，服务端统一校验非空并下沉至核心 `command`；其余未声明键一律拒收 `BAD_DECISION`。）
  - **响应体**：标准写回执 `{ "requestId": "<uuid>", "planId": "<planId>", "revision": 10, "eventId": "<ulid>" }`。
  - **版本、幂等与错误码**：
    - `meta.revision !== current.revision` 或 `needsReview === true` → `409 STALE_REVISION`
    - 隔离历史计划 → `409 ISOLATED_PLAN`
    - 缺 `questionVersion` / `evidenceVersion` → `409 DECISION_VERSION_REQUIRED`
    - `questionVersion` 过期 → `409 STALE_QUESTION_VERSION`；`evidenceVersion` 过期（核对节点最新 `decision.evidenceVersion`，撤回后若已有新证据须按最新证据版本纠正）→ `409 STALE_EVIDENCE_VERSION`
    - `allowCorrection === false` → `409 FORBIDDEN`
    - 幂等：同 `requestId` + 同载荷返回原回执；同 `requestId` + 异载荷返回 `409 REQUEST_COLLISION`。
  - 桌面传用户预览时的 `meta.revision` 和 `meta.requestId`，宿主将原 revision 传给核心 `correctDecision.revision`。相同请求先回原回执，不再纠正。同一旧版的不同请求仅接受一次，过期须刷新后重新决定。条件包含 `id, field, operator, value, label`，只接受 `eq, lte, gte, in, not_in` 及相应类型。只有同一撤回卡、卡版本、问题版本且提交的是批准才会返回 `QUESTION_WITHDRAWN`。缺版本、问题已换版与卡错误分别报 `DECISION_VERSION_REQUIRED, STALE_QUESTION_VERSION, STALE_CARD`。
  - 固定第 3 轮核心在下游运行或未决时拒绝改判并保留原调用。用户输入在桌面保留，旧执行确实结束或按凭据恢复后，用户刷新并主动重提才重算。兼容早先已落盘的 recomputed 事件时需核实终态并归档，旧正文不能进入新版输出。重启可从规划库已落盘的终态补齐镜像，旧调用仍在运行或证据未知时继续冻结。登记明确失败应生成失败卡，不能自动重试或停留在 running。
  - **生效语义**：仅重开该决策节点下游受影响分支（共用材料与无关分支保持原版本不重做），写入 `decisionRecord = { actor: 'user', outcome: 'corrected', ... }` 与 `scope: 'plan', source: 'user_correction'` 偏好，并触发受影响下游重新派发一次。

---

## 五、签收与历史版本隔离

### 签收（沿用 R4 严格校验）

签收卡的 `card.manifest` 为 `Array<{ nodeId, runId, version, path, sha256 }>`。仅列出当前已通过检查的成品（`purpose === 'deliverable'`），素材（`material`）、检查日志（`check`）、导出副本（`export`）不自动进入清单。

```js
const previewed = card.manifest.filter((item) => seen.has(item))
const command = { type: 'decide', cardId: card.id, version: card.version, approve: true, previewed }
const receipt = await service.decide(p.id, { actor: 'user', command }, meta)
```

局部打回传 `approve: false`、非空 `note`、非空 `targets` 子集，不传 `previewed`；仅受影响成品及其直接检查节点重做，其余成品与检查保持原版本。新签收卡须重新逐件预览。

### 历史版本隔离

- 仅有可信来源且规则明确的既有事件才按历史规则重放，原事件、回执和签收次数不变；新草稿绝不因漏字段进入历史流程。
- 对第三轮两份误签库（`PREVIEW_MISMATCH` / `STALE_CARD`）或缺少版本标记且不同规则会改变签收结果的旧记录（`AMBIGUOUS_LEGACY_RULES`）：
  - `list()` 隔离受影响条目为 `isolated: true, readOnly: true, needsReview: true, isolationReason, signed: [], cards: []`，不抛出整表 409，同库其他计划正常读写。
  - 禁止猜测、静默补签、自动重派或直接改写原数据库。
  - 用户可查看 `verifiableHistory`，或通过 `plan(text, { requestId, fromPlanId: isolatedPlan.id, fromRevision: isolatedPlan.revision })` 复制可核实的目标与材料生成独立新草稿；历史资料不足时提示「历史资料不足，无法还原」。

---

## 六、恢复卡与可验证核回证据

`card.kind === 'recovery'` 表示待核对。`p.needsReview` 为真时允许处理恢复卡，仍禁用普通决定。宿主独占写锁隔离旧回执后用 `system/recover` 冻结旧轮次，不自动重派。

- `card.recovery` 保持 R4 结构：`{ action: 'manual', oldRunId, callId, runIds, stopSource: 'user' }`。
- `card.recoveryEvidence` 提供与同一计划可信事件流绑定的核对摘要：`{ planId, nodeId, version, revision, evidenceDigest, requiredRunIds, verifiedPrefix }`。
- `node.executions[].reconciliation` 保留 R4 全部字段并新增顺序与事件对应字段：
  - `planId`、`runId`、`version`、`callId`、`sha256`、`ok: false`
  - `eventId`、`reconcileRevision`、`reason`
  - `verifyEventId`、`verifyRevision`、`verifyReason`
  - `dispatchRevision`、`successorRunId`、`successorVersion`、`successorDispatchRevision`
  - `events`: 按 `revision` 严格递增排列的真实事件对应记录（`dispatch` → `reconcile` → `verify(ok=false)` → `successor dispatch`）。
- 强校验不变量（前后端一致执行）：
  1. `reconciliation.planId === p.id`，且 `dispatchRevision < reconcileRevision < verifyRevision < successorDispatchRevision`。
  2. `events` 中存在且唯一对应 `eventId`（`type='reconcile'`, 同 `nodeId/runId/version`, 同 `reason` 和 `sha256`）与 `verifyEventId`（`type='verify'`, `ok=false`, 同 `nodeId/runId/version`, `reason === verifyReason === output.check.reason`）。
  3. `runs[i].reason` 与 `executions[i].reason` 均非空且一致（`'interrupted' | 'budget'`），不能仅凭两个不同的事件编号或单一快照流版本推断先后顺序。
  4. 任一条件缺失、来源不一致、事件顺序无法核实或快照缺失时：页面显示「暂时无法确认上次执行状态」并禁用批准（仅允许刷新或查看记录），服务端返回 `409 REVIEW_REQUIRED`，核实批准前零新增执行。

```js
const r = card.recovery
const stoppedRunIds = r.runIds.filter((id) => checkedByUser.has(id))
const meta = {
  revision: p.revision,
  requestId: crypto.randomUUID(),
  confirmedStopped: true,
  oldRunId: r.oldRunId,
  stoppedRunIds,
  evidenceDigest: card.recoveryEvidence.evidenceDigest,
}
const request = { actor: 'user', command: { type: 'decide', cardId: card.id, version: card.version, approve: true } }
const receipt = await service.decide(p.id, request, meta)
```

---

### 恢复批准和预算

- 预览须含完整 `recoveryEvidence`。客户端原样提交已核对的 64 位十六进制 `meta.evidenceDigest`，缺失或变化一律拒绝并保持零派发。宿主只用同一组可信快照预检和提交，绝不代填摘要。事件适配逐条保留原记录，含 `at`、`actor`、完整 `command` 和已有 `recoverySnapshots`。视图保留 `runs[].start/end`，不补造缺失字段。
- 恢复请求先登记意图，核心批准事件成功后同一宿主事务保存逐轮核对记录和请求回执，推进前即持久化。失败无事件时清除未决意图。重启按原请求号回查真实事件，核对批准与停止清单、版本和摘要后才可继续尚未派发的 ready 节点。若已派发而状态未知，必须冻结，不能以同一批准重派。
- 重新派发前把批准事件中的规范快照与当前规划库及宿主快照逐项比对。仅调用号相同不足以通过。异常恢复卡的批准与取消均被拦截。已核回的旧产物只有在产物摘要、调用、命令和先后校验事件一致时才允许按新版本返工。已知失败在重开时恢复失败卡，未知调用保持未决。若 `verify.review` 已提交，但尚未写校验，须能从原任务单重新生成相同检查记录才可补写校验。
- `meta.budget` 省略 `tokens` 时，新计划使用默认 300000 Token 上限。显式 `tokens:null` 表示本人不设上限。模型不返回费用，`usd` 填数值时建稿、改稿和确认均拒绝，`usd:null` 仍合法。规划和修复草稿的调用不计入此上限。
- `budget` 卡仅在用户明确选定追加额度或轮数后允许批准。通过 `POST /api/decide` 使用 `command={type:"decide",cardId,version,approve:true,extend:{tokens:500}}`。可选正数维度为 `tokens, usd, activeMinutes`，轮数用正整数 `extraRounds`。服务端没有默认追加值，非预算卡拒绝此类字段。用户明确拒绝时按核心协议取消。追加不等于批准重试，恢复活动后先核回已完成的可信旧结果，仍未决时需另行核实恢复卡。第 3 轮桌面实测未出现追加额度、轮数或失败重试控件。本次扩额、拒绝和失败重试由 HTTP 入口核验。

## 七、最小实际 JSON 样例（【模拟】）

以下样例均为【模拟】数据，展示宿主对外实际返回的最小结构（省略认证头与非关键重复文本）。

### 7.1 Draft（新草稿校验通过 & 待澄清两例）

```json
{
  "id": "8a4f2d10-3b1c-4a6e-9d21-1c8e7f2a0001",
  "revision": 2,
  "origin": "revise",
  "ruleVersion": "hive-v1",
  "name": "【模拟】收款工具调研",
  "goal": "【模拟】调研三款收款工具，对比表和一页建议都要交付",
  "success": "交付选型建议与对比表两件成品并逐件预览签收",
  "minutes": 25,
  "mode": "delivery",
  "limitation": "仅【模拟】文本分析，不访问外部网络或提交商家申请",
  "startAt": "2026-12-22",
  "endAt": "2026-12-24",
  "deadline": "2026-12-25",
  "budget": { "tokens": 20000, "usd": null, "activeMinutes": 60 },
  "authorization": {
    "capabilities": ["ai.compose", "human.choose", "human.signoff", "verify.review"],
    "denyToolTags": ["external_write", "purchase"],
    "scope": "simulation"
  },
  "deliverables": [
    { "nodeId": "n2", "title": "三款工具对比表", "purpose": "deliverable", "kind": "ai", "capability": "ai.compose" },
    { "nodeId": "n4", "title": "一页选型建议", "purpose": "deliverable", "kind": "ai", "capability": "ai.compose" }
  ],
  "materials": [
    { "id": "mat_1", "name": "供应商报价汇总_模拟.xlsx", "size": "42 KB", "kind": "表格", "source": "local_mock" }
  ],
  "planningCalls": 2,
  "executionCount": 0,
  "validation": {
    "status": "valid",
    "repairCount": 0,
    "message": "校验通过，已锁定 2 件成品与授权范围，可确认并开始",
    "canConfirm": true
  },
  "policies": ["探索", "交付", "反馈"],
  "nodes": [
    { "id": "n1", "title": "核对报价出处", "kind": "ai", "executor": "ai", "capability": "ai.compose", "purpose": "material", "dependsOn": [], "policy": "探索", "why": "统一口径", "gate": "来源可核查", "minutes": 5, "choices": [], "seconds": 0, "modelTier": "cheap", "status": "planned", "type": "ai" },
    { "id": "n2", "title": "三款工具对比表", "kind": "ai", "executor": "ai", "capability": "ai.compose", "purpose": "deliverable", "dependsOn": ["n1"], "policy": "交付", "why": "形成客观对比", "gate": "字段齐全", "minutes": 8, "choices": [], "seconds": 0, "modelTier": "medium", "status": "planned", "type": "ai" },
    { "id": "n3", "title": "确定推荐", "kind": "decision", "executor": "user", "capability": "human.choose", "dependsOn": ["n1"], "policy": "反馈", "why": "存在取舍时由本人判断", "gate": "明确偏好", "minutes": 2, "choices": ["每月省 200 元", "提前一天到账"], "seconds": 0, "modelTier": "cheap", "status": "planned", "type": "decision" },
    { "id": "n4", "title": "一页选型建议", "kind": "ai", "executor": "ai", "capability": "ai.compose", "purpose": "deliverable", "dependsOn": ["n2", "n3"], "policy": "交付", "why": "输出最终建议", "gate": "本人预览签收", "minutes": 10, "choices": [], "seconds": 0, "modelTier": "medium", "status": "planned", "type": "ai" }
  ],
  "sourceGoal": "【模拟】调研三款收款工具，给我一页建议",
  "feedback": "对比表也要交付",
  "planningCall": { "id": "call-plan-2", "kind": "plan", "tier": "medium", "startedAt": "2026-12-22T02:00:00.000Z", "finishedAt": "2026-12-22T02:00:01.000Z", "inputHash": "...", "outputHash": "..." }
}
```

补齐后仍有交付歧义时 `validation`（`canConfirm: false`，禁止确认）：

```json
{
  "status": "needs_clarification",
  "repairCount": 1,
  "message": "交付范围仍有两种解释，请确认后再开始",
  "question": "本次最终需要签收交付哪些文件？",
  "choices": ["仅交付一页选型建议（对比表作依据）", "同时交付选型建议与三款工具对比表"],
  "missing": [{ "nodeId": "n2", "field": "purpose", "reason": "需明确成品或素材" }],
  "canConfirm": false
}
```

### 7.2 Plan（含等待并行、有版本决策证据与系统撤回）

```json
{
  "id": "8a4f2d10-3b1c-4a6e-9d21-1c8e7f2a0001",
  "name": "【模拟】收款工具调研",
  "stage": "active",
  "revision": 7,
  "origin": "new",
  "ruleVersion": "hive-v1",
  "summary": "等你选择 · 正在核对报价",
  "startAt": "2026-12-22",
  "endAt": "2026-12-24",
  "deadline": "2026-12-25",
  "deadlineAtRisk": false,
  "eta": "待选择后更新",
  "waitMinutes": 5,
  "readOnly": false,
  "isolated": false,
  "planningCalls": 1,
  "executionCount": 2,
  "cards": [
    {
      "id": "8a4f2d10-3b1c-4a6e-9d21-1c8e7f2a0001:2",
      "version": 2,
      "kind": "decision",
      "nodeId": "n3",
      "targets": ["n1"],
      "decision": {
        "questionVersion": 1,
        "evidenceVersion": "ev-1",
        "prompt": "A 每月省 200 元，B 早一天到账。你更看重哪一项？",
        "recommendation": "如果晚一天不影响周转，建议选 A。",
        "hint": "仅记录本次计划内有效的偏好",
        "scope": "plan",
        "allowFreeReply": true,
        "allowCorrection": true,
        "options": [
          { "id": "cost", "label": "每月省 200 元", "note": "每月省 200 元" },
          { "id": "speed", "label": "提前一天到账", "note": "提前一天到账" }
        ],
        "basis": {
          "summary": "费用优先选 A，速度优先选 B。",
          "columns": ["工具", "月费", "到账时间"],
          "rows": [["工具 A", "100 元", "T+1"], ["工具 B", "300 元", "T+0"]],
          "sources": ["【模拟】三款工具报价汇总 v1"],
          "gap": null,
          "conflict": null
        }
      }
    }
  ],
  "withdrawals": [
    {
      "nodeId": "n3",
      "questionVersion": 1,
      "originalQuestion": "A 每月省 200 元，B 早一天到账。你更看重哪一项？",
      "reason": "已核实 A 在本次交易条件下也能当天到账，每月还省 200 元，费用与速度优先均指向 A。",
      "evidenceVersion": "ev-2",
      "basis": { "summary": "A 费用更低且同为当天到账。", "columns": ["工具", "月费", "到账时间"], "rows": [["工具 A", "100 元", "T+0"], ["工具 B", "300 元", "T+0"]], "sources": ["【模拟】最新条款核对记录 v2"] },
      "at": "2026-12-22T02:15:00.000Z",
      "actor": "system"
    }
  ],
  "logs": [
    { "at": "2026-12-22T02:15:00.000Z", "kind": "system_withdrawn", "nodeId": "n3", "message": "系统撤回第 1 版偏好问题并恢复撰写" }
  ]
}
```

### 7.3 核回证据 `executions[].reconciliation` 与隔离历史条目

```json
{
  "planId": "3d2b9a10-0000-4000-8000-000000000001",
  "eventId": "01MAEJPJ3SGT33ADKE1C2SD64X",
  "runId": "01MAEJPGVF6FS9RGVGW107T6N3",
  "version": 1,
  "callId": "call-a-1",
  "sha256": "a1b2c3d4e5f60000000000000000000000000000000000000000000000000000",
  "verifyEventId": "01MAEJPJ3VA12JXTMTCZNCBX1G",
  "ok": false,
  "dispatchRevision": 3,
  "reconcileRevision": 5,
  "verifyRevision": 6,
  "successorRunId": "01MAEJPJ3YXE5AC2XC77HRWBW0",
  "successorVersion": 2,
  "successorDispatchRevision": 7,
  "reason": "【模拟】核对原稿",
  "verifyReason": "【模拟】未通过，返工",
  "events": [
    { "revision": 3, "eventId": "01MAEJPGVF6FS9RGVGW107T6N3", "type": "dispatch", "nodeId": "n1", "runId": "01MAEJPGVF6FS9RGVGW107T6N3", "version": 1 },
    { "revision": 5, "eventId": "01MAEJPJ3SGT33ADKE1C2SD64X", "type": "reconcile", "nodeId": "n1", "runId": "01MAEJPGVF6FS9RGVGW107T6N3", "version": 1, "reason": "【模拟】核对原稿", "sha256": "a1b2c3d4e5f60000000000000000000000000000000000000000000000000000" },
    { "revision": 6, "eventId": "01MAEJPJ3VA12JXTMTCZNCBX1G", "type": "verify", "nodeId": "n1", "runId": "01MAEJPGVF6FS9RGVGW107T6N3", "version": 1, "ok": false, "reason": "【模拟】未通过，返工" },
    { "revision": 7, "eventId": "01MAEJPJ3YXE5AC2XC77HRWBW0", "type": "dispatch", "nodeId": "n1", "runId": "01MAEJPJ3YXE5AC2XC77HRWBW0", "version": 2 }
  ]
}
```

隔离历史条目（第三轮误签样本示例，不抛整表 409，原库零改动）：

```json
{
  "id": "p",
  "name": "【模拟】R3无用途旁支",
  "goal": "【模拟】两稿加旁支参考",
  "stage": "isolated",
  "revision": 13,
  "origin": "history",
  "ruleVersion": "unknown",
  "readOnly": true,
  "isolated": true,
  "needsReview": true,
  "isolationReason": "PREVIEW_MISMATCH",
  "summary": "历史记录规则不兼容或存在误签，已只读隔离",
  "signed": [],
  "cards": [],
  "verifiableHistory": {
    "eventCount": 13,
    "errorCode": "PREVIEW_MISMATCH",
    "materials": [],
    "canReplanCopy": true,
    "rawEventsSha256": "..."
  },
  "progress": "历史记录异常已隔离（只读）"
}
```

---

## 八、宿主与跨模块接线说明

- 宿主用 `planner(model, ['human.signoff', 'verify.review'], { file, progress })`，每份草稿分配独立 SQLite 文件，由 `simulation.db` 的 `handles` 表持久化 `planId → fileKey` 映射。
- 只允许执行核心当前已批准的 `ai.compose` 与已注册检查工具 `verify.review`，调用 `p.execute(packet, inputs, save)` 与 `p.recover(packet, approval, snapshot)`。
- 核心事件流 `revision`、草稿 `revision`、节点 `version`、问题 `questionVersion` 与 `runId` 严格分离。
- 服务保留 `propose(planId, { actor: 'user', command: { type: 'propose', revision, reason, changes } }, meta)`（仅支持未开始文本节点）与 `done(planId, { actor: 'user', command: { type: 'done', nodeId, version, note } }, meta)`（`human.choose` 空选项时本人补材料）。
- 跨组统一接口决定（三组修订对齐，宿主不人为补写规划器丢掉的字段，不省略可信快照）：
  1. **`hive-planner` → `hive-progress`（`toProgress(draft)`）**：
     - `toProgress(draft)` 必须完整输出 `hive-v1` `PlanInput`：`ruleVersion: 'hive-v1'`、`origin`、`draftId`、`draftRevision`、`deliverables`、`authorization`（统一字段 `{ capabilities, denyToolTags, scope, allowExternalActions, allowPurchase }`）、`validation`（非通过状态不得被覆写为 `valid`）、`materials`、`fromPlanId`/`fromRevision`/`fromSummary`（统一 `decisions` 与 `inheritedApproval: false`）、`startAt`/`endAt`/`deadline`、`budget`（允许 `usd: null`）、`planningCalls`。宿主 `boundary.ts` 严格校验 `toProgress(draft)` 完整性，缺失直接拒绝，不静默补字段掩盖。
     - `evaluateJudgment(bundle)` 为纯可核验比较计算接口，返回与核心兼容的 `profiles`/`ranks`，**不在规划器侧另开问题状态机或启动结论**。宿主在调用前锁定 `(revision, cardVersion, questionVersion, evidenceVersion)`，异步返回后若版本已变化则丢弃过期结果。
     - `plan()`/`revise()` 与 `confirm()` 统一支持 `requestId` 幂等与 `REQUEST_COLLISION`。
  2. **`hive-progress`（唯一持久化真相与可信恢复快照）**：
     - `progress_events` 是正式执行的唯一决策、偏好、撤回与调度依据。正式宿主初始化 `Progress` 时开启 `requireRecoverySnapshots: true`。
     - `Progress.apply(planId, requestId, request, context?)` 第四参接收宿主可信上下文 `context?: { recoverySnapshots?: RecoverySnapshot[] }`（仅由宿主从已核验 `planner-<key>.db` 采集，**同一组快照同时用于 `auditRecovery` 核验与 `apply` 提交**；审批时核对用户预览时的 `evidenceDigest`，变更即拒绝，绝不重算覆盖用户所见摘要；核心在事件信封持久化规范化快照供重放，**不将快照写入 `command`、客户端响应或请求去重键**；严禁客户端自报 `recoverySnapshots` 或为过测省略快照）。
     - `reconciliation` 同时支持 `interrupted` 与 `budget` 前序核回，仍严格校验所有核回凭据、顺序与后续预算约束。
     - `updateEvidence` 提交 `expectedRevision`、`expectedQuestionVersion`、`expectedEvidenceVersion`、`expectedPhase` 乐观并发条件；`withdrawDecision` 必须携带同证据版本的 `decision`（含完整 `profiles` 与 `options[].ranks`）并保留 `cardVersion`；`correctDecision` 以节点最新 `decision.evidenceVersion` 为准。
     - `trustedRuleVersion` 仅由可信旧库记录传给 `inspect`/`replay`，绝不从客户端或模型推定；`budget.usd: null` 合法放行；`rejectForgedSource` 拒绝任何非 `'hive-v1'` 的客户端显式 `ruleVersion`。
  3. **`hive-timeline`（桌面正式 5 文件 + `index.html`）**：
     - 宿主静态白名单提供 5 文件 + CSP 兼容 `web/index.html`（外链 `/client.js`，严格 `script-src 'self'` 无 `unsafe-inline`），`sources.json` 同时记录桌面 5 文件与上游 `packages/desktop/index.html`。
     - 桌面按结构化路由/属性处理含冒号的真实 `card.id`（`<planId>:<seq>`）与隐式终态签收卡；按 `withdrawal` 与 `decisionRecord.actor === 'system'` 区分系统撤回/系统推荐与本人决定；以 `Boolean(service?.correctDecision)` 接入原节点 `POST /api/correctDecision` 纠正入口。
