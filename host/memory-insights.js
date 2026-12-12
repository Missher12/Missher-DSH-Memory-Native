/** Local controls, derived views and measurements. Never change an authority
 * record, promote a candidate or call a provider as a side effect of a read. */
import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, lstatSync } from 'node:fs'
import { join } from 'node:path'
import { setImmediate as yieldToHost } from 'node:timers/promises'
import { atomicWritePrivate, withFileLock } from './persistence.js'
import { hotRecord } from './cache-records.js'

const digest = value => createHash('sha256').update(value).digest('hex')
const day = 86400000

export function createSessionPolicy(root, profile) {
  const folder = join(root, 'session-policy')
  const file = id => join(folder, digest(JSON.stringify([profile,id])) + '.json')
  const readPolicy = id => {
    if (!id) return { read:true, write:true }
    try {
      const path = file(id), stat = lstatSync(path, {throwIfNoEntry:false})
      if (!stat) return { read:true, write:true }
      if (stat.isFile() && !stat.isSymbolicLink() && stat.size <= 512) {
        const policy = JSON.parse(readFileSync(path,'utf8'))
        if (typeof policy.read === 'boolean' && typeof policy.write === 'boolean') {
          return { read:policy.read, write:policy.write, writeFrom:policy.writeFrom }
        }
      }
    } catch (error) {
      if (error.code === 'ENOENT') return { read:true, write:true }
    }
    return { read:false, write:false, unavailable:true }
  }
  function get(id) {
    const {writeFrom, ...visible} = readPolicy(id)
    return visible
  }
  return { get, allowsHistory(id,at) {
    const policy=readPolicy(id)
    return policy.write && (policy.writeFrom == null ||
      (Number.isSafeInteger(at) && at>policy.writeFrom))
  }, set(id, patch) {
    if (typeof id !== 'string' || !id.trim() || id.length > 180 ||
        Object.entries(patch).some(([k,v])=>!['read','write'].includes(k) || typeof v !== 'boolean')) {
      throw new Error('Invalid session memory policy')
    }
    mkdirSync(folder,{ recursive:true, mode:0o700 })
    if (!lstatSync(folder).isDirectory()) throw new Error('Session memory directory unavailable')
    const path = file(id)
    return withFileLock(path+'.lock',()=>{
      const current=readPolicy(id)
      if (current.unavailable) throw new Error('Session memory policy unavailable')
      const next={...current,...patch}
      if (!current.write && next.write) next.writeFrom=Date.now()
      atomicWritePrivate(path, JSON.stringify(next)+'\n')
      return get(id)
    })
  } }
}

export function captureTimings(tasks) {
  const stages={queue:[],model:[],parse:[],apply:[],total:[]}
  for (const task of tasks) {
    if (task.status!=='done' || task.attempts!==1 || task.continuationTaskIds?.length) continue
    const {createdAt:a,lastCallAt:b,resultReceivedAt:c,parsedAt:d,completedAt:e}=task
    if (![a,b,e].every(Number.isFinite) || b<a || e<b) continue
    stages.queue.push(b-a)
    stages.total.push(e-a)
    if (![c,d].every(Number.isFinite) || c<b || d<c || e<d) continue
    stages.model.push(c-b)
    stages.parse.push(d-c)
    stages.apply.push(e-d)
  }
  return Object.fromEntries(Object.entries(stages).map(([key,values])=>{
    values.sort((a,b)=>a-b)
    const pct = p=>values[Math.ceil(values.length*p)-1] ?? null
    return [key,{count:values.length,p50:pct(.50),p95:pct(.95)}]
  }))
}

// Compare only a stated value. Masking every numeral conflates different
// ticket IDs, dates and numbered people or objects in the same topic.
function comparableSetting(text) {
  const value = /(?:端口|超时|阈值|限额|上限|下限|间隔|频率|保留期(?:限)?|并发数|每天|每日|每|port|timeout|threshold|interval|retention)\s*(?:设为|设置为|改为|调整为|是|为|:|=|is)?\s*(\d+(?:[.:]\d+)?)(?=$|[^\d.:]|[.](?!\d))/iu.exec(text)
  if (!value) return text
  const end = value.index + value[0].length
  return [text.slice(0, end - value[1].length), text.slice(end)]
}

function *records(store) {
  yield* store.recordsInScope('global', null)
  for(const key of store.listProjects()) yield* store.recordsInScope('project',key)
}

// A scope + topic + kind + matching sentence frame are required to flag
// different numeric values. Only group the view, never merge source rights.
function *scan(store, now) {
  const result={candidates:0,ages:[0,0,0,0],unknownAge:0,byKind:{decision:0,fact:0,preference:0,episode:0},
    bySource:{user:0,assistant:0,quoted:0,unknown:0},expired:0,duplicates:0,conflicts:0,review:[]}
  const groups=new Map(), flags=new Map()
  let validUntil=Infinity
  for (const row of records(store)) {
    yield
    const meta=hotRecord(row)
    if (!['active','candidate'].includes(meta.status)) continue
    const {projectKey,scope,topic,kind,status,id,revision}=meta
    const key=JSON.stringify([scope,projectKey,id,revision])
    const mark=(reason,conflictGroup)=>{
      if (!flags.has(key)) flags.set(key,{scope,projectKey,topic:topic||null,kind,status,id,revision,reasons:[]})
      flags.get(key).reasons.push(reason)
      if (conflictGroup) flags.get(key).conflictGroup=conflictGroup
    }
    if (status==='candidate') {
      result.candidates++
      if (Object.hasOwn(result.byKind,kind)) result.byKind[kind]++
      const origin=row.quoted?'quoted':['user','assistant'].includes(row.evidenceRole)?row.evidenceRole:'unknown'
      result.bySource[origin]++
      if (Number.isFinite(row.createdAt) && row.createdAt>0) {
        const age=(now-row.createdAt)/day
        const bucket=age<7?0:age<14?1:age<30?2:3
        result.ages[bucket]++
        if(bucket<3) validUntil=Math.min(validUntil,row.createdAt+[7,14,30][bucket]*day)
      } else result.unknownAge++
      mark('candidate')
      flags.get(key).origin=origin
    }
    if (Number.isFinite(meta.validTo)) {
      if (meta.validTo<=now) { result.expired++; mark('expired'); continue }
      validUntil=Math.min(validUntil,meta.validTo)
    }
    if (meta.validFrom>now) { validUntil=Math.min(validUntil,meta.validFrom); continue }
    const text=row.content.normalize('NFKC').replace(/\s+/gu,' ').trim()
    const frame=topic ? comparableSetting(text) : text
    const group=digest(JSON.stringify([scope,projectKey,topic,kind,frame]))
    const hash=digest(text)
    const first=groups.get(group)
    if (!first) { groups.set(group,{hash,mark,more:null}); continue }
    if (first.hash===hash || first.more?.has(hash)) {
      result.duplicates++
      mark('duplicate')
      continue
    }
    if (!first.more) {
      first.more=new Set()
      first.mark('conflict',result.conflicts+1)
      first.conflictGroup=result.conflicts+1
      result.conflicts++
    }
    first.more.add(hash)
    mark('conflict',first.conflictGroup)
  }
  result.review=[...flags.values()]
  return {result,validUntil,now}
}

// Timed slices allow session activity to interrupt idle work. The next tick
// continues the iterator unless the store changed, in which case it restarts.
export function createReviewIndex(store) {
  let cached=null, pending=null, disposed=false
  const unsubscribe=store.addChangeListener(()=>{cached=null;pending=null})
  const valid=now=>cached && cached.now<=now && now<cached.validUntil
  async function organize(ready,now=Date.now()) {
    while (!disposed && !valid(now) && ready()) {
      if (!pending || pending.now>now) pending={now,iterator:scan(store,now)}
      const until=performance.now()+6
      for (let n=0;n<128;n++) {
        const next=pending.iterator.next()
        if (next.done) { cached=next.value; pending=null; break }
        if (performance.now()>=until) break
      }
      if (!valid(now)) await yieldToHost()
    }
  }
  return {organize, get dirty(){return !valid(Date.now())},
    async read(now=Date.now()) {
      await organize(()=>true,now)
      if (disposed || !cached) throw new Error('Review unavailable')
      return cached.result
    },
    dispose(){disposed=true;cached=pending=null;unsubscribe()},
  }
}

// A single file commit covers the whole visible conflict. Keep the inverse
// operation in memory, bound to each post-change revision, never to raw text.
export function reviewDecisions({ store, index, reviews, invalidateRecall }) {
  const undo = new Map()
  return async ({ action, token, id, scope, projectKey = null, members } = {}) => {
    const stale = () => { throw new Error('记忆或分组已变化，请刷新后重试。') }
    let edits
    if (action === 'undo') {
      const receipt = undo.get(token)
      if (!receipt) stale()
      ;({ edits, scope, projectKey } = receipt)
    } else {
      if (!['adopt','archive','approve'].includes(action) || !Array.isArray(members) || !members.length) stale()
      const { review } = await reviews.read()
      const current = review.find(row => row.id === id && row.scope === scope && (row.projectKey ?? null) === projectKey)
      if (!current || action === 'adopt' && !current.conflictGroup) stale()
      const targets = action === 'adopt' ? review.filter(row => row.conflictGroup === current.conflictGroup) : [current]
      if (targets.length !== members.length || !targets.every(row => row.scope === scope &&
          (row.projectKey ?? null) === projectKey && members.some(m => m.id === row.id && m.revision === row.revision))) stale()
      edits = new Map(targets.map(row => [row.id, { revision:row.revision,
        status: action === 'archive' || row.id !== id ? 'archived' : 'active' }]))
    }
    const inverse = new Map()
    const result = store.updateBatch([...edits.keys()],scope,projectKey,row => {
      const patch = edits.get(row.id)
      if (row.revision !== patch.revision || row.status === 'deleted') stale()
      inverse.set(row.id,{revision:row.revision+1,status:row.status,importance:row.importance,confidence:row.confidence})
      if (action === 'undo') return {status:patch.status,importance:patch.importance,confidence:patch.confidence}
      if (patch.status === 'active' && row.validTo != null && row.validTo <= Date.now()) stale()
      if (patch.status === 'active' && row.status === 'candidate') return {status:'active',
        confidence:Math.min(1,row.confidence+0.1),importance:Math.min(1,row.importance+0.05)}
      return {status:patch.status}
    })
    for (const row of result.records) index.upsert(row)
    invalidateRecall?.()
    if (action === 'undo') { undo.delete(token); return {undone:true} }
    const receipt = randomUUID()
    undo.set(receipt,{edits:inverse,scope,projectKey})
    if (undo.size > 100) undo.delete(undo.keys().next().value)
    return {token:receipt,changed:result.records.length}
  }
}
