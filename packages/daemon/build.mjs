import { rmSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { resolve } from 'node:path'
import { copyAssets, stageSources } from './sources.mjs'

process.chdir(resolve(import.meta.dirname, '../..'))
const stage = 'dist/connect/src'
const out = 'dist/connect/app'
rmSync(stage, { recursive: true, force: true })
rmSync(out, { recursive: true, force: true })
stageSources(stage)
execFileSync('pnpm', ['exec', 'tsc', '-p', 'packages/daemon/tsconfig.json'], { stdio: 'inherit' })
copyAssets(out)
