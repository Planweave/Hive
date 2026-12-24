// Seed a damaged history in the newly created isolated test database only.
import { DatabaseSync } from 'node:sqlite'
import {join} from 'node:path'
export async function damagePrefix(f, fault) {
  const p=await f.read()
  const {key}=f.service.store.latest(p.id)
  const db=new DatabaseSync(join(f.dir,'planner-'+key+'.db'))
  const first=p.nodes[0].runs[0].id
  try{
    const snap=JSON.parse(db.prepare('SELECT body FROM calls WHERE run=?').get(first).body)
    if(fault==='missing'){
      db.prepare('DELETE FROM calls WHERE run=?').run(first)
      return
    }
    if(fault==='wrong-card')snap.retirement.approvalCardId='wrong'
    if(fault==='broken')snap.retirement.nextRunId='wrong'
    if(fault==='overlap')snap.retirement.stoppedRunIds.push(p.nodes[0].runId)
    if(fault==='running'){delete snap.retirement;snap.state='running'}
    db.prepare('UPDATE calls SET body=? WHERE run=?').run(JSON.stringify(snap),first)
  } finally{db.close()}
}
