import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import assert from 'node:assert/strict'

const root = resolve(import.meta.dirname, '../..')
// In an isolated candidate root, read sibling workspaces by their real paths while pinning locally.
const sourceArgument = process.argv.indexOf('--workspace-root')
const sourceRoot = sourceArgument < 0 ? resolve(root, '..') : realpathSync(process.argv[sourceArgument + 1])
const manifest = join(import.meta.dirname, 'sources.json')
const target = join(root, '.connect-src')
const baseline = '7f1fd4999bab17259de45c5b60c475d13bf67a8e'
const files = {
  'hive-planner': [
    'packages/adapters/planner',
    ['planner.ts', 'types.ts', 'judgment.ts', 'packet.ts', 'ledger.ts', 'model.ts', 'hermes.py', 'SKILL.md'],
  ],
  'hive-progress': [
    'packages/core/src/progress',
    [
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
    ],
  ],
  'hive-timeline': [
    'packages/desktop',
    [
      'desktop.css',
      'desktop.js',
      'projection.js',
      'timeline/timeline.css',
      'timeline/timeline.js',
      'index.html',
    ],
  ],
  'hive-evidence': [
    'fixtures/multi-policy',
    ['input.json', 'expected.json', 'p04-replay-adapter.json', 'p04-replay.mjs', 'check-p04.sh'],
  ],
}
const hash = (data) => createHash('sha256').update(data).digest('hex')
function capture(local) {
  const entries = []
  for (const [workspace, [folder, names]] of Object.entries(files)) {
    for (const name of names) {
      const path = join(folder, name)
      let bytes
      if (!local && revisions?.[workspace]) {
        // Never pin another worker's uncommitted edits. Rebuild from the
        // recorded objects even when the sibling checkout has advanced.
        bytes = execFileSync('git', ['-C', resolve(sourceRoot, workspace), 'show', revisions[workspace] + ':' + path])
      } else {
        const base = local ? target : workspace === 'hive-evidence'
          ? join(import.meta.dirname, 'test')
          : resolve(sourceRoot, workspace)
        const file = join(base, path)
        assert.equal(realpathSync(file), file)
        assert(lstatSync(file).isFile())
        bytes = readFileSync(file)
      }
      entries.push({ workspace, path, sha256: hash(bytes), bytes })
    }
  }
  return entries
}
const summary = (entries) => {
  const sources = entries.map(({ bytes, ...entry }) => entry)
  if (expected) {
    // Some archived trial builds appended new files after the original groups.
    // Compare in the published order while checking every expected path and digest.
    const order = new Map(expected.sources.map((entry, i) => [entry.path, i]))
    sources.sort((a, b) => order.get(a.path) - order.get(b.path))
  }
  return { baseline, ...(revisions && { revisions }), sources }
}
const pin = process.argv.includes('--pin')
const expected = pin ? null : JSON.parse(readFileSync(manifest, 'utf8'))
const revisions = pin
  ? Object.fromEntries(Object.keys(files).filter((name) => name !== 'hive-evidence').map((name) => {
      const base = resolve(sourceRoot, name)
      const head = execFileSync('git', ['-C', base, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
      execFileSync('git', ['-C', base, 'merge-base', '--is-ancestor', baseline, head])
      return [name, head]
    }))
  : expected.revisions
// Keep old snapshots byte-for-byte reproducible across both trial additions.
if (expected) {
  for (const name of ['corrections.ts', 'materials.ts', 'usage.ts']) {
    if (!expected.sources.some((entry) => entry.path === 'packages/core/src/progress/' + name))
      files['hive-progress'][1] = files['hive-progress'][1].filter((file) => file !== name)
  }
}
if (!existsSync(target) || pin) {
  const entries = capture(false)
  const actual = summary(entries)
  if (expected) assert.deepEqual(actual, expected)
  assert.deepEqual(summary(capture(false)), actual)
  if (pin) rmSync(target, { recursive: true, force: true })
  mkdirSync(target, { mode: 0o700 })
  for (const { path, bytes } of entries) {
    mkdirSync(dirname(join(target, path)), { recursive: true })
    writeFileSync(join(target, path), bytes, { flag: 'wx' })
  }
  assert.deepEqual(summary(capture(false)), actual)
  if (pin) writeFileSync(manifest, JSON.stringify(actual, null, 2) + '\n')
}
assert.deepEqual(summary(capture(true)), expected ?? JSON.parse(readFileSync(manifest, 'utf8')))
console.log('Verified source snapshot', hash(readFileSync(manifest)))
