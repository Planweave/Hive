import { DatabaseSync } from 'node:sqlite'

/** 看板上的一切变化都先成为一条事件。状态只由事件推导，所以每个状态都能追溯到依据。 */
export interface NewEvent {
  type: string
  at: number
  actor: string
  data: Record<string, unknown>
}
export interface StoredEvent extends NewEvent {
  seq: number
}
export interface EventStore {
  append(e: NewEvent): StoredEvent
  all(): StoredEvent[]
}

export class MemoryStore implements EventStore {
  #events: StoredEvent[] = []
  append(e: NewEvent): StoredEvent {
    const stored = { seq: this.#events.length + 1, ...structuredClone(e) }
    this.#events.push(stored)
    return stored
  }
  all(): StoredEvent[] {
    return structuredClone(this.#events)
  }
}

export class SqliteStore implements EventStore {
  #db: DatabaseSync
  constructor(file: string) {
    this.#db = new DatabaseSync(file)
    this.#db.exec(
      'CREATE TABLE IF NOT EXISTS events (seq INTEGER PRIMARY KEY AUTOINCREMENT, type TEXT NOT NULL, at INTEGER NOT NULL, actor TEXT NOT NULL, data TEXT NOT NULL)',
    )
  }
  append(e: NewEvent): StoredEvent {
    const r = this.#db
      .prepare('INSERT INTO events (type, at, actor, data) VALUES (?, ?, ?, ?)')
      .run(e.type, e.at, e.actor, JSON.stringify(e.data))
    return { seq: Number(r.lastInsertRowid), ...e }
  }
  all(): StoredEvent[] {
    const rows = this.#db.prepare('SELECT seq, type, at, actor, data FROM events ORDER BY seq').all()
    return rows.map((r) => ({
      seq: Number(r.seq),
      type: String(r.type),
      at: Number(r.at),
      actor: String(r.actor),
      data: JSON.parse(String(r.data)) as Record<string, unknown>,
    }))
  }
  close(): void {
    this.#db.close()
  }
}
