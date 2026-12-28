// A synchronous WASM instance does only numeric work in this process.
// Allocate a separate ranker for reentrant host callbacks.
import {readFileSync} from 'node:fs'
let module
function instance(){
 module??=new WebAssembly.Module(readFileSync(new URL('./lexical-rebuild.wasm',import.meta.url)))
 return new WebAssembly.Instance(module).exports
}
let checker
const pool=[]
export function validVector(vector){
 if(vector.length!==384)return null
 checker??=instance()
 const dst=checker.vec_doc()
 new Float32Array(checker.memory.buffer,dst,384).set(vector)
 return checker.vec_valid()?vector:null
}
export function winners(query,candidates){
 const wasm=pool.pop()??instance()
 try{
  const ids=new Map()
  wasm.vec_start()
  const dst=wasm.vec_query(),doc=wasm.vec_doc()
  new Float64Array(wasm.memory.buffer,dst,384).set(query)
  let slab=new Float32Array(wasm.memory.buffer,doc,384)
  for(let i=0;i<candidates.length;i++){
   const row=candidates[i],id=row.requested.id
   if(!ids.has(id))ids.set(id,ids.size)
   if(slab.buffer!==wasm.memory.buffer)slab=new Float32Array(wasm.memory.buffer,doc,384)
   slab.set(row.vector)
   row.score=wasm.vec_offer(ids.get(id),i)
  }
  const n=wasm.vec_finish(),start=wasm.vec_order()
  return Array.from(new Uint32Array(wasm.memory.buffer,start,n),i=>candidates[i])
 }finally{if(wasm.memory.buffer.byteLength<8*1024*1024)pool.push(wasm)}
}
