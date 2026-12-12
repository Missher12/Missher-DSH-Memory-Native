import assert from 'node:assert/strict'
import test from 'node:test'
import { temporaryRoot } from './temporary-root.js'
import { MemoryStore } from '../host/store.js'
import { MemoryIndex } from '../host/search.js'
import { buildRecord } from '../host/records.js'
import { listMemories } from '../host/remote-contract.js'
import { deriveProjectBrief } from '../host/project-brief.js'

const key='panel-paging', scope={scope:'project',projectKey:key}, now=1_760_000_000_000
function records(n) {
  return Array.from({length:n},(_,i)=>{
    const {record}=buildRecord({...scope,kind:['fact','decision','episode','preference'][i%4],
      topic:['constructor','__proto__','项目甲','项目乙',null][i%5],content:'编号 '+i+' 的项目备份快照通过了检查。',
      confidence:.91,status:i%6===2?'candidate':'active',pinned:i%3===0,
      validFrom:i%8===1?now+10:null,validTo:i%7===4?now+20:null},{id:'mem_paging_'+i,now:now+i%19})
    assert.ok(record)
    return record
  })
}

test('list and project pages reuse one ordering until a write, expiry or external refresh',t=>{
  const root=temporaryRoot(t,'panel-views-')
  const store=new MemoryStore({root}).open()
  store.appendBatch(records(160))
  const fresh={root,list(_scope,_key,{includeDeleted}={}) {
    return [...store.recordsInScope('project',key)].filter(r=>includeDeleted || r.status!=='deleted')
      .sort((a,b)=>b.updatedAt-a.updatedAt)
  },listProjects:store.listProjects.bind(store)}
  const view=store.orderedView('project',key)
  const brief=(target,topic,offset,at)=>deriveProjectBrief(target,{projectKey:key,topic,offset,limit:9,directory:true,now:at})
  const list=(target,topic,offset)=>listMemories({store:target},{...scope,kind:'decision',topic,offset,limit:9})
  function check(at) {
    for(const topic of [undefined,'项目甲','__proto__','constructor','项目乙']) {
      for (const offset of [0,9,54,150]){
        const b=brief(store,topic,offset,at),page=list(store,topic,offset)
        assert.deepEqual(b,brief(fresh,topic,offset,at))
        assert.deepEqual(page,list(fresh,topic,offset))
        assert.equal(Object.values(page.topicCounts).reduce((a,b)=>a+b,0),page.kindCounts.decision)
        page.items.splice(0);page.topicCounts.constructor=-5;b.directory.splice(0);b.sections.length=0
      }
    }
  }
  for(const at of [now,now+9,now+10,now+19,now+20,now-1])check(at)
  assert.equal(store.orderedView('project',key),view)
  store.list('project',key).reverse()
  assert.deepEqual(store.list('project',key,{limit:80}),fresh.list().slice(0,80))
  store.update('mem_paging_1',{topic:'项目乙',status:'archived'},[scope])
  check(now+1)
  const peer=new MemoryStore({root}).open()
  peer.remove('mem_paging_5',[scope])
  store.refreshScope('project',key)
  check(now+30)
  assert.deepEqual(store.list('project',key,{limit:80}),fresh.list().slice(0,80))
  store.compact('project',key)
  check(now+30)
  const scopes = new Map(store.snapshot())
  store.reset()
  check(now)
  store.restore(scopes)
  check(now)
})

test('ranked pages stay identical to a cold index across mutable results, time travel and revocations',()=>{
  const rows=records(96), index=new MemoryIndex().rebuild(rows)
  const options={projectKey:key,limit:12}
  for (let i=0;i<36;i++) {
    const opts={...options,offset:(i%3)*12,now:now+[0,10,19,20,25,-1][i%6],includeExpired:i%5===3}
    const expected=new MemoryIndex().rebuild(rows).searchPage('项目备份',opts)
    const observed=index.searchPage('项目备份',opts)
    assert.deepEqual(observed,expected)
    observed.hits.splice(0);observed.kindCounts.fact=10000;observed.topicCounts.constructor=-7
    assert.deepEqual(index.searchPage('项目备份',opts),expected)
    assert.equal(Object.values(expected.topicCounts).reduce((a,b)=>a+b,0),expected.total)
    const reject=expected.hits[0]?.record.id
    for(const prop of ['eligible','acceptRanked']) {
      const filtered=index.search('项目备份',{...opts,[prop]:r=>r.id!==reject})
      assert.ok(filtered.every(hit=>hit.record.id!==reject))
    }
    if(i===8){const old=rows.shift();index.remove(old.id)}
    if(i===12){const r=rows[15]={...rows[15],revision:2,status:'archived'};index.upsert(r)}
    if(i===15) index.restore(new MemoryIndex().rebuild(rows).snapshot())
  }
  index.clear()
  assert.deepEqual(index.search('项目备份',options),[])
})
