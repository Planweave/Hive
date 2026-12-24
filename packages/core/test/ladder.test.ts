import { expect, test } from 'vitest'
import { Board } from '../src/board.js'
import { MemoryStore } from '../src/store.js'

const user = { role: 'user', id: 'me' } as const
const chief = { role: 'chief', id: 'chief' } as const
const worker = { role: 'worker', id: 'w1' } as const

function setup(kind: 'code' | 'research' | 'content' = 'code') {
  const store = new MemoryStore()
  const board = new Board(store)
  const plan = board.createPlan(user, { name: '个人 IP', kind: 'ongoing' })
  const item = board.addItem(user, plan, { title: '第一篇', kind })
  return { store, board, plan, item }
}

test('没填的规划显示为未定义；主理人只能起草，用户确认后才生效', () => {
  const { board, plan } = setup()
  expect(board.plan(plan).direction).toBeUndefined()
  board.setPlanning(chief, plan, 'direction', '做真实陪伴记录')
  expect(board.plan(plan).direction).toBeUndefined()
  expect(board.plan(plan).drafts.direction).toBe('做真实陪伴记录')
  board.confirmPlanning(user, plan, 'direction')
  expect(board.plan(plan).direction).toBe('做真实陪伴记录')
})

test('效果数字没有来源不能记录', () => {
  const { board, plan } = setup()
  expect(() => board.recordMetric(chief, plan, { name: '粉丝数', value: 1200, source: '' })).toThrow(/来源/)
  board.recordMetric(chief, plan, { name: '粉丝数', value: 1200, source: '后台截图 a.png' })
  expect(board.plan(plan).metrics['粉丝数']?.value).toBe(1200)
})

test('主理人新增的事项要用户确认后才能开始', () => {
  const { board, plan } = setup()
  const item = board.addItem(chief, plan, { title: '拆出来的事', kind: 'research' })
  expect(() => board.advance(chief, item, 'running')).toThrow(/确认/)
  board.confirmItem(user, item)
  board.advance(chief, item, 'running')
  expect(board.item(item).step).toBe('running')
})

test('不能跳步，没有依据不能推进', () => {
  const { board, item } = setup()
  expect(() => board.advance(chief, item, 'selfTested', { ref: 'log.txt', by: 'w1' })).toThrow(/跳/)
  board.advance(chief, item, 'running')
  expect(() => board.advance(chief, item, 'selfTested')).toThrow(/依据/)
  board.advance(chief, item, 'selfTested', { ref: 'log.txt', by: 'w1' })
  expect(board.item(item).step).toBe('selfTested')
})

test('执行者不能自己改看板状态', () => {
  const { board, item } = setup()
  expect(() => board.advance(worker, item, 'running')).toThrow(/执行者/)
})

test('独立复验不能由自测的同一个执行者完成，签收只能是用户', () => {
  const { board, item } = setup()
  board.advance(chief, item, 'running')
  board.advance(chief, item, 'selfTested', { ref: 'log.txt', by: 'w1' })
  expect(() => board.advance(chief, item, 'verified', { ref: 'v.txt', by: 'w1' })).toThrow(/独立/)
  board.advance(chief, item, 'verified', { ref: 'v.txt', by: 'w2' })
  expect(() => board.advance(chief, item, 'signedOff')).toThrow(/用户/)
  board.advance(user, item, 'signedOff')
  expect(board.item(item).step).toBe('signedOff')
})

test('事项类型决定终点：调研到签收为止，内容类之后是发布和回看', () => {
  expect(setup('research').board.ladder('research').at(-1)).toBe('signedOff')
  expect(setup('content').board.ladder('content').slice(-2)).toEqual(['published', 'reviewed'])
  expect(setup().board.ladder('code').slice(-3)).toEqual(['merged', 'backedUp', 'deployed'])
})

test('等待、搁置、放弃必须写原因和恢复条件，停住时不能推进', () => {
  const { board, item } = setup()
  expect(() => board.halt(chief, item, { type: 'waiting', reason: '', resume: '' })).toThrow(/原因/)
  board.halt(chief, item, { type: 'shelved', reason: '先做别的', resume: '12/20 复查' })
  expect(board.item(item).halt?.type).toBe('shelved')
  expect(() => board.advance(chief, item, 'running')).toThrow(/停住/)
  board.resume(user, item)
  board.advance(chief, item, 'running')
})

test('由同一份事件日志重建出相同的看板', () => {
  const { store, board, plan, item } = setup()
  board.advance(chief, item, 'running')
  const again = new Board(store)
  expect(again.item(item)).toEqual(board.item(item))
  expect(again.plan(plan)).toEqual(board.plan(plan))
})
