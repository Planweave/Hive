import { cpSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

// Runtime inputs from the other packages. Their tests, reports and tools stay out of the app.
const planner = ['planner.ts', 'types.ts', 'judgment.ts', 'packet.ts', 'ledger.ts', 'model.ts', 'hermes.py', 'SKILL.md']
const desktop = ['desktop.css', 'desktop.js', 'projection.js', 'timeline/timeline.css', 'timeline/timeline.js', 'index.html']

export const sources = {
  core: ['types.ts', ...readdirSync(join(import.meta.dirname, '../core/src/progress')).map((f) => 'progress/' + f)]
    .map((f) => 'packages/core/src/' + f),
  planner: planner.map((f) => 'packages/adapters/planner/' + f),
  desktop: desktop.map((f) => 'packages/desktop/' + f),
}

/** The host imports its siblings as ../core and ../adapters, so compile from that layout. */
export function stageSources(stage) {
  for (const file of [...sources.core, ...sources.planner]) cpSync(file, join(stage, file.slice('packages/'.length)))
  cpSync('packages/daemon/src', join(stage, 'daemon'), { recursive: true })
}

export function copyAssets(out) {
  for (const name of ['SKILL.md', 'hermes.py'])
    cpSync('packages/adapters/planner/' + name, join(out, 'adapters/planner', name))
  for (const file of sources.desktop) cpSync(file, join(out, 'web', file.slice('packages/desktop/'.length)))
  // The host's own entry page replaces the standalone desktop one.
  cpSync('packages/daemon/web', join(out, 'web'), { recursive: true })
}
