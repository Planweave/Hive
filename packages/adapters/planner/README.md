# Hive 规划与文本节点执行

基线 `7f1fd4999bab17259de45c5b60c475d13bf67a8e`。模块在 `packages/adapters/planner`。
Hive v1 运行时文件清单（引用方请一并打包并保留相对位置）：`planner.ts`、`types.ts`、`judgment.ts`、`packet.ts`、`ledger.ts`、`model.ts`、`SKILL.md` 和 `hermes.py`。使用 Node 22.22+（兼容 Node 24）、pnpm 10.34.3、Python 3.13（`.venv/bin/python`）和 Hermes Agent 0.19.0。历史源码摘要见 `evidence/sources.sha256`、`evidence/round3/`；Hive v1 首轮证据见 `evidence/v1/`；Hive v1 返工一轮源码摘要、前后复现对照、同版核心联调与测试报告见 `evidence/v1-rework1/`。

## 试用版接线

当前运行副本为工作区根目录下的 `dist/hive-trial/planner-v2a`。在规划器模块目录运行 `shasum -a 256 -c evidence/hive-trial/sources.sha256`。可查看[本版用例与证据](evidence/hive-trial/TEST-REPORT.md)和[检查接口](../../../dist/hive-trial/contract.md)。

- 宿主在建稿时将全局值或单计划覆盖传给 `plan(goal, { autoCorrectionLimit })`，省略取 1，0 表示禁用自动纠错。仅调整设置使用 `revise("", { requestId, autoCorrectionLimit })`，不再调用模型，保留原内容与校验结果并升版。确认后由核心管理次数、分叉、权限和预算。
- 执行使用核心当前的 `packet` 和实际生效的直接输入。普通创作无需调研选项。需要比较的计划只取当前有效的 `researchEvidenceNodeIds`，更新原题时由宿主提供已核实的 `previousQuestion.evidence` 和 `previousQuestion.priorities`。缺证不可推测原题取舍已消失。
- AI 成品的 `ready` 仅表示已有可核回的模型产物。宿主提交当前产物后，在 `submitted` 阶段按本轮 `{ nodeId, runId, version }` 调用 `reviewOutput`。保留完整的 `show` 和 `events`。检查按计划库与运行持久化，收据和中断结果均不会再次调用模型。仅在提出修正或需要人工时传递 `verify.correction`。
- `pass` 提交核验通过，签收仍交本人。`correct` 提交失败并附 `{ nodeId: sourceNodeId, instruction, evidence }`。`needs_human` 必须附 `{ needsHuman: true, help, evidence }`，来源为空时不传 nodeId。`STALE_REVIEW` 不得应用到新版本。检查实际用量连同当轮尚未计入的执行用量由宿主在 verify 一次入账。
- 引用、版本、可核实数值和有效决定属于结构校验。正文语义由独立检查轮判断，不要求固定句式，模型可能漏判。没有可信原文、检查超出上下文上限、超时或格式不可信时交给用户。恢复沿用原核回流程，禁止用分叉代替恢复。

## Hive v1 规划器第 3 轮接线（历史）

当轮冻结版为 `dist/round3/planner.r3-compose-5fdf31e59e7e`。在模块根目录执行 `(cd dist/round3/planner.r3-compose-5fdf31e59e7e && shasum -a 256 -c ../../../evidence/v1-rework3-compose/sources.sha256)`。见[第 3 轮报告及离线复跑](evidence/v1-rework3-compose/TEST-REPORT.md)、[定向返工对照](evidence/v1-rework3/TEST-REPORT.md)、[原题和补证样例](evidence/v1-rework3/samples/Q08.json)及[撰写请求和响应](evidence/v1-rework3-compose/samples/writing.json)。所有业务输入均为【模拟】。旧测试与当前安全条件的差异按原编号单列。

- 同版重试会检查在途改稿与其他进程的重试。已占用的请求在进程退出且结果未知时不能直接重调。已提交的同号请求优先返回对应回执。保留当前规划库的 `execution_bindings`、`draft_attempts` 及调用记录。核回时传入完整核心事件，尤其保留可信信封的 `recoverySnapshots` 与运行开始和结束时间。
- 同一前置之后并列的明确成品可共同签收。需要增删步骤的建议必须展示并重新确认。核对每项硬性要求，撤销的是图表时不撤销数据门槛，明确撤销门槛时保留空数组。仅凭 ID 或无效摘要不能转移核实状态，显式只给未核实引用时不借原件正文。
- 评估保持显式输入。撤回需 `previousQuestion.evidence` 提供原题已核实事实，可同时提供 `previousQuestion.priorities` 的比较视角。只有实际变化足以解释取舍消失才可撤回。缺少证据、视角或口径时保留原题。
- 撰写仍用 `execute(packet, directInputs, save)` 及 `{text}`。按核心直接依赖传入原始回答及原始产物，不添加旁支或改写答案。由 `ProgressSource.show` 提供完整当前投影，按获批来源节点顺序和真实执行回执核对首评。补证始终按本次首评版、计划、节点与获批补证文件的原始字节核对。只有生效决定下的原文可进入 `researchDecisions`。缺少可核实来源时以 `MISSING_EVIDENCE` 阻止调用。
- 调研成品模型须按要求原样呈现 `requiredLines`，另用正文说明本次选择及一项确有原文的指标值与单位。缺项、可识别的反向推荐、错误署名或数值冲突触发 `RESEARCH_CONCLUSION_MISMATCH`，无可签收正文。此检查覆盖明确表述，仍需宿主核验实际正文、版本和签收。禁止自动循环。

## Hive v1 规划器第 2 轮接线（历史）

当轮八件套为 `dist/round3/planner.r2-final-5f0c4e1ea9f9`，在模块根目录用 `shasum -a 256 -c evidence/v1-rework2-final/sources.sha256` 校验。[本轮结果与离线复跑](evidence/v1-rework2-final/TEST-REPORT.md)串联[原 18 项复审记录](evidence/v1-rework2/TEST-REPORT.md)、[固定第 3 轮核心联调](evidence/v1-rework2-core3/TEST-REPORT.md)和[硬性要求前后对照](evidence/v1-rework2-q03/TEST-REPORT.md)。[四组草稿](evidence/v1-rework2/contract/pairs.json)、[三组调研](evidence/v1-rework2/research/pairs.json)与[九组硬性要求](evidence/v1-rework2-final/pairs.json)均为在本轮最终代码上离线复验的只读【模拟】样例。

- **草稿。** 宿主按计划隔离 SQLite 文件。新请求使用非空 `requestId`。同号同载荷在调用模型前占用一次，异载荷报 `REQUEST_COLLISION`。同号重发按原回执返回，不应将历史回执写回最新状态。主动重试调用 `p.retryValidation({ requestId, revision })`。仅未确认且 `unavailable` 的同版草稿允许重试，仍超时时下次手动点击使用新号。只有传输结果未知时复用原号。其他校验状态报 `REPAIR_LIMIT_REACHED`，版本不符或已确认报 `STALE_DRAFT`。同版重试仍在途时，另用新号会报 `REQUEST_IN_PROGRESS`。
- **来源和授权。** 重拟省略材料时仅带入明确核实的来源材料。显式数组是完整清单，空数组表示清空。宿主提供可信来源，客户端同名、未核实标记或替换正文不能提升可信度。当前正文仅保留在实际草稿、幂等回执和必要的计划输入。摘要及规划、改稿、补齐提示不包含材料正文。既往决定在 `priorDecisions` 和核心 `fromSummary` 中标为 `needs_review`。局部预算逐维合并。仅可信调用者明确批准时才可使用 `allowBudgetIncrease`、`allowRedlineRelax` 或 `allowScopeExpansion`，不得让模型或客户端直接控制。规划器始终禁用购买和外写，确认时核对原始授权与清单，核心按批准卡锁定。
- **材料核实。** 宿主从原计划核实来源，禁止透传客户端自报的 `verified`。仅文件名不能继承核实，摘要须唯一且同名，显式 id、摘要、来源、名称及正文不得冲突。新稿明确标注未核实时禁止从已核实历史补回正文。修改时只沿用当前稿材料，已删除的来源不会从历史摘要恢复。
- **硬性要求。** 在确认页展示草稿 `hardConstraints` 与 `validation.message`。例如 `{"id":"hc-arrival-days","field":"到账天数","operator":"lte","value":0,"label":"必须当天到账"}` 中的 label 逐字取自目标或明确改稿。规划器只启用可核实的数值条件。明确但无法量化或冲突的要求保留原话并要求澄清，普通偏好不会淘汰候选。缺省表示没有登记，明确撤回使用空数组。宿主用 `toProgress` 原样登记，按批准稿和核心视图核对一致后，给 `evaluateJudgment` 的每项传入 `{id:c.id,label:c.label,description:JSON.stringify(c),mustSatisfy:true,source:'plan'}`。证据需按候选和指标绑定同口径、已核实且适用的原文数值，无匹配或缺证时不可推荐或撰写。
- **调研入口。** 先检查确认后的 `human.choose` 节点有非空 `choices`、`kind=decision` 和非空 `researchEvidenceNodeIds`。引用须是同计划依赖链上的 AI 或工具素材。空值、空数组、无该字段仍走普通选择。不得用标题或 `requireUserDecision` 推断是否调研。亲决时，证据齐备后即使推荐收敛也要问本人。
- **核实证据。** 仅被引用的 AI 素材向模型提供必要的已确认原文或已核实上游工具输出。读取 `ready.artifact.text` 后调用 `parseResearchMaterial(text)`，得到 `options`、`priorities`、`evidence`，结构异常抛 `BAD_RESEARCH_MATERIAL`。解析会剥离模型自报的核实状态。宿主按原材料 ID 或可唯一解析的原文 SHA-256、当前版本、实际执行和检查结果核对每条摘录、候选、指标、数值及口径，再填写 `verified`、`appliesToPlan`。汇总文本本身不构成可信来源。证据不足时继续补证。
- **决策。** `p.evaluateJudgment(bundle)` 只用显式传入的计划、节点、当前证据、偏好和上次问题，返回可供核心验算的 `outcome.coreDecision`。仅记录模型调用。宿主持有决策状态，以核心版本前置条件执行 `updateEvidence` 或 `withdrawDecision`。规划器保留的独立问题表只供独立使用。自动推荐如需支持纠正，先显式 `recordAutoResolution` 或在 `claimConclusionStart` 传入问题与证据版本。纠正时两版本必填，重放启动回执不会再次取得启动许可。
- **恢复。** `ProgressSource` 传入同计划完整 `events`，保留 `at`、`actor`、`id`、`planId`、`revision` 和原命令。正式路径保留核心投影中的 `recoveryAttestations`。前缀、快照、调用、事件或逐轮停机授权无法核实即冻结。核心承担恢复批准与摘要验算，宿主另核验执行镜像、原文字节和授权范围。

## Hive v1 宿主接口与增量说明（向后兼容 R4）

- **草稿来源、规则版本与 `toProgress` 完整保真**：
  - `p.plan(goal, planOptions?)` 与 `p.revise(feedback, reviseOptions?)` 持久化服务端认定的 `origin`（`new` / `revise` / `replan`）、`ruleVersion: 'hive-v1'`、`fromPlanId`、`fromRevision`、`fromSummary`（同时兼容 `priorDecisions` 与 `decisions`，`inheritedApproval: false`，既往决定一律标记 `status: 'needs_review'`）、`budget`（各维度允许 `null`，确认前与 `toProgress` 中规范化）、`authorization`（含 `allowExternalActions` / `allowPurchase`）、`deliverables`、`materials`、`planningCalls`、`executionCount` 和 `validation`。拒绝客户端或模型伪造 `origin` / `ruleVersion`（`FORBIDDEN_SOURCE`）。
  - 复制重拟传入显式 `materials`（含空数组 `[]`）时按权威列表处理并按 `id+sha256`、单独的 `id` 或 `sha256`、二者均无时的名称去重，绝不从 `fromSummary.materials` 回填；源计划可核实材料只读保留在 `fromSummary.materials`。
  - `toProgress(draft)` 完整输出 `hive-v1` `CorePlanInput`（保留 `ruleVersion`、`origin`、`draftId`、`draftRevision`、`deliverables`、`authorization`、`validation` 含不可确认状态、规范化 `budget`、`materials`、`fromSummary`、`planningCalls` 及节点级 `reusable` / `optionExclusive` / `exclusiveForOptionId` / `exclusiveDecisionNodeId` / `requiresExplicitAuthorization` / `requireUserDecision`），确保无效草稿在核心同样被 `VALIDATION_REQUIRED` 阻断、零执行。
- **确认前校验、有限一次补齐与 `requestId` 幂等（P01–P04）**：
  - 全部漏填用途与部分漏填用途进入同一校验与至多一次补齐流程，绝不切换到历史流程。`normalize(value, enabled, { origin: 'legacy_event' })` 仅限可信历史事件重放显式调用。
  - `p.plan`、`p.revise`、`p.retryValidation`、`p.confirm` 均支持 `requestId` 持久化幂等：同 `requestId` 同载荷回读原草稿/原回执（含重启），异载荷报 `REQUEST_COLLISION`；对已确认草稿换用新 `requestId` 再次 `confirm` 报 `STALE_DRAFT`（未传 `requestId` 时保留 R3/R4 跨连接幂等）。
- **纯计算调研判断与保留的独立问题 API（Q01–Q10）**：
  - `await p.evaluateJudgment(bundle, tier?)`（或 `evaluateResearch(model, bundle, tier?)`）为**纯可核验计算接口**，不另开规划器侧问题也不启动结论；在硬约束/已知偏好过滤后若剩余候选在不同视角下首选仍分歧则必须返回 `ask_preference`（绝不吞掉取舍）；原生输出与核心兼容的完整 `profiles`、`options[].ranks`、`evidenceVersion` 与 `coreDecision`，供核心 `progress_events`（`updateEvidence` / `withdrawDecision` / `schedule`）作为唯一决策与调度真相。
  - 保留的独立问题 API（`p.openQuestion`、`p.answerQuestion`、`p.withdrawQuestion`、`p.claimConclusionStart`、`p.correctDecision`、`p.questionState`、`p.questionHistory`、`p.preferences`）均在 SQLite 事务内持久化：迟到 `openQuestion` 不可覆盖已答/已撤回/已启动状态；无偏好节点（Q01/Q03）`claimConclusionStart` 亦通过 `conclusion_starts` 表跨重启仅启动一次；`correctDecision` 校验状态、版本与 `allowCorrection`，将记录挂在 `nodeId` 下并解锁单次重算启动，全量支持 `requestId` 幂等与重启回查。
- **核回顺序证明与可信快照恢复配合（R01–R03）**：
  - `verifyEventStream`、`buildReconciliationProof`、`validateReconciliationProof` 与 `p.reconciliation(nodeId, runId)` 严格校验同一 `planId`、连续 `1..N` `revision`、全字段事件身份（`actor`/`nodeId`/`runId`/`version`/`reason`/`sha256`）及 `dispatch < reconcile < verify < successor`，支持 `interrupted` 与 `budget` 两类核回。
  - `p.reviewInterrupted(nodeId)` 拒绝缺 `end`/缺 `reason`/未知 `reason`/未核验 `submit` 的前序轮次（`PREFIX_UNVERIFIED`）；`p.retireInterrupted` 逐轮绑定事件流中断事件与对应独立恢复批准卡；`p.recoverySnapshots(nodeId)` 与 `toRecoverySnapshot(snap)` 输出与核心 `Progress.auditRecovery` / `Progress.apply(..., { recoverySnapshots })` 同源的可信恢复快照。

### Hive v1 返工一轮复现命令

```sh
pnpm exec tsc -p packages/adapters/planner
pnpm exec vitest run packages/adapters/planner --reporter=verbose
cd packages/adapters/planner
build=$(sh rebuild.sh) || exit 1
node --experimental-strip-types v1-rework1-repro.mjs after "$build/out/progress/index.js" evidence/v1-rework1/after-repro-rework1.jsonl
node --experimental-strip-types purpose-check.mjs "$build/out/progress/index.js"
node --experimental-strip-types mode-check.mjs "$build/out/progress/index.js"
node --experimental-strip-types integration.mjs "$build/out/progress/index.js"
node --experimental-strip-types v1-core-integration.mjs "$build/out/progress/index.js" evidence/v1-rework1/core-integration.jsonl
node --experimental-strip-types v1-live.mjs "$build/out/progress/index.js" evidence/v1-rework1/live-hermes.jsonl
```

## 服务接线

```ts
import { planner, toProgress } from './planner.ts'
import { hermes } from './model.ts'

// progress 是宿主持有的 Progress 实例。file 为宿主分配的单计划 SQLite 文件。
const p = planner(hermes(), [], { file, progress })
const draft = await p.plan(goal)
// 需要重拆时用 await p.revise(feedback)，将最新版本交给 toProgress 和 G0。
const plan = toProgress(draft)
// 宿主将 plan 交给核心 create 或 redraft，用户批准展示的版本后记录两端确认。
const approval = p.confirm(draft)
// 核心批准 G0、执行 dispatch 后再取任务单。
const packet = progress.packet(plan.id, nodeId)
if (!packet) throw Error('未授权')
const ready = await p.execute(packet, inputs, save)
const checked = p.recover(packet, approval, ready)
// 宿主按原 runId 提交 checked.action === 'review' 的产物，另做检查及本人签收。
p.close()
```

- 输入完全来自可信核心。禁止把请求体当作 progress。必须将同一计划的所有实例指向同一文件，保存计划 ID 到路径的绑定。未提供 options 时仅内存规划，不能执行。不要通过注入草稿构造实例。草稿版本 revision、核心事件序号和节点 version 独立。confirm 以最新完整 JSON 比较并持久保存首次回执，保留 JSON 键序。重开同文件用 p.current() 取得 draft 和 approval。确认后不可重拆，改向走核心批准的新任务单。
- 仅允许当前 active 计划、running 节点、ai.compose、有效 approvalCardId、runId 和 inputDigest。输入为直接上游 ID 到文本的对象，无依赖用 {}。来自本人答复时逐字匹配，来自单一文本产物时校验 UTF-8 SHA256。多产物、同时提供答复与文件、contextFiles 和中途 checkpoint 均拒绝。返工取新指令、反馈和档位，不自动附加旧稿。快照保存核心任务单、关联哈希、调用和产物，含业务材料，由宿主保护数据目录。三档默认共用原型模型 gpt-6.2-sol，可用 hermes({cheap,medium,strong}, pythonPath) 覆盖。未接通报错，费用未知为 null。
- save 是可选异步宿主镜像，规划库先落盘。首次镜像失败时未调用模型，释放占位。末次镜像失败抛错，本地保留 ready，只能核对，不可自动重跑。服务可在 save 内调用 p.recover。旧 execute(nodeId,...) 和静态 recover 已移除，未绑定批准凭据的旧证据只可离线阅读。
- 重启先隔离旧进程，再由核心 recover。用 `const s = p.snapshot(runId)` 获取本地最新记录。若存在，用 `p.recover(s.packet, approval, s)` 核验。manual 或缺记录时由本人核对，禁止自动重派。unresolved 时 review 仅供宿主核对后用核心 reconcile 提交原 runId 与 version。提交后旧回执失效。没有生成中的暂停或续写。连续中断时按下方恢复接口 v2 处理。正常返工换 runId 后直接执行。

## 恢复接口 v2

- 先由宿主隔离旧进程，再执行 system/recover。优先查最新 runId 的现有快照。有 ready 时走核对和 reconcile。若最新轮次尚未登记，不能假定没有模型调用。调用 `p.reviewInterrupted(nodeId)` 从同计划 SQLite 查找该节点实际占位的 running 行。仅在核心 active、该 AI 节点 unresolved、同版本连续 interrupted 或 budget、各轮有结束时间且中间轮无规划快照时返回 `{action:'manual',oldRunId,callId,runIds}`。无可信记录或版本不符会抛错，继续待核对。
- runIds 是按时序待核对的范围。宿主必须独立确认这些进程全部已停止，向本人展示范围并批准对应最新 recovery 卡。不能把返回的 runIds 直接当作已停止证据。跨重启必须持久绑定核对结果、计划、节点、版本、本人决策及卡号，缺证据时重新核对。规划模块无法检查宿主进程是否已停。
- 核心批准并派发后，用新任务单调用 `p.retireInterrupted(oldRunId, nextPacket, stoppedRunIds)`。第三参来自宿主核实的完整有序列表。单轮兼容二参，调用即表示宿主已核实该轮停止。依赖可信 Progress.show、packet、events 和现有 matchesPacket。重验每轮结束、授权事件、新卡号和新任务单后才将原 running 记录转为 failed 并保存 retirement 审计字段，保留历史。随后调用 execute。已处理的 retire 不可重复，重开时查 snapshot 核对 retirement.nextRunId；该轮已登记时禁止重跑。
- 宿主原先只查 snapshot(card.runId) 和 runs.at(-2)，会漏掉更早的真实占位。遇到最新轮缺快照时，需要在决定前走 reviewInterrupted，将核对结果和批准关联，派发后按 oldRunId 处理。不能仅用内存中的 authorizedRetries 或单个 confirmedStopped 布尔值为多轮作证。正常返工、非 AI、变更版本、无记录、真实暂停与续写均不属于本接口范围。无需新增核心接口或迁移表。

## 核心类型映射

默认只启用 ai.compose 和 human.choose。其余由宿主通过第二参数声明实际接通的能力。toProgress 保留约束并转换核心原生签收卡，原样传递 draft.mode 和已有节点 purpose，不根据标题、执行人或材料猜测用途。宿主不重复映射。纯本人节点在明确交付但无成品时需要重拆，无交付要求的本人任务应可完成，状态转换由核心负责。

|能力|kind / executor|接入约束|
|---|---|---|
|ai.compose|ai / ai|唯一允许本模块调用模型的执行类型|
|human.choose 无选项|user / user|本人提交 command 为 `{type:'done',nodeId,version,note}`|
|human.choose 有选项|decision / user|保留 choices，通过核心 decide 拍板。空白、重复、非数组及超三个选项拒绝|
|timer.delay|observation / user|保留 seconds，等待由核心处理|
|skill.compare、tool.count、program.unique、verify.review、web.search、browser.read|tool / script|toolId 为能力名，必须注册实际工具。检查工具无签收权|
|human.signoff|signoff / user|toProgress 去掉扩展能力名，使用核心原生签收，不交给模型|

## 复现

从 hive-planner 根运行。编译兄弟工作区的核心仅作只读联调，输出限定在本模块 dist。

```sh
pnpm install --frozen-lockfile --ignore-scripts
pnpm exec tsc -p packages/adapters/planner
pnpm exec vitest run packages/adapters/planner --reporter=verbose
cd packages/adapters/planner
build=$(sh rebuild.sh) || exit 1
node --experimental-strip-types integration.mjs "$build/out/progress/index.js"
```

以下命令使用现有本机 Codex 登录和额度。只对【模拟】样例执行脚本批准。第一条 node 命令真实调用新版节点两次，第二条使用模拟核心并真实规划、修订及生成一次文本。

```sh
uv venv --python 3.13 .venv
uv pip install --python .venv/bin/python hermes-agent==0.19.0
node --experimental-strip-types integration.mjs "$build/out/progress/index.js" live
node --experimental-strip-types smoke.ts
```

## 第三轮复核

本轮计划、模型、工具输出和批准均为【模拟】，实际运行规划器、核心构图与事件回放、SQLite 和隔离 Node 子进程。没有调用真实模型、宿主 HTTP、页面或外部服务。第二轮源码、证据及当时 dist/latest 打包在 evidence/round3/round2.tar.gz。未改动旧构建。每次 sh rebuild.sh 将核心源码复制进全新的 dist/round3/core.* 目录，保留 source.sha256 和 build.sha256。以下命令在本模块运行。

```sh
build=$(sh rebuild.sh) || exit 1
node --experimental-strip-types purpose-check.mjs "$build/out/progress/index.js"
node --experimental-strip-types mode-check.mjs "$build/out/progress/index.js"
node --experimental-strip-types integration.mjs "$build/out/progress/index.js"
```

### 成品、检查和素材

新版规划 JSON 每节点必填 purpose。成品写 deliverable，素材写 material，检查写 check，人工和等待写 none 并在转换时省略。export 不列入模型可选值。policy 只表达推进方式。verify.review 必须直接依赖一件成品，不能把检查日志作为成品，human.signoff 可以只依赖检查。已存旧数据可整份不含 purpose，混合缺失拒绝。旧核心不识别 material 和 check，联调须同步更新核心。不能靠去掉用途绕过 BAD_PURPOSE。

evidence/round3/purpose-before.jsonl 来自第二轮规划器和本轮最初的核心源码隔离构建。反馈成稿后接本人时缺成品，后接检查时误签检查日志，仅有交付策略素材时误签素材。可将归档解压至本模块新临时目录，把 purpose-check.mjs 复制进去，用旧构建和 baseline 参数重放。原始核心快照摘要见 base-source.sha256 和 base-build.sha256。

### 中断与重拟

- 退出码 42、44 这一组与前两组不同。A 已退役并保存 retirement.nextRunId=B，B 在登记前退出。此时不存在待释放的 running 行。reviewInterrupted 拒绝，核心 unresolved 且没有可派发项。没有证据时保持人工核对，不能将快照缺失视作进程已停，也不能再次退役 A。测试父进程实际观察两个子进程退出，随后直接在核心模拟本人重新批准，C 可以调用一次并在重开后核对，重复执行被拒。未验证宿主允许在无快照时批准。
- 旧 dist/latest 的行为见 stale-mode.log 和 engine.diff。完成节点重拟后再打回一次 G0，旧构建版本依次为 1、2、1，接受了旧本人回执。隔离构建中已完成的同 ID 节点重拟升版，未执行的同 ID 节点再次重拟保留版本，依次为 1、2、2。省略 mode 时保留原值，旧版本回执应收到 NOT_TODO。此项测试直接验证核心 redraft，不扩展规划器已确认草稿的修改权限。

## 连续中断与映射复核

使用上述联调编译命令后，在本模块执行下列命令。均为【模拟】计划和模型，本机真实运行 Progress、隔离 SQLite、子进程退出与重开。没有调用外部模型、HTTP 或页面。

```sh
node --experimental-strip-types integration.mjs "$build/out/progress/index.js"
node --experimental-strip-types mode-check.mjs "$build/out/progress/index.js"
```

- evidence/restart-before.txt 记录旧规划器在 A 模型调用中退出、B 核心已派发但未登记就退出时，第三轮处理 A 被拒，执行被旧占位阻塞。evidence/restart-after.jsonl 包含修复后与对照组。故障组退出码 42、43，B 无快照，需核对 A 和 B。对照组退出码 42、42，A 已处理，B 有 running 快照，只核对 B。两组第三轮都仅调用一次，重复批准与重复回执只保留一个 submitted 输出。未验证签收。
- mode-check.mjs 使用仅有 human.choose 的两份草稿。原失败记录见 evidence/mode-before.txt，旧脚本将 outcome 预期误写为 signed，旧核心两例均生成空签收卡。新版联调见 evidence/mode-after.txt。明确 delivery 却无成品时进入 redraft 并返回反馈，无交付要求的 outcome 进入 completed。两者均无签收卡和签收记录。第三组使用两件模拟成品，部分预览被拒，脚本逐件核对正文摘要后才进入 signed，仅有一条签收记录。未涉及页面。版本摘要和回归输出见 evidence/restart-*。

## 审查回归

旧版在审查目录副本用 probe.mjs 重跑，仅改导入与证据读取路径，SQLite 写到本模块 dist。evidence/before.jsonl 为第 1、7、8 行。新版对应 evidence/bridge.jsonl、bridge-live.jsonl 和 regression.txt。

|审查项|旧版复现|修复后实测|
|---|---|---|
|1|三路调用保留 c 未决，重开后可再次派发，cRuns=2|模拟模型子进程在执行时退出 42。重开 SQLite 后只允许人工核对，核心恢复后 unresolved，自动重派被拒。模拟批准恢复卡后新轮次成功。另测已落盘结果 reconcile 后重复回执被拒|
|4|先批准改向再执行，核心 v2、提示词仍为 v1，无法返工|v2 实际使用秋风指令，v3 带缩短反馈。两轮任务单、提示词、会话、用量和产物见 bridge-live.jsonl 第 2 行。变造、撤权、迟到与旧回执有独立断言|
|5|本人材料被投影成 ai，可派发|user 不占席，done 后 n2 才可派发。decision 选项甲乙保留且不派发。等待、工具与签收另测映射|
|9|隔 5 ms 确认得到新时间|同版跨连接、关闭重开后的回执完全相同，修订前草稿被拒|

无页面，无业务数据。所有目标、批准及返工意见为【模拟】。SQLite、核心派发、子进程退出与校验为本机真实执行。bridge.jsonl 和单测使用模拟模型，bridge-live.jsonl 仅 v2、v3 文本调用为真实模型，规划为固定样例。events.jsonl、recovery.jsonl、tests.txt 为首轮历史记录。未实测杀死真实模型、外部工具、服务、页面或整体验收。

### 本轮结果与证据索引

- 规划器单测 45 项通过，见 evidence/round3/tests.txt。第二轮原始清单在归档内，摘要 9d4d5ce77e464e46feeaa294d97774971aeb3bf4829d180c20ed52b19be908bc。
- 首次隔离重建时核心尚不支持新增用途，实测拒绝 BAD_PURPOSE，详见 pre-protocol.log。最终联调用支持新用途的核心，源码和构建清单为 source.sha256 和 build.sha256。按 rebuild.sh 输出的构建目录相对路径校验。
- purpose-after.jsonl 中本人收尾、检查收尾及检查后显式签收三例只签收成稿。纯素材未形成签收，转 redraft。mode-after.jsonl 验证三种终态以及重拟版本。integration.jsonl 记录三种中断时点。以上均在 evidence/round3 下。
- 本轮未验证真实模型能否稳定选对用途，未修改宿主恢复流程。A 已退役且 B 缺快照时，当前宿主若只能通过 reviewInterrupted 提供核对入口，仍会要求人工处理。不能从直接使用核心批准的测试推断 HTTP 重试已经接通。
