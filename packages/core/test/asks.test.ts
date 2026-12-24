import { expect, test } from 'vitest'
import { Board } from '../src/board.js'
import { MemoryStore } from '../src/store.js'

const user = { role: 'user', id: 'me' } as const
const chief = { role: 'chief', id: 'chief' } as const

function setup() {
  const store = new MemoryStore()
  const board = new Board(store)
  const plan = board.createPlan(user, { name: '头像', kind: 'project' })
  const item = board.addItem(user, plan, { title: '统一头像', kind: 'research' })
  return { store, board, plan, item }
}
/** 提问并要求它确实进入了待判断列表。 */
function raise(board: Board, input: Parameters<Board['raiseAsk']>[1]): string {
  const r = board.raiseAsk(chief, input)
  if (!r.askId) throw new Error('请求被自动处理了，没有进入列表')
  return r.askId
}
const ask = (itemId: string, over: object = {}) => ({
  itemId,
  category: 'merge-after-verify',
  object: 'repo:app',
  question: '验收通过，合入并备份吗？',
  materials: ['diff.patch'],
  options: ['合入并备份', '先不合'],
  recommendation: { option: '合入并备份', reason: '范围没变' },
  impact: '不回答的话这件事停在待签收',
  ...over,
})

test('缺材料、缺建议或缺影响的判断请求到不了用户面前', () => {
  const { board, item } = setup()
  expect(() => board.raiseAsk(chief, ask(item, { materials: [] }))).toThrow(/材料/)
  expect(() => board.raiseAsk(chief, ask(item, { impact: ' ' }))).toThrow(/影响/)
  expect(() => board.raiseAsk(chief, ask(item, { recommendation: { option: '别的', reason: 'x' } }))).toThrow(/建议/)
  expect(board.needsYou()).toEqual([])
  board.raiseAsk(chief, ask(item, { recommendation: 'none' }))
  expect(board.needsYou()).toHaveLength(1)
})

test('同一件事重复提问合并成一条并更新，不新开', () => {
  const { board, item } = setup()
  const a = board.raiseAsk(chief, ask(item))
  const b = board.raiseAsk(chief, ask(item, { materials: ['diff.patch', 'shot.png'] }))
  expect(b).toEqual({ askId: a.askId, status: 'merged' })
  expect(board.needsYou()).toHaveLength(1)
  expect(board.needsYou()[0]).toMatchObject({ count: 2, materials: ['diff.patch', 'shot.png'] })
})

test('用户说看不到材料是退回，不算答复；补充后重新回到列表', () => {
  const { board, item } = setup()
  const askId = raise(board, ask(item))
  board.returnAsk(user, askId, '看不到 diff')
  expect(board.needsYou()).toEqual([])
  expect(board.decisions(item)).toEqual([])
  board.raiseAsk(chief, ask(item, { materials: ['diff.html'] }))
  expect(board.needsYou().map((a) => a.id)).toEqual([askId])
})

test('后来的决定替代先前的，看板只把最新的当作有效', () => {
  const { board, item } = setup()
  const q = { category: 'style', object: 'avatar', options: ['单色', '五色'], recommendation: 'none' as const }
  const a1 = raise(board, ask(item, { ...q, question: '头像用什么配色？' }))
  const d1 = board.answerAsk(user, a1, { choice: '单色', scope: 'once' })
  const d2 = board.recordDecision(user, item, { category: 'style', object: 'avatar', choice: '五色' })
  const all = board.decisions(item)
  expect(all.find((d) => d.id === d1)).toMatchObject({ status: 'superseded', supersededBy: d2 })
  expect(all.filter((d) => d.status === 'active').map((d) => d.choice)).toEqual(['五色'])
})

test('有效决定没有对应的交付依据时不能签收', () => {
  const { board, item } = setup()
  board.recordDecision(user, item, { category: 'style', object: 'avatar', choice: '单色' })
  const d2 = board.recordDecision(user, item, { category: 'style', object: 'avatar', choice: '五色' })
  board.advance(chief, item, 'running')
  board.advance(chief, item, 'selfTested', { ref: 'a.png', by: 'w1' })
  board.advance(chief, item, 'verified', { ref: 'check.md', by: 'w2' })
  expect(() => board.advance(user, item, 'signedOff')).toThrow(/五色/)
  board.coverDecision(chief, d2, { ref: 'five-colors.png', by: 'w2' })
  board.advance(user, item, 'signedOff')
  expect(board.item(item).step).toBe('signedOff')
})

test('选“以后都这样”生成偏好，之后同类请求自动处理并留下决定', () => {
  const { board, plan, item } = setup()
  const askId = raise(board, ask(item))
  board.answerAsk(user, askId, { choice: '合入并备份', scope: 'always' })
  const other = board.addItem(user, plan, { title: '另一件事', kind: 'code' })
  const r = board.raiseAsk(chief, ask(other))
  expect(r.status).toBe('auto')
  expect(board.needsYou()).toEqual([])
  expect(board.decisions(other)).toMatchObject([{ choice: '合入并备份', by: 'preference', status: 'active' }])
})

test('对象不同的请求不会被偏好自动处理', () => {
  const { board, plan, item } = setup()
  const askId = raise(board, ask(item))
  board.answerAsk(user, askId, { choice: '合入并备份', scope: 'always' })
  const other = board.addItem(user, plan, { title: '另一个仓库', kind: 'code' })
  expect(board.raiseAsk(chief, ask(other, { object: 'repo:other' })).status).toBe('open')
})

test('主理人提议的偏好要用户确认才生效，停用后不再生效', () => {
  const { board, item } = setup()
  const p = board.proposePreference(chief, { category: 'merge-after-verify', object: 'repo:app', choice: '合入并备份' })
  expect(board.raiseAsk(chief, ask(item)).status).toBe('open')
  expect(() => board.confirmPreference(chief, p)).toThrow(/用户/)
  board.confirmPreference(user, p)
  expect(board.preferences().find((x) => x.id === p)?.status).toBe('active')
  board.disablePreference(user, p)
  expect(board.preferences().find((x) => x.id === p)?.status).toBe('disabled')
})

test('由事件日志重建后，请求、决定和偏好都一致', () => {
  const { store, board, item } = setup()
  const askId = raise(board, ask(item))
  board.answerAsk(user, askId, { choice: '合入并备份', scope: 'always' })
  const again = new Board(store)
  expect(again.decisions(item)).toEqual(board.decisions(item))
  expect(again.preferences()).toEqual(board.preferences())
  expect(again.needsYou()).toEqual(board.needsYou())
})
