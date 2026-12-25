import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, renameSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { buildRecord } from '../host/records.js'
import { openMemoryRuntime } from '../host/startup.js'

const now = 1780000000000
const scope = {scope:'project',projectKey:'property-qa'}, scopes = [scope]
function fixture(t,count) {
  const root = mkdtempSync(join(tmpdir(),'memory-reader-'))
  t.after(() => rmSync(root,{recursive:true,force:true}))
  const dir = join(root,'projects',scope.projectKey), file = join(dir,'memories.jsonl')
  mkdirSync(dir,{recursive:true})
  const rows = Array.from({length:count},(_,i) => buildRecord({...scope, status:'active',confidence:.96,
    kind:'fact',content:'项目里的记录 marker'+i+'，请在本项目内使用。'}, {now,id:'mem_term_'+i}).record)
  const publish = () => {
    writeFileSync(file+'.new',rows.map(r=>JSON.stringify(r)).join('\n')+'\n')
    renameSync(file+'.new',file)
  }
  publish()
  const open = () => openMemoryRuntime({root,clock:()=>now})
  return {open,rows,publish,file}
}
for (const cached of [false,true]) {
  test('same-revision external replacements update the returned row, eligibility and cache identity, cached='+cached, t=>{
    const {open,rows,publish}=fixture(t,cached?620:20)
    if(cached)open().dispose()
    const rt=open()
    t.after(()=>rt.dispose())
    assert.equal(rt.metrics.cacheHit,cached)
    const ask=i=>rt.search('marker'+i,{projectKey:scope.projectKey,now})
    assert.equal(ask(3).length,1)
    for(let round=0;round<6;round++){
      const n=round%2?3:7
      rows[n]={...rows[n],validTo:round<2?now-1:null,validFrom:round===3?now+1:null,
        updatedAt:now+round+1,pinned:round%2===1,quoted:round%2===0,kind:round%2?'decision':'fact'}
      publish()
      assert.ok(rt.synchronize(round%2?scope.projectKey:null))
      for(const i of [1,3,7,13]){
        const matches=ask(i), expected=rows[i]
        const eligible=!(expected.validTo&&expected.validTo<=now||expected.validFrom>now)
        assert.equal(matches.length,Number(eligible),'round '+round+' / '+i)
        if(eligible){
          assert.deepEqual(matches[0].record,expected)
          assert.equal(matches[0].record,rt.store.find(expected.id,scopes))
        }
      }
      assert.equal(rt.index.matchesRecords(rt.store.listAll()),true)
    }
  })
}
test('a batch edit refuses duplicate identifiers without appending conflicting sibling revisions',t=>{
  const {open,file}=fixture(t,3),rt=open()
  t.after(()=>rt.dispose())
  const before=readFileSync(file)
  const edit=()=>rt.store.updateBatch(['mem_term_0','mem_term_0'],'project',scope.projectKey,r=>({pinned:!r.pinned}))
  assert.throws(edit,/duplicate/i)
  assert.deepEqual(readFileSync(file),before)
})
test('an externally deleted row is absent from the live index on a targeted refresh', t=>{
  const {open,rows,publish}=fixture(t,700)
  const rt=open()
  t.after(()=>rt.dispose())
  const query='marker4'
  assert.equal(rt.index.searchPage(query,{projectKey:scope.projectKey}).total,1)
  rows[4]={...rows[4],revision:2,status:'deleted'}
  publish()
  rt.synchronize(scope.projectKey)
  assert.equal(rt.index.size,699)
  assert.equal(rt.index.searchPage(query,{statuses:['active','deleted'],projectKey:scope.projectKey}).total,0)
  assert.equal(rt.store.find(rows[4].id,scopes).status,'deleted')
  assert.equal(rt.index.matchesRecords(rt.store.listAll()),true)
})
