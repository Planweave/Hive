import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { execFileSync, spawn } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { createRequire } from 'node:module'
import { join, resolve, dirname } from 'node:path'
import { createInterface } from 'node:readline'
import { DatabaseSync } from 'node:sqlite'
import { Progress, project, replay } from '../../../dist/connect/app/core/src/progress/index.js'
import { fixture, meta, mock, node, v1Node } from './fixture.mjs'

const root = resolve(import.meta.dirname, '../../..')
process.chdir(root)

const regDir = join(root, 'packages/daemon/fixtures/regression')
const sampleDir = join(regDir, 'samples')
const manifest = JSON.parse(readFileSync(join(sampleDir, 'manifest.json'), 'utf8'))
const outDir = join(root, 'dist/v1-evidence')
mkdirSync(outDir, { recursive: true })

const sha256 = (buf) => createHash('sha256').update(buf).digest('hex')
const hashFile = (file) => sha256(readFileSync(file))

const report = {
  executedAt: new Date().toISOString(),
  original61: {},
  conflicts: [],
  samples: [],
  review409: {},
}

// ============================================================================
// Part A: Run exact 61 original R2 Progress tests without modification
// ============================================================================
const origTestFile = join(regDir, 'original-61/progress.test.ts.orig')
const origTestHashBefore = hashFile(origTestFile)
assert.equal(origTestHashBefore, manifest.original61Tests.sha256, '61 项原测原文 SHA256 不匹配')

const origStage = mkdtempSync(join(tmpdir(), 'hive-orig61-'))
mkdirSync(join(origStage, 'packages/core/src/progress'), { recursive: true })
mkdirSync(join(origStage, 'packages/core/test'), { recursive: true })
// Copy real source files from .connect-src/packages/core/src/progress + packages/core/src/types.ts
for (const f of [
  'types.ts',
  'corrections.ts',
  'materials.ts',
  'usage.ts',
  'decision.ts',
  'recovery.ts',
  'history.ts',
  'graph.ts',
  'flow.ts',
  'engine.ts',
  'projection.ts',
  'journal.ts',
  'index.ts',
]) {
  copyFileSync(
    join(root, '.connect-src/packages/core/src/progress', f),
    join(origStage, 'packages/core/src/progress', f),
  )
}
copyFileSync(join(root, 'packages/core/src/types.ts'), join(origStage, 'packages/core/src/types.ts'))
copyFileSync(origTestFile, join(origStage, 'packages/core/test/progress.test.ts'))
writeFileSync(
  join(origStage, 'package.json'),
  JSON.stringify({ name: 'hive-orig61', private: true, type: 'module' }, null, 2),
)

const vitestBin = join(dirname(createRequire(import.meta.url).resolve('vitest/package.json')), 'vitest.mjs')
const vitestOut = execFileSync(
  process.execPath,
  [vitestBin, 'run', 'packages/core/test/progress.test.ts', '--reporter=json'],
  { cwd: origStage, encoding: 'utf8' },
)
writeFileSync(join(outDir, 'original-61-raw.json'), vitestOut)
const vitestJson = JSON.parse(vitestOut.slice(vitestOut.indexOf('{')))
assert.equal(vitestJson.numTotalTests, 61)
assert.equal(vitestJson.numPassedTests, 61)
assert.equal(vitestJson.numFailedTests, 0)
assert.equal(hashFile(origTestFile), origTestHashBefore)
report.original61 = {
  file: 'packages/daemon/fixtures/regression/original-61/progress.test.ts.orig',
  sha256Before: origTestHashBefore,
  sha256After: hashFile(origTestFile),
  total: vitestJson.numTotalTests,
  passed: vitestJson.numPassedTests,
  failed: vitestJson.numFailedTests,
}
console.log('PASS Part A: 61/61 original R2 tests unchanged')

// ============================================================================
// Part B: 2 conflicting historical assertions (preserved without masking!)
//         + Hive v1 new-draft pre-confirm verification
// ============================================================================
for (const item of manifest.conflicts) {
  const file = resolve(sampleDir, item.file)
  const beforeSha = hashFile(file)
  assert.equal(beforeSha, item.sha256, '冲突样本原文 SHA256 不匹配: ' + item.file)
  const payload = JSON.parse(readFileSync(file, 'utf8'))
  // Replay the exact immutable 6-event prefix preserving original event IDs and timestamps!
  const view = project(replay(payload.prefix))
  // Historical conflict observed directly without editing samples:
  // Current/R2 core enters 'redraft'; R3 original assertion expected active + signoff(['n1']).
  assert.equal(view.stage, 'redraft')
  assert.equal(view.cards.length, 0)

  // Verify Hive v1 NEW-draft behavior on same feedback+human structure without purpose -> paused BEFORE confirm!
  const isDecision = item.file.includes('decision')
  const f = await fixture(
    mock([node('反馈稿', [], '反馈'), node('本人处理', [1], '反馈', isDecision ? ['甲', '乙'] : [])]),
  )
  let v1CanConfirm
  let v1ConfirmError
  try {
    const d = await f.ui.plan('【模拟】冲突结构新草稿校验', meta())
    v1CanConfirm = d.validation.canConfirm
    try {
      await f.ui.confirm(d, meta())
    } catch (e) {
      v1ConfirmError = e.message
    }
  } finally {
    f.close()
  }
  assert.equal(v1CanConfirm, false)
  assert.equal(v1ConfirmError, 'VALIDATION_REQUIRED')
  assert.equal(hashFile(file), beforeSha)
  report.conflicts.push({
    name: item.name,
    file: item.file,
    sha256Before: beforeSha,
    sha256After: hashFile(file),
    prefixEventCount: payload.prefix.length,
    r2AndCurrentCoreStage: view.stage,
    r3OriginalExpected: item.r3Expected,
    historicalConflictPreserved: true,
    hiveV1NewDraftCanConfirm: v1CanConfirm,
    hiveV1ConfirmError: v1ConfirmError,
  })
}
console.log('PASS Part B: 2 historical conflict assertions preserved + Hive v1 pre-confirm verified')

// ============================================================================
// Part C: 4 historical SQLite sample originals — replay x2 + before/after stats
//         + Service.list() per-plan R3 isolation verification
// ============================================================================
for (const sample of manifest.samples) {
  const origPath = join(sampleDir, sample.file)
  const origShaBefore = hashFile(origPath)
  assert.equal(origShaBefore, sample.sha256, '历史库原文 SHA256 不匹配: ' + sample.file)

  const tempDir = mkdtempSync(join(tmpdir(), 'hive-replay-' + sample.id + '-'))
  const workCopy = join(tempDir, sample.file)
  copyFileSync(origPath, workCopy)

  const snapshotRows = (dbPath) => {
    const raw = new DatabaseSync(dbPath, { readOnly: true })
    try {
      return raw.prepare('SELECT * FROM progress_events ORDER BY revision ASC').all()
    } finally {
      raw.close()
    }
  }
  const rowsBefore = snapshotRows(workCopy)
  const rowsJsonBefore = JSON.stringify(rowsBefore)
  const rowsShaBefore = sha256(rowsJsonBefore)
  assert.equal(rowsBefore.length, sample.events)
  const events = rowsBefore.map((r) => JSON.parse(String(r.body)))

  const passes = []
  for (let pass = 1; pass <= 2; pass++) {
    const db = new Progress(workCopy, {
      workspaceId: 'offline',
      deviceId: 'test',
      tools: [{ id: 'verify.review', tags: [] }],
    })
    try {
      if (sample.round === 'R2') {
        const view = db.show('p')
        assert.equal(view.stage, sample.expectedStage)
        assert.equal(view.signed.length, sample.expectedSigned)
        if (sample.expectedManifestNodes.length) {
          assert.deepEqual(
            view.signed[0].manifest.map((m) => m.nodeId),
            sample.expectedManifestNodes,
          )
        }
        let duplicates = 0
        for (const ev of events) {
          const res = db.apply('p', ev.requestId, ev)
          assert.equal(res.duplicate, true)
          assert.equal(res.eventId, ev.id)
          duplicates++
        }
        passes.push({
          pass,
          stage: view.stage,
          signedCount: view.signed.length,
          replayedRequests: duplicates,
          allDuplicate: duplicates === events.length,
        })
      } else {
        let showErr = null
        let retryErr = null
        try {
          db.show('p')
        } catch (e) {
          showErr = e.code || e.message
        }
        const last = events.at(-1)
        try {
          db.apply('p', last.requestId, last)
        } catch (e) {
          retryErr = e.code || e.message
        }
        assert.equal(showErr, sample.expectedCoreError)
        assert.equal(retryErr, sample.expectedCoreError)
        passes.push({ pass, showError: showErr, retryError: retryErr })
      }
    } finally {
      db.close()
    }
  }

  const rowsJsonAfter = JSON.stringify(snapshotRows(workCopy))
  const rowsShaAfter = sha256(rowsJsonAfter)
  assert.equal(rowsShaAfter, rowsShaBefore, '重放后数据库事件行发生变化: ' + sample.id)
  const origShaAfter = hashFile(origPath)
  assert.equal(origShaAfter, origShaBefore, '原样本字节被修改: ' + sample.id)

  // Verify Service.list() isolation on R3 samples alongside a healthy plan (in a separate simulation mirror)
  let serviceIsolation = null
  if (sample.round === 'R3') {
    const hDir = mkdtempSync(join(tmpdir(), 'hive-r3-host-'))
    copyFileSync(origPath, join(hDir, 'events.db'))
    const workspaceId = rowsBefore[0].workspace
    const model = mock([v1Node('正常计划成品')])
    let f = await fixture(model, undefined, hDir, { workspaceId })
    try {
      const draft = await f.ui.plan('【模拟】同库健康计划', meta())
      await f.ui.confirm(draft, meta())
      await f.wait((p) => p.cards.some((c) => c.kind === 'signoff') || p.isolated)
      f.close()
      f = await fixture(model, undefined, hDir, { workspaceId })
      const list = await f.ui.list()
      const iso = list.find((x) => x.id === rowsBefore[0].plan)
      const healthy = list.find((x) => x.id === draft.id)
      assert.equal(iso.isolated, true)
      assert.equal(iso.readOnly, true)
      assert.equal(iso.isolationReason, sample.expectedIsolationReason)
      assert.deepEqual(iso.signed, [])
      assert.equal(healthy.isolated, false)
      assert.equal(healthy.readOnly, false)
      const afterHost = snapshotRows(join(hDir, 'events.db')).filter((row) => row.plan === rowsBefore[0].plan)
      assert.deepEqual(afterHost, rowsBefore)
      serviceIsolation = {
        workspaceId,
        listCount: list.length,
        isolated: iso.isolated,
        isolationReason: iso.isolationReason,
        siblingHealthyReadable: !healthy.isolated,
        historyRowsSha256: sha256(JSON.stringify(afterHost)),
      }
    } finally {
      f.close()
    }
  }

  report.samples.push({
    id: sample.id,
    name: sample.name,
    round: sample.round,
    file: 'packages/daemon/fixtures/regression/samples/' + sample.file,
    eventCountBefore: rowsBefore.length,
    eventCountAfter: JSON.parse(rowsJsonAfter).length,
    originalSha256Before: origShaBefore,
    originalSha256After: origShaAfter,
    rowsSha256Before: rowsShaBefore,
    rowsSha256After: rowsShaAfter,
    unchanged: origShaBefore === origShaAfter && rowsShaBefore === rowsShaAfter,
    passes,
    ...(serviceIsolation ? { serviceIsolation } : {}),
  })
}
console.log('PASS Part C: 4 historical samples replayed x2 with zero mutation + R3 isolation verified')

// ============================================================================
// Part D: Track built-in `isolated.mjs review` 409 separately (NEVER swap sample!)
// ============================================================================
const reviewChild = spawn(process.execPath, ['packages/daemon/test/isolated.mjs', 'review'], {
  stdio: ['ignore', 'pipe', 'pipe'],
  timeout: 15000,
})
try {
  const rl = createInterface({ input: reviewChild.stdout })
  let url = ''
  let token = ''
  for await (const line of rl) {
    if (line.startsWith('http://')) {
      const parsed = new URL(line)
      url = parsed.origin
      token = parsed.hash.slice(1)
      break
    }
  }
  assert(url && token, 'review 隔离服务未输出本机地址')
  const res = await fetch(url + '/api/plan', {
    method: 'POST',
    headers: {
      origin: url,
      authorization: 'Bearer ' + token,
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      text: '【模拟】内置 review 409 跟踪探针',
      meta: { requestId: crypto.randomUUID() },
    }),
  })
  const body = await res.json()
  // Keep the original 409 assertion. Capture the current status even on divergence.
  writeFileSync(
    join(outDir, 'review-actual.json'),
    JSON.stringify({ ...report, review409: { status: res.status, body, sampleModified: false } }, null, 2),
  )
  assert.equal(res.status, 409)
  assert.equal(body.error, '存在未汇总分支')
  report.review409 = {
    entry: 'node packages/daemon/test/isolated.mjs review',
    status: res.status,
    error: body.error,
    sampleModified: false,
    rootCause:
      'isolated.mjs 内置 review 样本的 n3(短邀请) 与 n4(长邀请) 均依赖 n2 且缺少末端汇总/签收节点，触发 planner.normalize 的「存在未汇总分支」校验',
    trackingStatus: '独立跟踪中（按定稿要求不以换样本掩盖，不声称已解决）',
  }
  console.log('PASS Part D: review 409 tracked independently (409 存在未汇总分支, sample untouched)')
} finally {
  reviewChild.kill('SIGTERM')
}

writeFileSync(join(outDir, 'regression-report.json'), JSON.stringify(report, null, 2) + '\n')
console.log('Saved regression report to dist/v1-evidence/regression-report.json')
