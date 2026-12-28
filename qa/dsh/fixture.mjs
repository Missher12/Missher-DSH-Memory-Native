// No remote provider. Extract only quoted user text and answer only from injected memory.
import { appendFileSync } from 'node:fs'
const { LlmAdapter } = await import(process.env.MEMORY_QA_LLM)
export const name = 'memory-qa-adapter'
export const inject = ['llm']
const text = m => (m.content ?? []).filter(x => x.type === 'text').map(x => x.text).join('')
const log = data => appendFileSync(process.env.MEMORY_QA_LOG, JSON.stringify(data) + '\n')
let failures = 0
class Offline extends LlmAdapter {
  async listModels(provider) { return [await this.resolveModel(provider, 'fixed')] }
  async resolveModel(provider, id) {
    return {provider,id,name:'Offline fixture',inputModalities:['text'],context:{contextWindow:64000}}
  }
  async *stream({messages}) {
    const user = messages.filter(m => m.role === 'user' && (!m.source || m.source.kind === 'user')).map(text).at(-1) ?? ''
    const memory = messages.filter(m => m.source?.kind === 'memory' && m.source.plugin === 'dsh-memory').map(text).join('\n')
    const pattern = /青苇归档的保留期限是 (\d+ 天)。/u
    let mode = 'chat', answer = '已收到。', added = 0
    if (user.startsWith('你是记忆抽取器。')) {
      mode = 'extract'
      const source = user.split('## 本次对话').at(-1)
      const match = pattern.exec(source)
      if (match && process.env.MEMORY_QA_RETRY === '1' && failures++ === 0) {
        log({mode:'rejected'})
        yield {type:'finish',reason:{kind:'error',failure:{code:'UNKNOWN_MODEL',message:'Offline retry probe'}}}
        return
      }
      const src = match && [...source.slice(0,match.index).matchAll(/^\[(src_[a-f0-9]+)\]/gmu)].at(-1)?.[1]
      const memories = src ? [{op:'ADD',kind:'decision',scope:'project',topic:'青苇归档',
        content:match[0],evidence:[src],quotes:[{sourceId:src,text:match[0]}],confidence:.99,importance:.9}] : []
      added = memories.length
      answer = JSON.stringify({memories,complete:true})
    } else if (user.startsWith('你是记忆证据选择器。')) {
      mode = 'select'
      answer = '{"selections":[],"missing":[0]}'
    } else if (user.includes('青苇归档') && user.includes('多少天')) {
      mode = 'question'
      answer = pattern.exec(memory)?.[1] ?? '未找到依据。'
    }
    log({mode,added,injected:pattern.test(memory),userGaveAnswer:pattern.test(user)})
    yield {type:'block-start',blockType:'text',index:0}
    yield {type:'text-delta',index:0,text:answer}
    yield {type:'block-end',index:0,block:{type:'text',text:answer}}
    yield {type:'usage',usage:{inputTokens:80,outputTokens:12,totalTokens:92}}
    yield {type:'finish',reason:{kind:'stop'}}
  }
}
export function apply(ctx) {
  ctx.effect(() => ctx.llm.registerAdapter(['memory-fixture'],new Offline()), 'offline memory QA')
}
