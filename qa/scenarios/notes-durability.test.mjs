import {test} from 'node:test'
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,unlinkSync} from 'node:fs'
import {join} from 'node:path'
import assert from 'node:assert/strict'
import {Engine} from '../../bridge/process.js'

const scratch=label=>mkdtempSync(join(process.env.TMPDIR,label))
const session={id:'source',cwd:'/tmp/isolated-book'}
test('a restored copy includes Markdown edits, never stale text after revocation',async t=>{
 const dataDir=scratch('drawer-'),vaultPath=scratch('vault-'),folder='研究笔记'
 const engine=dir=>{const e=new Engine({dataDir:dir});t.after(()=>e.close());return e}
 const main=engine(dataDir)
 const panel=(e,method,input={})=>e.request('panel',{session,method,input})
 const {projectKey}=await main.request('save',{session,id:'mem_author',event:'origin',content:'本地笔记的来源范围已核实。'})
 const root=join(vaultPath,folder,'knowledge')
 mkdirSync(root,{recursive:true})
 const raw='---\ndsh_knowledge: true\nscope: project\nprojectKey: '+projectKey+'\nmemoryId: mem_author\n---\n# 北港快照\n\n每天 06:21 执行。'
 writeFileSync(join(root,'manual.md'),raw)
 assert.equal((await panel(main,'knowledgeSync',{direction:'import',vaultPath,folder})).imported,1)
 const local=join(dataDir,'knowledge','manual.md')
 assert.equal(readFileSync(local,'utf8'),raw)
 const early=await panel(main,'backup')
 const edit=raw.replace('06:21','05:41')
 writeFileSync(local,edit)
 const read=e=>panel(e,'knowledgeNote',{file:'manual.md'})
 assert.match((await read(main)).body,/05:41/)
 const latest=await panel(main,'backup')
 for(const {path} of [early,latest]){
   const dest=scratch('copy-')
   await main.request('restore',{path,dest})
   const secondary=engine(dest)
   assert.match((await read(secondary)).body,/05:41/)
 }
 writeFileSync(local,edit.replace(projectKey,'different-project'))
 await assert.rejects(read(main))
 writeFileSync(local,edit)
 await main.request('save',{session,id:'mem_other',event:'unrelated',content:'南港时钟维护窗口为周三。'})
 await panel(main,'removeMemory',{id:'mem_author',scope:'project',projectKey})
 await assert.rejects(read(main))
 const dest=scratch('after-removal-')
 await main.request('restore',{path:latest.path,dest})
 const copy=engine(dest)
 await assert.rejects(read(copy))
 const active=await panel(copy,'list',{scope:'project',projectKey})
 assert.deepEqual(active.items.map(item=>item.id),['mem_other'])
 unlinkSync(local)
 await assert.rejects(read(main))
})
