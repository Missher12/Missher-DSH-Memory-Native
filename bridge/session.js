import {randomUUID} from 'node:crypto'
import {isAbsolute} from 'node:path'
export function view(session,id=session?.id){
 if(!session||typeof id!=='string'||!id||id.length>180)return
 const header=session.header
 if([session.id,session.sessionId,header?.id,header?.sessionId].some(value=>value!=null&&value!==id))return
 const cwd=header?.cwd??session.cwd
 if(typeof cwd==='string'&&isAbsolute(cwd)&&!cwd.includes('\0'))return {id,cwd}
}
// Pre-step can arrive before older DSH builds assign a session ID. Only
// a completely unidentified turn may read by its own trusted project path.
// Panel lookups and event writes always require a real session.
export async function forTurn(ctx,agent){
 const raw=agent?.session
 if(!raw)return lookupSession(ctx,agent?.id)
 const ids=[raw.id,raw.sessionId,raw.header?.id,raw.header?.sessionId].filter(v=>v!=null)
 const cwd=raw.header?.cwd??raw.cwd
 if(ids.length){
  if(ids.some(v=>v!==ids[0])||!ids[0])return
  return cwd==null?lookupSession(ctx,ids[0]):view(raw,ids[0])
 }
 if(agent?.id!=null){
  const session=await lookupSession(ctx,agent.id)
  if(session&&(cwd==null||session.cwd===cwd))return session
  return
 }
 if(typeof raw.header?.cwd==='string'&&isAbsolute(cwd)&&!cwd.includes('\0')){
  return {id:randomUUID(),cwd,transient:true}
 }
}
export async function lookupSession(ctx,id){
 if(typeof id!=='string'||!id||id.length>180)return
 for(const read of [()=>ctx.get?.('sessions')?.get?.(id),()=>ctx.sessions?.get?.(id),()=>ctx.get?.('sessionPersistence')?.stat?.(id)]){
  try{
   const raw=await read()
   if(raw!=null)return view(raw,id)
  }catch{}
 }
}
