import { spawnSync } from 'node:child_process'
import { mkdtempSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import assert from 'node:assert/strict'
export function interrupt(point) {
  const dir = mkdtempSync(join(tmpdir(), 'hive-simulation-restart-'))
  const exits = []
  function crash(stage, when) {
    const result = spawnSync(
      process.execPath,
      [join(import.meta.dirname, 'interrupt.mjs'), dir, stage, when],
      { timeout: 8000, encoding: 'utf8' },
    )
    assert.equal(result.status, when === 'gap' ? 43 : when === 'retired' ? 44 : 42, result.stderr)
    exits.push(result.status)
  }
  crash('A', point === 'missing' ? 'gap' : 'model')
  if (point !== 'missing') crash('B', point)
  return { dir, exits }
}
