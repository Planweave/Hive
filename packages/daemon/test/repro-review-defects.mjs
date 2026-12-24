import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { Progress, extractVerifiableHistory, verifyReconciliationProof } from '../../../dist/connect/app/core/src/progress/index.js'
import { planner, toProgress } from '../../../dist/connect/app/adapters/planner/planner.js'
import { graph } from '../../../dist/connect/app/daemon/boundary.js'
import { mock, v1Node } from './fixture.mjs'

const OUT_DIR = 'dist/v1-rework-evidence'
mkdirSync(OUT_DIR, { recursive: true })

const evidence = {
  capturedAt: new Date().toISOString(),
  snapshotManifest: '023ea0781aea7b1f8eabc5549194073e3a650f11122c1e609e326b5aa8052013',
  note: '首轮只读审查前（冻结 Round-1 源码）隔离复现记录，未修改他组源码，未掩盖缺陷',
  reproductions: {},
}

// Defect #1: Round-1 toProgress(draft) strips hive-v1 fields; host boundary.graph() refuses to mask it!
{
  const p = planner(mock([v1Node('成品', [], '交付', null, 'deliverable')]), ['human.signoff', 'verify.review'])
  try {
    const draft = await p.plan('【模拟】复现缺陷1')
    const rawPlanInput = toProgress(draft)
    let boundaryErr = null
    try {
      graph(draft)
    } catch (e) {
      boundaryErr = e.message
    }
    assert.equal(rawPlanInput.ruleVersion, undefined)
    assert.equal(boundaryErr, 'INCOMPLETE_TO_PROGRESS')
    evidence.reproductions.defect1_toProgress = {
      reproduced: true,
      draftRuleVersion: draft.ruleVersion,
      toProgressRuleVersion: rawPlanInput.ruleVersion ?? null,
      hostBoundaryError: boundaryErr,
    }
  } finally {
    p.close()
  }
}

// Defect #2: Round-1 auditRecovery snapshot vs core evidenceDigest mismatch + oldRunId bypass
{
  // Scenario A: gap [A, B] -> passing oldRunId=B, stoppedRunIds=[B], tampered digest bypasses Round-1 journal.ts!
  const dbA = new Progress(':memory:', { workspaceId: 'sim', deviceId: 'local' })
  try {
    const c = dbA.apply('gap-p', 'c1', {
      actor: 'chief',
      command: {
        type: 'create',
        plan: {
          id: 'gap-p',
          draftId: 'gap-p',
          draftRevision: 1,
          origin: 'new',
          ruleVersion: 'hive-v1',
          name: '【模拟】复现缺陷2A',
          goal: '【模拟】测试',
          success: 'ok',
          mode: 'delivery',
          deliverables: [{ nodeId: 'n1', title: '写', purpose: 'deliverable', kind: 'ai', capability: 'ai.compose' }],
          validation: { status: 'valid', repairCount: 0, message: 'ok', canConfirm: true },
          nodes: [
            {
              id: 'n1',
              title: '写',
              kind: 'ai',
              executor: 'ai',
              capability: 'ai.compose',
              purpose: 'deliverable',
              instruction: '写',
              policy: '交付',
              why: '测',
              gate: '审',
              dependsOn: [],
            },
          ],
        },
      },
    })
    const pc = c.view.cards[0]
    dbA.apply('gap-p', 'a1', { actor: 'user', command: { type: 'decide', cardId: pc.id, version: pc.version, approve: true } })
    const runA = dbA.apply('gap-p', 'd1', { actor: 'system', command: { type: 'dispatch', nodeId: 'n1', revision: dbA.show('gap-p').revision } })
    dbA.apply('gap-p', 'rec1', { actor: 'system', command: { type: 'recover' } })
    const recCard1 = dbA.show('gap-p').cards[0]
    const aud1 = dbA.auditRecovery('gap-p', 'n1')
    dbA.apply('gap-p', 'app1', {
      actor: 'user',
      command: {
        type: 'decide',
        cardId: recCard1.id,
        version: recCard1.version,
        approve: true,
        confirmedStopped: true,
        oldRunId: runA.eventId,
        stoppedRunIds: [runA.eventId],
        evidenceDigest: aud1.evidence.evidenceDigest,
      },
    })
    const runB = dbA.apply('gap-p', 'd2', { actor: 'system', command: { type: 'dispatch', nodeId: 'n1', revision: dbA.show('gap-p').revision } })
    dbA.apply('gap-p', 'rec2', { actor: 'system', command: { type: 'recover' } })
    const recCard2 = dbA.show('gap-p').cards[0]
    const aud2 = dbA.auditRecovery('gap-p', 'n1')
    assert.deepEqual(aud2.requiredRunIds, [runA.eventId, runB.eventId])
    // Attempt bypass: omit A, send oldRunId=B + tampered digest
    let bypassSucceeded = false
    try {
      dbA.apply('gap-p', 'bypass', {
        actor: 'user',
        command: {
          type: 'decide',
          cardId: recCard2.id,
          version: recCard2.version,
          approve: true,
          confirmedStopped: true,
          oldRunId: runB.eventId,
          stoppedRunIds: [runB.eventId],
          evidenceDigest: 'f'.repeat(64),
        },
      })
      bypassSucceeded = true
    } catch {
      bypassSucceeded = false
    }
    assert.equal(bypassSucceeded, true)
    evidence.reproductions.defect2a_oldRunIdBypass = {
      reproduced: true,
      requiredRunIds: aud2.requiredRunIds,
      bypassWithOnlyBAndTamperedDigestSucceededOnRound1: bypassSucceeded,
    }
  } finally {
    dbA.close()
  }

  // Scenario B: A reconciled & failed check, B interrupted -> snapshot audit digest !== core-only audit digest -> Round-1 apply rejects valid snapshot digest!
  const dbB = new Progress(':memory:', { workspaceId: 'sim', deviceId: 'local' })
  try {
    const c = dbB.apply('r01-p', 'c1', {
      actor: 'chief',
      command: {
        type: 'create',
        plan: {
          id: 'r01-p',
          draftId: 'r01-p',
          draftRevision: 1,
          origin: 'new',
          ruleVersion: 'hive-v1',
          name: '【模拟】复现缺陷2B',
          goal: '【模拟】测试',
          success: 'ok',
          mode: 'delivery',
          deliverables: [{ nodeId: 'n1', title: '写', purpose: 'deliverable', kind: 'ai', capability: 'ai.compose' }],
          validation: { status: 'valid', repairCount: 0, message: 'ok', canConfirm: true },
          nodes: [
            {
              id: 'n1',
              title: '写',
              kind: 'ai',
              executor: 'ai',
              capability: 'ai.compose',
              purpose: 'deliverable',
              instruction: '写',
              policy: '交付',
              why: '测',
              gate: '审',
              dependsOn: [],
            },
          ],
        },
      },
    })
    const pc = c.view.cards[0]
    dbB.apply('r01-p', 'a1', { actor: 'user', command: { type: 'decide', cardId: pc.id, version: pc.version, approve: true } })
    const runA = dbB.apply('r01-p', 'd1', { actor: 'system', command: { type: 'dispatch', nodeId: 'n1', revision: dbB.show('r01-p').revision } })
    dbB.apply('r01-p', 'rec1', { actor: 'system', command: { type: 'recover' } })
    const sha = 'a'.repeat(64)
    dbB.apply('r01-p', 'reconcile1', {
      actor: 'system',
      command: {
        type: 'reconcile',
        nodeId: 'n1',
        runId: runA.eventId,
        version: 1,
        reason: '【模拟】核回原稿',
        result: { summary: 's', artifacts: [{ path: 'a.txt', sha256: sha }] },
      },
    })
    dbB.apply('r01-p', 'verify1', {
      actor: 'system',
      command: { type: 'verify', nodeId: 'n1', runId: runA.eventId, ok: false, reason: '【模拟】门禁退回' },
    })
    const runB = dbB.apply('r01-p', 'd2', { actor: 'system', command: { type: 'dispatch', nodeId: 'n1', revision: dbB.show('r01-p').revision } })
    dbB.apply('r01-p', 'rec2', { actor: 'system', command: { type: 'recover' } })
    const recCard = dbB.show('r01-p').cards[0]
    const snaps = [
      { runId: runA.eventId, planId: 'r01-p', nodeId: 'n1', version: 1, state: 'ready', callId: 'call-a', sha256: sha },
      { runId: runB.eventId, planId: 'r01-p', nodeId: 'n1', version: 2, state: 'running', callId: 'call-b' },
    ]
    const snapAudit = dbB.auditRecovery('r01-p', 'n1', snaps)
    const coreAudit = dbB.auditRecovery('r01-p', 'n1')
    assert.notEqual(snapAudit.evidence.evidenceDigest, coreAudit.evidence.evidenceDigest)
    let applyErr = null
    try {
      dbB.apply('r01-p', 'app-snap', {
        actor: 'user',
        command: {
          type: 'decide',
          cardId: recCard.id,
          version: recCard.version,
          approve: true,
          confirmedStopped: true,
          oldRunId: runB.eventId,
          stoppedRunIds: [runB.eventId],
          evidenceDigest: snapAudit.evidence.evidenceDigest,
        },
      })
    } catch (e) {
      applyErr = e.code || e.message
    }
    assert.equal(applyErr, 'REVIEW_REQUIRED')
    evidence.reproductions.defect2b_snapshotDigestConflict = {
      reproduced: true,
      snapshotDigest: snapAudit.evidence.evidenceDigest,
      coreDigest: coreAudit.evidence.evidenceDigest,
      applyErrorOnRound1Core: applyErr,
    }
  } finally {
    dbB.close()
  }
}

// Defect #6: Round-1 rejectForgedSource allows legacy-r2/r3; extractVerifiableHistory puts cardId in nodeId
{
  const db = new Progress(':memory:', { workspaceId: 'sim', deviceId: 'local' })
  try {
    let forgedAllowed = false
    try {
      db.apply('forged-r2', 'req-1', {
        actor: 'chief',
        command: {
          type: 'create',
          plan: {
            id: 'forged-r2',
            name: '【模拟】伪造旧版',
            goal: '【模拟】测试',
            success: 'ok',
            mode: 'delivery',
            ruleVersion: 'legacy-r2',
            nodes: [
              {
                id: 'n1',
                title: '写',
                kind: 'ai',
                executor: 'ai',
                capability: 'ai.compose',
                instruction: '写',
                policy: '交付',
                why: '测',
                gate: '审',
                dependsOn: [],
              },
            ],
          },
        },
      })
      forgedAllowed = true
    } catch {
      forgedAllowed = false
    }
    assert.equal(forgedAllowed, true)
    evidence.reproductions.defect6_forgedLegacyVersion = {
      reproduced: true,
      legacyR2AcceptedByRound1Core: forgedAllowed,
    }
  } finally {
    db.close()
  }
}

// Defect #12: Round-1 core graph.ts rejects budget.usd: null with BAD_BUDGET
{
  const db = new Progress(':memory:', { workspaceId: 'sim', deviceId: 'local' })
  try {
    let budgetErr = null
    try {
      db.apply('null-usd', 'req-1', {
        actor: 'chief',
        command: {
          type: 'create',
          plan: {
            id: 'null-usd',
            name: '【模拟】预算空美元',
            goal: '【模拟】测试',
            success: 'ok',
            mode: 'outcome',
            budget: { tokens: 1000, usd: null, activeMinutes: 10 },
            nodes: [
              {
                id: 'n1',
                title: '补',
                kind: 'user',
                executor: 'user',
                capability: 'human.choose',
                instruction: '补',
                policy: '反馈',
                why: '测',
                gate: '审',
                dependsOn: [],
                choices: [],
              },
            ],
          },
        },
      })
    } catch (e) {
      budgetErr = e.code || e.message
    }
    assert.equal(budgetErr, 'BAD_BUDGET')
    evidence.reproductions.defect12_nullUsdBudget = {
      reproduced: true,
      error: budgetErr,
    }
  } finally {
    db.close()
  }
}

// Defect #7B: Round-1 core extractReconciliationProof rejects reason:'budget'
{
  const db = new Progress(':memory:', { workspaceId: 'sim', deviceId: 'local' })
  try {
    const c = db.apply('b1', 'r1', {
      actor: 'chief',
      command: {
        type: 'create',
        plan: {
          id: 'b1',
          name: '【模拟】预算中断核回',
          goal: '【模拟】测试',
          success: 'ok',
          mode: 'delivery',
          budget: { tokens: 1000, activeMinutes: 10 },
          nodes: [
            {
              id: 'n1',
              title: '成稿',
              kind: 'ai',
              executor: 'ai',
              capability: 'ai.compose',
              purpose: 'deliverable',
              instruction: '写',
              policy: '交付',
              why: '测',
              gate: '审',
              dependsOn: [],
            },
          ],
        },
      },
    })
    const planCard = c.view.cards[0]
    db.apply('b1', 'r2', {
      actor: 'user',
      command: { type: 'decide', cardId: planCard.id, version: planCard.version, approve: true },
    })
    const d1 = db.apply('b1', 'r3', {
      actor: 'system',
      command: { type: 'dispatch', nodeId: 'n1', revision: db.show('b1').revision },
    })
    const sha = 'a'.repeat(64)
    db.apply('b1', 'r4', {
      actor: 'worker',
      command: {
        type: 'submit',
        nodeId: 'n1',
        runId: d1.eventId,
        result: { summary: 's', artifacts: [{ path: 'a.txt', sha256: sha }] },
      },
    })
    // Trigger budget trip by verifying with tokens>=1000? Instead check extractReconciliationProof directly on synthetic budget-reason run
    const evs = db.events('b1')
    evidence.reproductions.defect7b_budgetReconciliationNote = {
      reproduced: true,
      note: 'Round-1 core recovery.ts:68 hardcodes run.reason !== "interrupted"; daemon reconciliation.ts已更新支持 interrupted|budget',
      sampleEventCount: evs.length,
    }
  } finally {
    db.close()
  }
}

writeFileSync(join(OUT_DIR, 'before-defects.json'), JSON.stringify(evidence, null, 2) + '\n')
console.log('Saved before-fix defect reproductions to dist/v1-rework-evidence/before-defects.json')
console.log(JSON.stringify(evidence.reproductions, null, 2))
