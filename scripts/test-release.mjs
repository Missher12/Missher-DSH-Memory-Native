// Run against the assembled DSH package in a disposable Unicode profile.
import assert from 'node:assert/strict'
import {createHash,randomUUID} from 'node:crypto'
import {lstatSync,readFileSync,mkdirSync,mkdtempSync,realpathSync,readdirSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {basename,dirname,join,relative,resolve,sep} from 'node:path'
import {spawnSync} from 'node:child_process'
import {fileURLToPath} from 'node:url'

const src=fileURLToPath(new URL('../',import.meta.url))
const target=process.platform+'-'+process.arch
const args=process.argv.slice(2)
assert(args.length<=2,'node scripts/test-release.mjs [path/to/plugin [path/to/release]]')
const root=realpathSync(resolve(args[0]??join(src,'dist',target,'plugin')))
const out=realpathSync(args[1]??join(dirname(root),'release'))
const report=JSON.parse(readFileSync(join(out,'package.json')))
const metadata=JSON.parse(readFileSync(join(root,'package.json')))
const digest=file=>createHash('sha256').update(readFileSync(file)).digest('hex')
const archive=join(out,'dsh-memory-'+metadata.version+'-'+target+'.tgz')
assert.equal(report.target,target)
assert.equal(metadata.version,JSON.parse(readFileSync(join(src,'package.json'))).version)
assert.equal(metadata.name,'@missher/dsh-memory')
assert.deepEqual(metadata.os,[process.platform])
assert.deepEqual(metadata.cpu,[process.arch])
assert.equal(metadata.scripts,undefined)
function check(){
 assert.equal(digest(archive),report.hash)
 assert.equal(lstatSync(archive).size,report.bytes)
 const files=[]
 function walk(dir){
  for(const name of readdirSync(dir)){
   const p=join(dir,name)
   const st=lstatSync(p)
   assert(!st.isSymbolicLink(),name)
   if(st.isDirectory()){walk(p);continue}
   const k=relative(root,p).split(sep).join('/')
   assert(st.isFile()&&st.nlink===1,k)
   assert.equal(digest(p),report.files[k],k)
   files.push(k)
  }
 }
 walk(root)
 assert.deepEqual(files.sort(),Object.keys(report.files).sort())
 for(const bin of ['memory-engine','memory-semantic']){
  const name='bin/'+bin+(process.platform==='win32'?'.exe':'')
  assert.equal(digest(join(root,name)),readFileSync(join(root,'bin',bin+'.sha256'),'utf8').trim())
 }
 assert.equal(report.files['client.js'],digest(join(src,'client.js')))
 assert.equal(report.files['README.md'],digest(join(src,'packaging','README.md')))
}
check()
const home=mkdtempSync(join(realpathSync(tmpdir()),'DSH 临时测试 '+randomUUID().slice(0,8)+'-'))
const temp=join(home,'scratch')
try{
 for(const p of [temp,join(home,'.dsh'),join(home,'.agents')])mkdirSync(p,{mode:0o700})
 const env={HOME:home,USERPROFILE:home,TMPDIR:temp+sep,TEMP:temp,TMP:temp,
  DSH_HOME:join(home,'.dsh'),DSH_AGENTS_HOME:join(home,'.agents'),
  DSH_TELEMETRY_DISABLED:'1',LANG:'en_US.UTF-8',TZ:'Asia/Shanghai',TRIAL_ROOT:root,
  MEMORY_TEST_DISPOSABLE:home}
 for(const name of ['PATH','SystemRoot','WINDIR','ComSpec','PATHEXT'])if(process.env[name])env[name]=process.env[name]
 const tests=join(src,'qa/scenarios')
 const list=readdirSync(tests).filter(n=>n.endsWith('.test.mjs') && !['semantic.test.mjs','rollback.test.mjs'].includes(n)).sort().map(n=>join(tests,n))
 assert(list.length>0)
 list.push(join(src,'qa/parity/activation-fence.test.mjs'))
 if(process.env.MEMORY_TEST_E5||process.env.MEMORY_TEST_ORT){
  env.MEMORY_TEST_E5=realpathSync(process.env.MEMORY_TEST_E5)
  env.MEMORY_TEST_ORT=realpathSync(process.env.MEMORY_TEST_ORT)
  list.push(join(src,'qa/scenarios/semantic.test.mjs'))
 }
 if(process.env.MEMORY_TEST_V2){
  env.MEMORY_TEST_V2=realpathSync(process.env.MEMORY_TEST_V2)
  list.push(join(src,'qa/scenarios/rollback.test.mjs'))
 }
 console.log('Package',target,metadata.version,report.hash,'files',Object.keys(report.files).length)
 console.log('Test files',list.map(f=>basename(f)).join(', '))
 const result=spawnSync(process.execPath,['--import','./qa/parity/current-hook.mjs','--test',
   '--test-timeout=150000','--test-concurrency=1',...list],{cwd:src,env,stdio:'inherit'})
 if(result.error)throw result.error
 assert.equal(result.status,0,result.signal??'test failure')
 check()
}finally{
 rmSync(home,{force:true,recursive:true,maxRetries:4})
}
