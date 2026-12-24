import { execFile } from 'node:child_process'
import { mkdtempSync } from 'node:fs'
import { readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

export const tiers = ['cheap', 'medium', 'strong'] as const
export type Tier = (typeof tiers)[number]
export type Model = (
  prompt: string,
  schema: object,
  tier: Tier,
) => Promise<{
  value: unknown
  model: string
  session: string | null
  usage: Record<string, number> | null
  cost: number | null
}>

export function modelFor(tier: Tier, mapping: Partial<Record<Tier, string>> = {}) {
  return mapping[tier] ?? 'gpt-6.2-sol'
}

// Only the local adapter can create a trusted error with billing metadata.
// An arbitrary provider exception (or model JSON) cannot supply a call id.
class HermesFailure extends Error {
  readonly meta: Omit<Awaited<ReturnType<Model>>, 'value'>
  constructor(code: string, model: string, session: unknown, usage: unknown) {
    super(code)
    const entries = Object.entries(usage && typeof usage === 'object' ? usage : {})
      .filter(([name, n]) => ['input_tokens', 'cached_input_tokens', 'output_tokens'].includes(name) &&
        Number.isSafeInteger(n) && n >= 0)
    this.meta = { model, session: typeof session === 'string' ? session : null,
      usage: entries.length ? Object.fromEntries(entries) : null, cost: null }
  }
}

export function failedTurn(error: unknown) {
  return error instanceof HermesFailure ? error.meta : undefined
}

export function hermes(
  mapping: Partial<Record<Tier, string>> = {},
  python = join(import.meta.dirname, '.venv/bin/python'),
  timeoutMs = 210000,
): Model {
  return async (prompt, schema, tier) => {
    // Do not yield between the synchronous start guard and spawning the turn.
    const cwd = mkdtempSync(join(tmpdir(), 'hive-turn-'))
    try {
      const model = modelFor(tier, mapping)
      const env = {
        HOME: process.env.HOME,
        PATH: process.env.PATH,
        NO_PROXY: '127.0.0.1',
        TMPDIR: cwd,
        LANG: 'en_US.UTF-8',
        PYTHONDONTWRITEBYTECODE: '1',
      }
      await new Promise<void>((resolve, reject) => {
        const child = execFile(
          python,
          [join(import.meta.dirname, 'hermes.py')],
          { cwd, env, timeout: timeoutMs },
          (err) => {
            if (!err) return resolve()
            if (err.code === 'ENOENT') return reject(new Error('HERMES_MISSING'))
            if (err.killed || err.signal === 'SIGTERM') return reject(new Error('TIMEOUT'))
            return reject(new Error('HERMES_UNAVAILABLE'))
          },
        )
        child.stdin!.on('error', () => {}).end(JSON.stringify({ prompt, schema, model }))
      })
      const response = JSON.parse(await readFile(join(cwd, 'result.json'), 'utf8'))
      if (response.error) throw new HermesFailure(response.error, model, response.session, response.usage)
      return response
    } finally {
      await rm(cwd, { recursive: true, force: true })
    }
  }
}
