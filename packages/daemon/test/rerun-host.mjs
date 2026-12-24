// Run in a new private directory; never rebuild the original dist/connect, change the pinned snapshot or reuse old logs.
import { createHash } from 'node:crypto'
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import assert from 'node:assert/strict'

const root = resolve(import.meta.dirname, '../../..')
const evidence = join(root, 'dist/v1-host-rework-1/resumed')
const mode = process.argv[2] ?? 'host'
assert(['host', 'before', 'contract'].includes(mode))
const out = mkdtempSync(join(evidence, mode + '-rerun-'))
console.log(out)
const copy = (source, target) => cpSync(source, join(out, target), { recursive: true })
const hash = (file) => createHash('sha256').update(readFileSync(file)).digest('hex')
mkdirSync(join(out, 'temp'), { mode: 0o700 })
copy(join(root, 'package.json'), 'package.json')
copy(join(root, 'tsconfig.base.json'), 'tsconfig.base.json')
copy(join(evidence, 'before/packages/core/src/types.ts'), 'packages/core/src/types.ts')
copy(join(evidence, mode === 'before' ? 'baseline/.connect-src' : 'desktop2/.connect-src'), '.connect-src')
copy(mode === 'before' ? join(evidence, 'baseline/daemon') : join(root, 'packages/daemon'), 'packages/daemon')
if (mode === 'before') {
  copy(join(root, 'packages/daemon/test/budget-proof.mjs'), 'packages/daemon/test/budget-proof.mjs')
  copy(
    join(evidence, 'before/dist/v1-rework-evidence/before-defects.json'),
    'dist/v1-rework-evidence/before-defects.json',
  )
} else {
  const sourceManifest = join(evidence, 'desktop2/packages/daemon/sources.json')
  assert.equal(hash(sourceManifest), '5cccc9b2c28fa07b01eefdb725fdd0a08df4f0b521c2ee27217412dbccc2a32e')
  const manifest = JSON.parse(readFileSync(sourceManifest, 'utf8'))
  if (mode === 'contract') {
    const verified = readFileSync(join(evidence, 'contract/sources.sha256'), 'utf8').trim().split('\n')
    for (const line of verified) {
      const [sha, name] = line.split('  ')
      const entry = manifest.sources.find((s) => s.path === 'packages/adapters/planner/' + name)
      assert(entry)
      assert.equal(hash(join(evidence, 'contract-src', name)), sha)
      copy(join(evidence, 'contract-src', name), '.connect-src/' + entry.path)
      entry.sha256 = sha
    }
  }
  writeFileSync(join(out, 'packages/daemon/sources.json'), JSON.stringify(manifest, null, 2) + '\n')
}
const invoke = (log, ...args) => {
  const result = spawnSync(process.execPath, args, {
    cwd: out,
    encoding: 'utf8',
    timeout: 120000,
    env: { ...process.env, HIVE_REPLAY_CORE2: '1', TMPDIR: join(out, 'temp'), HIVE_BROWSER_EVIDENCE: join(out, 'browser') },
    maxBuffer: 16e6,
  })
  writeFileSync(join(out, log), result.stdout + '\n' + result.stderr)
  console.log(log, result.status)
  if (result.status !== 0) {
    process.exitCode = 1
    console.error(result.error?.message ?? result.stderr.slice(0, 500))
    return false
  }
  return true
}
const tests = 'packages/daemon/test'
if (invoke('build.log', 'packages/daemon/build.mjs')) {
  if (mode === 'before') {
    invoke('baseline.log', tests + '/host-rework1-repro-before.mjs')
    invoke('budget.log', tests + '/budget-proof.mjs', '--before')
  } else if (mode === 'contract') {
    invoke('pairs.log', tests + '/contract-pairs.mjs', join(evidence, 'contract/pairs.json'))
  } else {
    copy(join(evidence, 'desktop2/dist/connect/browser/node_modules'), 'dist/connect/browser/node_modules')
    const files = readdirSync(join(out, tests))
      .filter((f) => f.endsWith('.check.mjs'))
      .sort()
    invoke(
      'tests.log',
      '--test',
      '--test-reporter=spec',
      '--test-timeout=15000',
      ...files.map((f) => join(tests, f)),
    )
    invoke('budget.log', tests + '/budget-proof.mjs')
    invoke('regression.log', tests + '/regression-replay.mjs')
    invoke('browser.log', tests + '/v1-browser.mjs')
  }
}
