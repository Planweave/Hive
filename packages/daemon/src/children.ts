import { spawnSync } from 'node:child_process'

function descendants() {
  const ps = spawnSync('ps', ['-axo', 'pid=,ppid='], { encoding: 'utf8' })
  const rows = (ps.stdout ?? '').trim().split('\n').map((line) => line.trim().split(/\s+/).map(Number))
  const found = new Set([process.pid])
  let size = 0
  while (size !== found.size) {
    size = found.size
    for (const [pid, parent] of rows) if (pid !== ps.pid && found.has(parent!)) found.add(pid!)
  }
  found.delete(process.pid)
  return found
}

function signal(pid: number, name: NodeJS.Signals) {
  try {
    process.kill(pid, name)
  } catch {
    // It has already exited.
  }
}

/**
 * End every model turn this host started. A turn is an interpreter with its own CLI child,
 * which would otherwise be orphaned and keep using quota. Pause the tree until no new
 * process appears, so none can be started between listing and killing.
 */
export function killChildren() {
  const paused = new Set<number>()
  for (;;) {
    const fresh = [...descendants()].filter((pid) => !paused.has(pid))
    if (!fresh.length) break
    for (const pid of fresh) {
      signal(pid, 'SIGSTOP')
      paused.add(pid)
    }
  }
  for (const pid of paused) signal(pid, 'SIGKILL')
}
