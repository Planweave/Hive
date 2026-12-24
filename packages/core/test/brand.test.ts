import { expect, test } from 'vitest'
import { BRAND } from '../src/brand.js'

test('产品名集中在一处，应用标识由它派生', () => {
  expect(BRAND.name).toBe('Hive')
  expect(BRAND.appId).toBe('dev.hive.app')
})
