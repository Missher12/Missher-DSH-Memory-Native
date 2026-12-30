// Usage: node qa/dsh/host.mjs <DSH installation root> <version> <release dir> [--retry]
import assert from 'node:assert/strict'
import {spawn, execFileSync} from 'node:child_process'
import {createHash, randomUUID, randomInt} from 'node:crypto'
import {once} from 'node:events'
import {readFileSync, writeFileSync, existsSync, realpathSync, mkdtempSync, mkdirSync, copyFileSync, lstatSync, rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join, resolve, dirname} from 'node:path'
import {DatabaseSync} from 'node:sqlite'
import {setTimeout as pause} from 'node:timers/promises'
import {pathToFileURL} from 'node:url'

const [install, version, release, flag] = process.argv.slice(2)
const sdk = resolve(install, 'node_modules/@deepseek-ai')
const cli = join(sdk, 'dsh/lib/bin.js')
const root = import.meta.dirname
const name = '@missher/dsh-memory'
const read = f => readFileSync(f, 'utf8')
const json = f => JSON.parse(read(f))
const save = (f, obj) => writeFileSync(f, JSON.stringify(obj))
const mkdir = d => mkdirSync(d,{recursive:true})
const sha = data => createHash('sha256').update(data).digest('hex')
const meta = json(resolve(release,'package.json'))
const pkg = json(resolve(root,'../../package.json'))
// Host compatibility releases can reuse a signed engine from an earlier build.
const engineManifest = read(resolve(root,'../../native/engine/Cargo.toml'))
const engineVersion = engineManifest.match(/^version\s*=\s*"([^"]+)"/m)?.[1]
assert.ok(engineVersion, 'missing memory-engine package version')
const target = process.platform + '-' + process.arch
assert.equal(meta.target, target)
assert.equal(json(join(sdk,'dsh/package.json')).version,version)
assert.equal(json(join(sdk,'dsh-typert-protocol/package.json')).version,version)
const tar = resolve(release,'dsh-memory-'+pkg.version+'-'+target+'.tgz')
const bytes = readFileSync(tar)
assert.equal(sha(bytes),meta.hash)
const untar = (args, cwd) => execFileSync('tar', args, {input:bytes,cwd,encoding:'utf8'})
const archiveEntries = untar(['-tzf','-']).trim().split(/\r?\n/)
assert.deepEqual(archiveEntries,Object.keys(meta.files).sort().map(k=>'package/'+k))
assert(archiveEntries.every(x=>!x.includes('..') && /^package\/[a-zA-Z0-9_./-]+$/.test(x)))

const trial = mkdtempSync(join(realpathSync(tmpdir()),'dsh-mem-'))
const project = join(trial,'中文 项目'), other = join(trial,'another project')
const home = join(trial,'home'), temp = join(trial,'temp'), dsh = join(trial,'dsh')
const profile = join(dsh,'profiles/web'), moduleDir = join(profile,'node_modules',name)
const adapter = join(profile,'node_modules/@memory-qa/fixed-adapter')
const log = join(trial,'calls.jsonl')
const calls = () => existsSync(log) ? read(log).trim().split(/\r?\n/).filter(Boolean).map(JSON.parse) : []
const result = {version,platform:target,plugin:pkg.version,sha256:meta.hash,retry:flag==='--retry'}
const env = {HOME:home,USERPROFILE:home,APPDATA:join(home,'AppData/Roaming'),LOCALAPPDATA:join(home,'AppData/Local'),
  TEMP:temp,TMP:temp,TMPDIR:temp,DSH_HOME:dsh,DSH_AGENTS_HOME:join(home,'agents'),LANG:'en_US.UTF-8',
  XDG_CACHE_HOME:join(home,'cache'),XDG_CONFIG_HOME:join(home,'config'),XDG_DATA_HOME:join(home,'data'),
  MEMORY_QA_LLM:pathToFileURL(join(sdk,'dsh-llm/lib/index.js')).href,MEMORY_QA_LOG:log,
  MEMORY_QA_RETRY:result.retry?'1':'0',NODE_OPTIONS:'--import='+pathToFileURL(join(root,'local-only.mjs')).href,
  npm_config_offline:'true',npm_config_registry:'http://127.0.0.1:1/'}
for(const key of ['PATH','SystemRoot','WINDIR','ComSpec','PATHEXT','SYSTEMDRIVE']) if(process.env[key]) env[key]=process.env[key]
const opts = {env,cwd:project,windowsHide:true}
const args = [cli,'--profile','web']
let host, exited, trace='', step='prepare'
const scrub = s => String(s).replace(/https?:\/\/\S+|(?:secret|token|cookie|authorization)[=: ].*/gi,'[redacted]').replaceAll(trial,'[trial]')
async function wait(label,fn,timeout=65000){
  step=label
  const start=Date.now()
  do {
    if(host && (host.exitCode!==null || host.signalCode!==null)) throw Error('DSH exited')
    const r=await fn()
    if(r)return r
    await pause(250)
  } while(Date.now()-start<timeout)
  throw Error(label+' timeout')
}
async function stop() {
  if(!host)return
  if(host.exitCode===null && host.signalCode===null) host.kill('SIGTERM')
  assert(await Promise.race([exited,pause(20000,null,{ref:false})]), 'test host did not exit')
  host=undefined
}
function verify() {
  for(const [f,h] of Object.entries(meta.files)){
    const file=join(moduleDir,f)
    assert(lstatSync(file).isFile())
    assert.equal(sha(readFileSync(file)),h,f)
  }
}
function installBundle(){
  for(const dir of [home,env.APPDATA,env.LOCALAPPDATA,temp,project,other,dsh,env.DSH_AGENTS_HOME])mkdir(dir)
  execFileSync(process.execPath,[...args,'--dump-config'],{...opts,stdio:'pipe'})
  const manifestPath=join(profile,'package.json'),manifest=json(manifestPath)
  mkdir(moduleDir)
  untar(['-xzf','-','--strip-components','1'],moduleDir)
  verify()
  mkdir(adapter)
  copyFileSync(join(root,'fixture.mjs'),join(adapter,'index.js'))
  save(join(adapter,'package.json'),{name:'@memory-qa/fixed-adapter',type:'module',version:'1.0.0',main:'index.js'})
  manifest.dependencies??={}
  manifest.dependencies[name]='file:'+tar
  manifest.dsh.profile.bundles.push(name)
  save(manifestPath,manifest)
  const patch=join(profile,'cordis.patch.yml')
  writeFileSync(patch,(existsSync(patch)?read(patch).trim().replace(/^\[\]$/m,''):'')+'\n'+read(join(root,'offline.yml')))
}
async function launch(){
  trace=''
  host=spawn(process.execPath,[...args,'--host','127.0.0.1','--port','0','--no-open'],{...opts,stdio:['ignore','pipe','pipe']})
  exited=once(host,'exit')
  for(const fd of [host.stdout,host.stderr])fd.on('data',b=>trace=(trace+b).slice(-32000))
  const url=await wait('web host',()=>trace.match(/dsh web: (http:\/\/127\.0\.0\.1:\d+\S*)/)?.[1])
  const {origin}=new URL(url)
  const auth=await fetch(url,{redirect:'manual'})
  const cookie=auth.headers.getSetCookie().map(s=>s.split(';')[0]).join('; ')
  assert(cookie&&auth.status>=300&&auth.status<400)
  async function call(method,args={}){
    const resp=await fetch(origin+'/api/'+method,{method:'POST',redirect:'error',
      headers:{cookie,origin,'Content-Type':'application/json','x-orchestrator-request':'1'},signal:AbortSignal.timeout(45000),
      body:JSON.stringify({method,rpcId:randomUUID(),type:'client-request',payload:{args}})})
    assert.equal(resp.status,200,method)
    const {result}=await resp.json()
    if(!result?.ok)throw Error(method+': '+result?.error?.message)
    return result.value
  }
  const panel=(m,input={})=>call('dshMemory/'+m,{input})
  const bundle=(await call('pluginManager/listBundles')).find(b=>b.name===name)
  assert(bundle?.enabled&&bundle.version===pkg.version)
  for(const language of ['zh-CN','en']){
    const doc=await call('pluginManager/readBundleDetail',{name,language,options:{npmFileSources:[]}})
    assert.equal(doc.status,'found',language)
    assert.equal(doc.origin,'readme')
    assert.equal(doc.path,'README.md')
    assert.equal(doc.markdown.trim(),read(join(moduleDir,'README.md')).trim())
    assert.match(doc.markdown,language==='zh-CN'?/设置 → 记忆/:/Settings → Memory/)
  }
  result.bundleDetail=['zh-CN','en']
  const plugins=await call('pluginManager/listPlugins')
  for(const n of [name,'@memory-qa/fixed-adapter'])assert.equal(plugins.find(p=>p.moduleName===n)?.fiberPhase,'active',n)
  const stats=await panel('stats')
  assert.equal(stats.health.version,engineVersion)
  result.engineVersion=stats.health.version
  assert.equal(stats.health.status,'ok',JSON.stringify(stats.health.issues?.map(x=>x.code)))
  assert(stats.captureEnabled&&stats.injectEnabled&&stats.captureAutoRetry)
  return {call,panel}
}
async function turn(call,cwd,input){
  const sessionId='session-'+randomUUID(),start=calls().length
  await call('session/create',{request:{sessionId,cwd}})
  const prompt=await call('session/prompt',{request:{sessionId,requestId:randomUUID(),mode:'queue',clientTimeZone:'Asia/Shanghai',content:[{type:'text',text:input}]}})
  assert.equal(prompt.accepted,true)
  const events=await wait('turn',async()=>{
    const {records}=await call('session/events',{request:{address:{kind:'session',sessionId},maxMessages:40}})
    const end=records.findLast(r=>r.event.type==='turn/end')?.event
    if(!end)return
    assert.equal(end.data.reason.kind,'completed')
    return records.map(r=>r.event)
  })
  const output=events.filter(e=>e.type==='assistant/message').flatMap(e=>e.data?.message?.content??[])
    .filter(b=>b.type==='text').map(b=>b.text).join('')
  return {sessionId,output,wire:calls().slice(start)}
}
async function test(){
  installBundle()
  let {call,panel}=await launch()
  const expected=randomInt(202,987)+' 天',fact='青苇归档的保留期限是 '+expected+'。'
  const query='青苇归档的保留期限是多少天？只回答数字和单位，没有依据就说不知道。'
  assert(!query.includes(expected))
  const author=await turn(call,project,'请记住这个项目的固定约定。'+fact+'这是本项目正式采用的归档规则，之后会在其他会话中查阅。'+Array.from({length:16},(_,i)=>'第'+(i+1)+'份文件均按这个约定进行归档核对。').join(''))
  assert(author.wire.some(x=>x.mode==='chat'))
  const item=await wait('automatic extraction',async()=>{
    const page=await panel('list',{scope:'project',sessionId:author.sessionId,limit:20})
    return page.items.find(x=>x.content===fact)
  },result.retry?180000:60000)
  assert.equal(item.status,'active')
  assert.equal(item.revision,1)
  assert(item.projectKey&&item.captureTaskId&&item.sourceRefs[0].sourceId)
  assert.equal(calls().filter(x=>x.mode==='rejected').length,result.retry?1:0)
  assert.equal(calls().filter(x=>x.added===1).length,1)
  result.capture=true
  const ref={scope:'project',projectKey:item.projectKey,id:item.id}
  assert.equal((await panel('history',ref)).revisions[0].content,fact)
  assert.equal((await panel('rebuildIndex')).indexed,1)
  const {inspection}=await panel('captureStatus',{inspect:true})
  assert.equal(inspection.index.state,'ready')
  assert.equal(inspection.index.indexed,1)
  result.index=true
  const backup=await panel('backup')
  const file=join(backup.path,'memory.sqlite')
  assert.equal(sha(readFileSync(file)),backup.sha256)
  const db=new DatabaseSync(file,{readOnly:true})
  try {
    assert.equal(db.prepare('PRAGMA quick_check').get().quick_check,'ok')
    const s=JSON.parse(db.prepare('SELECT data FROM sources WHERE id=?').get(item.sourceRefs[0].sourceId).data)
    assert.equal(s.sessionId,author.sessionId)
    assert.equal(s.sourceKind,'user')
    assert(s.text.includes(fact))
    const task=db.prepare('SELECT state,attempt FROM tasks WHERE id=?').get(item.captureTaskId)
    assert.equal(task.state,'done')
    assert(task.attempt>=(result.retry?2:1))
  } finally {db.close()}
  result.backup=result.source=true
  await stop()
  ;({call,panel}=await launch())
  const saved=await panel('list',{scope:'project',projectKey:item.projectKey,query:'青苇归档'})
  assert.equal(saved.items.length,1)
  assert.equal(saved.items[0].id,item.id)
  assert.equal(saved.items[0].content,fact)
  result.reopened=true
  const reader=await turn(call,project,query)
  assert.notEqual(reader.sessionId,author.sessionId)
  const answer=reader.wire.find(x=>x.mode==='question')
  assert(answer?.injected&&!answer.userGaveAnswer&&reader.output.includes(expected))
  const view=await panel('stats',{sessionId:reader.sessionId,sessionOnly:true})
  assert(view.contextUsage?.tokens>0)
  result.injected=true
  async function absent(dir){
    const t=await turn(call,dir,query)
    assert(t.wire.some(x=>x.mode==='question'&&!x.injected)&&!t.output.includes(expected))
  }
  await absent(other)
  result.isolated=true
  await panel('removeMemory',{...ref,expectedRevision:item.revision})
  await panel('purgeMemory',ref)
  await absent(project)
  await stop()
  ;({call,panel}=await launch())
  await absent(project)
  assert.equal((await panel('list',{scope:'project',projectKey:item.projectKey})).total,0)
  result.forgottenAfterRestart=true
  verify()
  console.log('DSH integration passed',JSON.stringify(result))
}
try { await test() }
catch(err){
  console.error('Failure',step,JSON.stringify(result),scrub(err.stack).slice(0,800))
  console.error('Adapter events',calls().map(m=>m.mode).slice(-18))
  console.error('Host',scrub(trace).split('\n').filter(s=>/dsh-memory|error|warning|failed/i.test(s)).slice(-8).map(s=>s.slice(0,210)))
  process.exitCode=1
} finally {
  await stop()
  rmSync(trial,{force:true,recursive:true,maxRetries:6,retryDelay:200})
}
