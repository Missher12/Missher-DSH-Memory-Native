// The host owns cancellation and the model directory. The same signed
// binary as the 3.0 engine checks model and runtime digests, tokenizes and
// runs inference. No environment credentials cross the process boundary.
import {parentPort,workerData} from 'node:worker_threads'
import {spawn} from 'node:child_process'
import {createInterface} from 'node:readline'
import {createHash} from 'node:crypto'
import {readFileSync} from 'node:fs'
import {fileURLToPath} from 'node:url'
import {ensureEmbeddingModel} from './embedding.js'

async function start(){
 const {modelDir,runtime,checkLocal}=workerData
 if(checkLocal&&!await ensureEmbeddingModel(modelDir,{allowDownload:false}).catch(()=>null)){
  parentPort.postMessage({missing:true})
  return
 }
 const base=fileURLToPath(new URL('../../bin/memory-semantic',import.meta.url))
 const file=base+(process.platform==='win32'?'.exe':'')
 if(createHash('sha256').update(readFileSync(file)).digest('hex')!==readFileSync(base+'.sha256','utf8').trim())throw Error('模型进程校验失败')
 const child=spawn(file,[modelDir,runtime],{windowsHide:true,env:{},stdio:['pipe','pipe','ignore']})
 process.once('exit',()=>child.kill())
 const lines=createInterface({input:child.stdout})[Symbol.asyncIterator]()
 async function embed(text){
  child.stdin.write(JSON.stringify(text)+'\n')
  const {value,done}=await lines.next()
  if(done)throw Error('本地语义进程无法继续')
  const row=JSON.parse(value)
  if(row.length!==384||!row.every(Number.isFinite))throw Error('模型向量无效')
  return row
 }
 await embed('query: 本地检索')
 let tail=Promise.resolve()
 parentPort.on('message',({id,texts,cancelled})=>{
  tail=tail.then(async()=>{
   const vectors=[]
   for(const t of texts){
    if(Atomics.load(cancelled,0))return
    vectors.push(await embed(t))
   }
   if(!Atomics.load(cancelled,0))parentPort.postMessage({id,vectors})
  }).catch(error=>parentPort.postMessage({id,error:error.message}))
 })
 parentPort.postMessage({ready:true})
}
await start()
