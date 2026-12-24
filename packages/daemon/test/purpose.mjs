import {node,mock} from './fixture.mjs'
export const item=(title,depends,purpose,capability='ai.compose')=>({
  ...node(title,depends,purpose==='material'?'交付':'反馈'),purpose,capability,
})
const personal=(depends)=>item('本人补材料',depends,'none','human.choose')
const gate=(depends)=>item('本人签收',depends,'none','human.signoff')
const check=(i)=>item('核对成品 '+i,[i],'check','verify.review')
export const scenarios = {
  gate:[item('撰写',[],'deliverable'),gate([1]),personal([2])],
  human:[item('素材',[],'material'),item('成稿',[1],'deliverable'),personal([2])],
  check:[item('素材',[],'material'),item('成稿',[1],'deliverable'),check(2)],
  checkedGate:[item('素材',[],'material'),item('成稿',[1],'deliverable'),check(2),gate([3])],
  parallel:[item('素材',[],'material'),item('成稿甲',[1],'deliverable'),item('成稿乙',[1],'deliverable'),
    check(2),check(3),gate([4,5])],
  material:[item('仅素材',[],'material'),personal([1])],
  noDelivery:[item('仅素材',[],'material'),personal([1])],
}

export function purposeModel(scenario,calls=[]){
  let planned=0
  const compose=async prompt=>{
    const {instruction}=JSON.parse(prompt.split('\n').at(-1))
    calls.push(instruction)
    return {text:'【模拟】'+instruction+' · 第 '+calls.length+' 次生成'}
  }
  const initial=mock(scenarios[scenario],compose,scenario==='noDelivery'?'outcome':'delivery')
  const replacement=mock([item('补写成稿',[],'deliverable')],compose)
  return (prompt,schema,...args)=>{
    if(schema.properties.nodes && ++planned>1 && scenario==='material') return replacement(prompt,schema,...args)
    return initial(prompt,schema,...args)
  }
}
