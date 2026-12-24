import './snapshot.mjs'
import { cpSync, mkdirSync, rmSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { resolve } from 'node:path'

process.chdir(resolve(import.meta.dirname, '../..'))
const stage = 'dist/connect/src'
const out = 'dist/connect/app'
rmSync(stage, { recursive: true, force: true })
rmSync(out, { recursive: true, force: true })
for (const path of ['core/src/progress', 'adapters/planner']) {
  cpSync('.connect-src/packages/' + path, stage + '/' + path, { recursive: true })
}
cpSync('packages/core/src/types.ts', stage + '/core/src/types.ts')
cpSync('packages/daemon/src', stage + '/daemon', { recursive: true })

const adapter = stage + '/adapters/planner/'
execFileSync('pnpm', ['exec', 'tsc', '-p', 'packages/daemon/tsconfig.json'], { stdio: 'inherit' })
for (const name of ['SKILL.md', 'hermes.py']) {
  cpSync(adapter + name, out + '/adapters/planner/' + name)
}
mkdirSync(out + '/web', { recursive: true })
cpSync('.connect-src/packages/desktop', out + '/web', { recursive: true })
cpSync('packages/daemon/web', out + '/web', { recursive: true })
