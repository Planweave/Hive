import { createHash } from 'node:crypto'
import { expect, it, describe } from 'vitest'
import { planner, toProgress, type DraftMaterial } from './planner.ts'

const name='【模拟】比较'
const node={title:name,instruction:'核对',minutes:2,policy:'探索',why:'整理',gate:'核实',capability:'ai.compose',choices:[] as string[],
  seconds:0,modelTier:'cheap',depends:[] as number[],purpose:'material'}
const raw={name,goal:name,success:'交付',mode:'delivery',minutes:6,limitation:'',hardConstraints:[],nodes:[
  node,{...node,depends:[1],capability:'human.choose',choices:['甲','乙'],purpose:'none',researchEvidenceNodeIds:['n1']},
  {...node,title:'成品',depends:[2],purpose:'deliverable'},
]}
const sim=(value:unknown)=>({model:'fixture',cost:null,session:null,usage:null,value})
const make=()=>planner(async()=>sim(raw))
const fields=(d:Awaited<ReturnType<ReturnType<typeof make>['plan']>>)=>toProgress(d).hardConstraints?.map(r=>[r.field,r.value]).sort()??[]
const both=[['到账天数',0],['月费',200]]
describe('Q03 逐项读取明确要求',()=>{
  for(const text of ['月费不超过200元并必须当天到账','必须当天到账并月费不超过200元','月费不超过 200 元，同时必须当日到账',
    '必须当天到账以及月费最多200元','月费上限为200元且必须当天到账','月费不得超过200元、必须当天到账',
    '月费≤200元并且必须T+0到账','月费不能超过200元还要必须当天到账','月费不超过200元 必须当天到账',
    '月费不超过200元，必须当天到账','月费控制在200元以内和必须当天到账','月费200元以内，同时需当日到账']) {
    it(text,async()=>{
      const p=make()
      try {
        const d=await p.plan(name+'。'+text)
        expect(fields(d)).toEqual(both)
        expect(d.hardConstraints?.every(c=>text.includes(c.label))).toBe(true)
        expect(d.validation.canConfirm).toBe(true)
        expect(p.confirm(d).approved).toBeTruthy()
      }finally{p.close()}
    })
  }
  it('并列限价与工期没有依赖报价领域的特殊顺序',async()=>{
    const p=make()
    try {
      const d=await p.plan('【模拟】比较制造商。工期不超过3天并单价不超过50元')
      expect(fields(d)).toEqual([['单价',50],['工期',3]])
      expect(fields(await p.revise('取消单价对比图'))).toEqual(fields(d))
      expect(fields(await p.revise('去掉单价上限'))).toEqual([['工期',3]])
    }finally{p.close()}
  })
  it('图表变更不放松要求，随后明确删除、换为偏好再添加和复核',async()=>{
    const p=make()
    try {
      await p.plan(name+'。月费不超过200元，必须当天到账')
      for (const text of ['取消月费对比图','删除到账限制说明图','不要取消月费上限','把月费放到图表中']) {
        expect(fields(await p.revise(text))).toEqual(both)
      }
      expect(fields(await p.revise('取消月费上限'))).toEqual([['到账天数',0]])
      expect(fields(await p.revise('把当天到账改为偏好'))).toEqual([])
      expect(fields(await p.revise('修改标题'))).toEqual([])
      expect(fields(await p.revise('必须当天到账并月费不超过200元'))).toEqual(both)
      expect(fields(await p.revise('月费不超过200元仅作为偏好'))).toEqual([['到账天数',0]])
    }finally{p.close()}
  })
  it('同轮撤回不复活，随后恢复按最新值，撤回后仅改标题仍为空', async()=>{
    const p=make()
    try {
      const d=await p.plan(name+'。必须当天到账，取消到账限制')
      expect(fields(d)).toEqual([])
      expect(fields(await p.revise('修改标题'))).toEqual([])
      expect(fields(await p.revise('月费不超过200元，取消月费上限，改为月费不超过50元'))).toEqual([['月费',50]])
      const cleared=await p.revise('月费不超过80元，撤回月费上限')
      expect(toProgress(cleared).hardConstraints).toEqual([])
      p.confirm(cleared)
    }finally{p.close()}
  })
  for(const text of ['月费不超过200元或必须当天到账','月费不超过200元并月费不超过300元','必须当天到账并工期必须很短',
    '价格不得高于若干元','月费不超过200元或300元','月费不超过200元并且必须可以开票']) {
    it('不确定时保留原话并澄清 '+text, async()=>{
      const p=make()
      try{
        const d=await p.plan(name+'。'+text)
        expect(d.validation).toMatchObject({canConfirm:false,status:'needs_clarification',errorCode:'HARD_CONSTRAINT_REQUIRED'})
        expect(d.validation.question).toContain(text.includes('或')?text:text.split(/并且|并/).at(-1))
        expect(()=>p.confirm(d)).toThrow('VALIDATION_REQUIRED')
        expect(p.counts().executionCount).toBe(0)
      }finally{p.close()}
    })
  }
  it('不把可选偏好升级为硬条件，不漏掉同行的明确要求',async()=>{
    const p=make()
    try{expect(fields(await p.plan(name+'。希望月费不超过200元并必须当天到账'))).toEqual([['到账天数',0]])}finally{p.close()}
  })
})
it('P01 有效补丁和必要增项并存须展示建议并禁止确认',async()=>{
  const suggestion={action:'add',summary:'增加交付清单',reason:'用户要求两件成品',targetNodeId:'n3'}
  const p=planner(async(_,schema)=>'nodes' in (schema as {properties:object}).properties?
    sim({...raw,nodes:[node,raw.nodes[1],{...raw.nodes[2],purpose:undefined}]}):
    sim({ambiguous:false,question:'',choices:[],patches:[{nodeIndex:3,purpose:'deliverable'}],suggestions:[suggestion],reason:'增项'}))
  try{
    const d=await p.plan(name)
    expect(d.validation).toMatchObject({status:'needs_revision',repairCount:1,canConfirm:false,suggestions:[suggestion]})
    expect(d.nodes).toHaveLength(3)
    expect(toProgress(d).validation.canConfirm).toBe(false)
    expect(()=>p.confirm(d)).toThrow('VALIDATION_REQUIRED')
    expect(p.counts()).toMatchObject({repairCalls:1,executionCount:0})
  }finally{p.close()}
})
it('U04 两件明确成品须同属一图，不接受孤支、无归属素材、重复、非法或循环依赖',async()=>{
  const a={...node,title:'清单',depends:[1],purpose:'deliverable'}
  for (const b of [{...a,title:'预算',purpose:'material'},a,{...a,title:'预算',depends:[]},{...a,depends:[1,1]},{...a,depends:[4]}]){
    const p=planner(async()=>sim({...raw,nodes:[node,a,b]}))
    try {await expect(p.plan(name)).rejects.toThrow()}finally{p.close()}
  }
})
describe('12-P1 历史引用与原文',()=>{
  const content='SYNTHETIC_BODY'
  const sha256=createHash('sha256').update(content).digest('hex')
  const original={name,id:'m',verified:true}
  async function replan(m:DraftMaterial,materials?:DraftMaterial[]){
    const p=make()
    try{
      return await p.plan(name,{fromSummary:{planId:'legacy',materials:[m]},...(materials?{materials}:{})})
    }finally{p.close()}
  }
  it('仅 ID、无效摘要、原文与摘要冲突均不能借用核实',async()=>{
    for(const data of [original,{...original,sha256:'abc'},{...original,content,sha256:'0'.repeat(64)}]){
      const d=await replan(data)
      expect(d.materials.some(m=>m.verified)).toBe(false)
      expect(d.fromSummary?.materials.some(m=>m.verified)).toBe(false)
    }
  })
  it('明确未核实引用不借用缺省正文，原稿常规省略保留实际输入',async()=>{
    const m={...original,content,sha256,verified:false}
    const p=make()
    try {
      await p.plan(name,{materials:[m]})
      expect((await p.revise('改标题')).materials).toEqual([m])
      const ref={name,id:'m',sha256,verified:false}
      const changed=await p.revise('只保留引用',{materials:[ref]})
      expect(changed.materials).toEqual([ref])
      expect(JSON.stringify(toProgress(changed))).not.toContain(content)
    }finally{p.close()}
  })
  it('未声明核实的上传也不能为仅引用的稿件填回原文',async()=>{
    const p=make()
    try {
      await p.plan(name,{materials:[{id:'m',name,content}]})
      const edited=await p.revise('只留引用',{materials:[{id:'m',name}]})
      expect(edited.materials).toEqual([{id:'m',name,verified:false}])
    }finally{p.close()}
  })
  it('保留可核实正文和摘要，摘要视图不含正文',async()=>{
    for(const m of [{...original,content},{...original,sha256},{...original,sha256,content}]){
      const d=await replan(m)
      expect(d.materials).toEqual([m])
      expect(JSON.stringify(d.fromSummary)).not.toContain(content)
    }
  })
})

it('12-P1 两份同 ID 真实不同摘要分别引用，完整来源的编辑与校验不泄露原文',async()=>{
  const rows=['SYNTHETIC_A','SYNTHETIC_B'].map((content,index)=>({
    name,id:'versioned',verified:true,source:'vault-'+index,content,
    sha256:createHash('sha256').update(content).digest('hex'),
  }))
  const prompts:string[]=[]
  const p=planner(async prompt=>{prompts.push(prompt);return sim(raw)})
  try {
    const refs=rows.map(({name,id,sha256})=>({name,id,sha256}))
    const d=await p.plan(name,{fromSummary:{planId:'old',materials:rows},materials:refs,
      budget:{activeMinutes:15,tokens:4000,usd:2},denyToolTags:['external_write']})
    expect(d.materials).toEqual(rows)
    expect((await p.revise('只保留第二份',{materials:refs.slice(1),budget:{tokens:3000}})).materials).toEqual(rows.slice(1))
    await expect(p.revise('去除限制',{denyToolTags:[]})).rejects.toThrow('REDLINE_RELAXED')
    const revision=p.current().draft!
    expect(revision.budget).toEqual({activeMinutes:15,tokens:3000,usd:2})
    expect(JSON.stringify([prompts,p.callLog(),toProgress(revision).fromSummary])).not.toContain('SYNTHETIC_')
    p.confirm(revision)
  }finally{p.close()}
})
