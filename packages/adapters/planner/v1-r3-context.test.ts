import { describe, expect, it } from 'vitest'
import { supportsMeasurement } from './judgment.ts'

describe('Q04 同一摘录内的指标和值不可互换',()=>{
  const row={id:'price',source:'q',optionId:'B',metric:'月费',value:300,unit:'元',definition:'含税',
    summary:'工具B 月费300元（含税）、开户费100元（一次性）'}
  it('同一摘录两项均可按各自实测值核对',()=>{
    expect(supportsMeasurement(row,'工具B')).toBe(true)
    expect(supportsMeasurement({...row,metric:'开户费',value:100,definition:'一次性'},'工具B')).toBe(true)
  })
  it('拒绝误把开户费的数值给月费，不能通过摘录内任意匹配',()=>{
    expect(supportsMeasurement({...row,value:100},'工具B')).toBe(false)
    expect(supportsMeasurement({...row,definition:'一次性'},'工具B')).toBe(false)
    expect(supportsMeasurement({...row,value:30},'工具B')).toBe(false)
    expect(supportsMeasurement({...row,metric:'monthly_fee'},'工具B')).toBe(false)
    expect(supportsMeasurement({...row,unit:'天'},'工具B')).toBe(false)
  })
  it('原文仅含同名其他候选、错口径或多行拼接时不采信',()=>{
    expect(supportsMeasurement(row,'工具A')).toBe(false)
    expect(supportsMeasurement({...row,definition:'未税'},'工具B')).toBe(false)
    expect(supportsMeasurement({...row,summary:'工具B 月费300元\n工具A 月费100元（含税）'},'工具B')).toBe(false)
  })
})
