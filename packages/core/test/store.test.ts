import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import { MemoryStore, SqliteStore } from '../src/store.js'

test('内存日志按写入顺序编号并原样读回', () => {
  const s = new MemoryStore()
  const a = s.append({ type: 'x', at: 1, actor: 'user', data: { n: 1 } })
  const b = s.append({ type: 'y', at: 2, actor: 'chief', data: { n: 2 } })
  expect([a.seq, b.seq]).toEqual([1, 2])
  expect(s.all().map((e) => e.type)).toEqual(['x', 'y'])
})

test('SQLite 日志关闭后重新打开，事件和顺序都还在', () => {
  const file = join(mkdtempSync(join(tmpdir(), 'hive-')), 'log.db')
  const s1 = new SqliteStore(file)
  s1.append({ type: 'x', at: 1, actor: 'user', data: { text: '五色' } })
  s1.append({ type: 'y', at: 2, actor: 'chief', data: { list: [1, 2] } })
  s1.close()
  const s2 = new SqliteStore(file)
  expect(s2.all()).toEqual([
    { seq: 1, type: 'x', at: 1, actor: 'user', data: { text: '五色' } },
    { seq: 2, type: 'y', at: 2, actor: 'chief', data: { list: [1, 2] } },
  ])
  expect(s2.append({ type: 'z', at: 3, actor: 'user', data: {} }).seq).toBe(3)
  s2.close()
})
