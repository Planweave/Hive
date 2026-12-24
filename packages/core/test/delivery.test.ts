import { expect, test } from 'vitest'
import { Board } from '../src/board.js'
import { MemoryStore } from '../src/store.js'

const user = { role: 'user', id: 'me' } as const
const chief = { role: 'chief', id: 'chief' } as const
const w1 = { role: 'worker', id: 'w1' } as const

function setup() {
  const store = new MemoryStore()
  const board = new Board(store)
  const plan = board.createPlan(user, { name: 'NAS 学习应用', kind: 'project' })
  const item = board.addItem(user, plan, { title: '上传和随手记', kind: 'code' })
  return { store, board, plan, item }
}
const packet = (goal: string) => ({ goal, scope: '只改上传页', acceptance: '能上传并看到记录' })

test('任务包每次修改都升版本，并带上当前有效的决定', () => {
  const { board, item } = setup()
  board.recordDecision(user, item, { category: 'scope', object: 'notes', choice: '要做随手记' })
  expect(board.issuePacket(chief, item, packet('做上传'))).toBe(1)
  expect(board.issuePacket(chief, item, packet('做上传和随手记'))).toBe(2)
  expect(board.delivery(item).latest).toMatchObject({ version: 2, goal: '做上传和随手记', decisions: ['notes=要做随手记'] })
})

test('执行者确认的版本落后于最新版本时标记为按旧范围工作', () => {
  const { board, item } = setup()
  board.issuePacket(chief, item, packet('做上传'))
  board.ackPacket(w1, item, { version: 1, state: 'working' })
  expect(board.delivery(item).runs).toEqual([{ worker: 'w1', version: 1, state: 'working', stale: false }])
  board.issuePacket(chief, item, packet('做上传和随手记'))
  expect(board.delivery(item).runs[0]).toMatchObject({ version: 1, stale: true })
  board.ackPacket(w1, item, { version: 2, state: 'read' })
  expect(board.delivery(item).runs[0]).toEqual({ worker: 'w1', version: 2, state: 'read', stale: false })
})

test('执行者不能确认一个不存在的版本', () => {
  const { board, item } = setup()
  board.issuePacket(chief, item, packet('做上传'))
  expect(() => board.ackPacket(w1, item, { version: 5, state: 'read' })).toThrow(/版本/)
})

test('同一个原因卡住的多件事在首页只算一条，恢复后各自继续', () => {
  const { board, plan, item } = setup()
  const other = board.addItem(user, plan, { title: '另一件事', kind: 'research' })
  const halt = { type: 'waiting', reason: 'ZCode 额度用完', resume: '额度恢复' } as const
  board.halt(chief, item, halt)
  board.halt(chief, other, halt)
  expect(board.blockers()).toEqual([{ reason: 'ZCode 额度用完', resume: '额度恢复', itemIds: [item, other] }])
  board.resume(chief, item)
  expect(board.blockers()[0]?.itemIds).toEqual([other])
})

test('搁置和放弃不算共同卡点', () => {
  const { board, item } = setup()
  board.halt(user, item, { type: 'abandoned', reason: '方向变了', resume: '不恢复' })
  expect(board.blockers()).toEqual([])
})

test('由事件日志重建后，送达状态一致', () => {
  const { store, board, item } = setup()
  board.issuePacket(chief, item, packet('做上传'))
  board.ackPacket(w1, item, { version: 1, state: 'read' })
  expect(new Board(store).delivery(item)).toEqual(board.delivery(item))
})
