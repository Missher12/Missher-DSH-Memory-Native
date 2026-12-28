// The host owns the activity clock and has the authoritative agent inbox.
// A stale or unavailable snapshot is never a reason to start housekeeping.
export function workload(agents,pending){
 if(!Array.isArray(agents)||!Array.isArray(pending))return 'unknown'
 if(pending.some(x=>x?.event==='approval/request'||x?.event==='user-questions/request'))return 'input'
 if(pending.length)return 'busy'
 for(const a of agents){
  if(a?.status!=='idle')return 'busy'
  const {nextTurn,nextStep}=a.inbox??{}
  if(!Array.isArray(nextTurn)||!Array.isArray(nextStep))return 'unknown'
  if(nextTurn.length||nextStep.some(m=>m?.source?.kind!=='context'))return 'busy'
 }
 return 'idle'
}
export function hostWorkState(ctx){
 try{return workload(ctx.get('agents').list(),ctx.get('typertGateway').getPendingRemoteEvents())}
 catch{return 'unknown'}
}
const minute=60_000
export function createIdleMaintenance({state,enabled,organize,needsOrganization=()=>false,maintain,heavyDue,prepareOriginals,
  now=Date.now,elapsed=()=>performance.now(),logger}){
 let since=elapsed(),generation=0,stopped=false,running=false,wasBusy=false,after=0,prepared=false,phase='waiting'
 const activity=()=>{generation++;since=elapsed();prepared=false;phase='waiting'}
 const quietMs=()=>Math.max(0,Math.floor(elapsed()-since))
 function ready(){
  if(stopped||!enabled()){phase='disabled';return false}
  const status=state()
  if(status!=='idle'){activity();wasBusy=true;phase=status;return false}
  if(wasBusy){activity();wasBusy=false}
  if(quietMs()<15*minute){phase='waiting';return false}
  return true
 }
 async function tick(){
  if(running||!ready()||elapsed()<after)return
  running=true
  const revision=generation
  const live=()=>revision===generation&&ready()
  try{
   if(!prepared||needsOrganization()){
    phase='organizing'
    await organize(live)
    if(!live())return
    prepared=true
   }
   if(prepareOriginals){
    phase='indexing-originals'
    await prepareOriginals(live)
    if(!live())return
   }
   const time=now()
   if(heavyDue(time)){
    if(new Date(time).getHours()>=6&&quietMs()<30*minute){phase='deferred';return}
    phase='maintaining'
    await maintain(live)
    if(!live())return
   }
   phase='done'
  }catch(error){
   if(error.code==='maintenance-paused')return
   prepared=false;after=elapsed()+5*minute;phase='failed'
   logger?.warn?.('[dsh-memory] idle maintenance failed: '+error.message)
  }finally{running=false}
 }
 return {tick,quietMs,activity,status:()=>enabled()?phase:'disabled',dispose(){stopped=true;generation++}}
}
export function checkMaintenance(ready){
 if(ready&&!ready())throw Object.assign(Error('空闲整理已暂停。'),{code:'maintenance-paused'})
}
