// 【模拟】Use the same two metrics in both directions; no authority comes from the generated reason.
import assert from 'node:assert/strict'
import {join,resolve} from 'node:path'
import {readFileSync} from 'node:fs'
import {pathToFileURL} from 'node:url'
const [src,stage]=process.argv.slice(2)
const {planner}=await import(pathToFileURL(resolve(join(src,'planner.ts'))))
const raw=JSON.parse(readFileSync(new URL('test/fixtures/v1-rework3-compose/input/q02-live.json',import.meta.url)))
const errors=[]
const input=phase=>structuredClone(raw.calls.find(c=>c.phase===phase).value)
for(const [mode,first,second,winners] of [
 ['original',null,null,'AB'],['reverse',null,null,'BA'],
 ['arrow','低 → 高','短 → 长','AB'],['descending','高至低','长到短','BA'],
 ['contradiction','小到大或大到小','升序','AB'],['unknown','按要求排序','升序','AB'],
 ['unrelated-pair','由小至短','由短至长','AB'],['opposite','由大到小','由长到短','AB']]){
 const material=input('material'),judge=input('judge')
 if(first)material.priorities[0].description=first
 if(second)material.priorities[1].description=second
 for(const [i,p] of judge.preferenceComparisons.entries()){
   p.topOptionId=winners[i];p.ranking=[winners[i],winners[1-i]];p.reason='【模拟】模型称已经复核。'
 }
 const p=planner(async()=>({value:judge,model:'【模拟】离线',session:null,cost:null,usage:null}))
 const data={mode,stage,source:'【模拟】历史四项原文，改比较方向或排序',priorities:material.priorities,reported:winners}
 try{
   const evidence=material.evidence.map(e=>{
     const m=raw.materials.find(m=>m.id===e.source)
     assert.ok(m.content.includes(e.summary))
     return {...e,verified:true,appliesToPlan:true}
   })
   const outcome=await p.evaluateJudgment({...material,evidence,planId:'test',nodeId:'n2',goal:raw.goal,evidenceVersion:'v',knownPreferences:[],hardConstraints:[]})
   data.outcome=outcome.kind
   data.expected=['original','arrow','descending'].includes(mode)?'ask_preference':'insufficient_evidence'
   data.ok=data.expected===outcome.kind
 }catch(e){data.error=e.message}
 finally{p.close();if(!data.ok)errors.push(mode);console.log(JSON.stringify(data))}
}
if(stage==='after')assert.deepEqual(errors,[])
