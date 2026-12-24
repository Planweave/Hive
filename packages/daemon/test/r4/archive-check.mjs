import { readFileSync, mkdtempSync, copyFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import assert from 'node:assert/strict'
import { Progress } from '../../../../dist/connect/app/core/src/progress/index.js'
import { hash } from './scenarios.mjs'
const source = process.argv[2]
const report = readFileSync(join(source, 'probe.jsonl'), 'utf8')
  .trim()
  .split('\n')
  .map((line) => JSON.parse(line))
  .filter((x) => x.file)
assert.equal(report.length, 4)
const dest = 'evidence/archive'
mkdirSync(dest, { recursive: true })
for (const { name, file } of report) {
  assert.match(file, /^tmp\/[a-f0-9-]+\.db$/)
  const original = join(source, file)
  const fingerprint = hash(readFileSync(original))
  const copy = join(mkdtempSync(join(tmpdir(), 'hive-simulation-archive-')), 'copy.db')
  copyFileSync(original, copy)
  const bytes = () => {
    const raw = new DatabaseSync(copy, { readOnly: true })
    try {
      return JSON.stringify(raw.prepare('select * from progress_events order by revision').all())
    } finally {
      raw.close()
    }
  }
  const before = bytes()
  const history = JSON.parse(before).map((row) => JSON.parse(row.body))
  const r2 = name.includes('R2')
  const mixed = name.includes('旁支')
  const error = mixed ? 'PREVIEW_MISMATCH' : 'STALE_CARD'
  const attempts = []
  for (let pass = 0; pass < 2; pass++) {
    const db = new Progress(copy, {
      deviceId: 'test',
      workspaceId: 'offline',
      tools: [{ id: 'verify.review', tags: [] }],
    })
    const retry = []
    try {
      if (r2) {
        const p = db.show('p')
        assert.equal(p.stage, mixed ? 'signed' : 'draft')
        assert.equal(p.signed.length, mixed ? 1 : 0)
        if (mixed)
          assert.deepEqual(
            p.signed[0].manifest.map((m) => m.nodeId),
            ['left', 'right'],
          )
        for (const event of history) {
          const result = db.apply('p', event.requestId, event)
          assert.equal(result.duplicate, true)
          assert.equal(result.eventId, event.id)
          retry.push(result.eventId)
        }
        attempts.push({ stage: p.stage, signed: p.signed, retry })
      } else {
        const last = history.at(-1)
        assert.throws(() => db.show('p'), new RegExp(error))
        assert.throws(() => db.apply('p', last.requestId, last), new RegExp(error))
        attempts.push({ show: error, retry: error, originalManifest: last.command.previewed })
      }
    } finally {
      db.close()
    }
    assert.equal(before, bytes())
  }
  const after = bytes()
  assert.equal(hash(readFileSync(original)), fingerprint)
  writeFileSync(
    join(dest, (r2 ? 'r2-' : 'r3-') + (mixed ? 'mixed' : 'only') + '.json'),
    JSON.stringify(
      { name, file, fingerprint, before: hash(before), after: hash(after), attempts },
      null,
      2,
    ),
  )
  console.log(
    name,
    history.length,
    'events',
    r2 ? 'all duplicate x2' : error + ' x2',
    'all rows unchanged',
  )
}
