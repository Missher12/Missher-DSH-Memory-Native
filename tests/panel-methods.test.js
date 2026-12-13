import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { runInNewContext } from 'node:vm'
import test from 'node:test'
import { PANEL_METHODS, PANEL_PACKAGE } from '../host/remote-contract.js'
import { bindTypertRemote, createPanelBackend } from '../host/remote.js'
import { assembleClient } from '../scripts/build-client.mjs'

test('the assembled settings client registers all host methods with one input and its declared result', () => {
  let plugin, descriptors, translations
  const loader = { load(module) { plugin = module.factory(() => ({})) } }
  runInNewContext(assembleClient(), { window: { __ModuleLoader__: loader } })
  const dispose = plugin.apply({
    get: name => name === 'remote' ? { $mount(bundle) { descriptors = bundle.descriptors } } : undefined,
    effect: run => run(), slots: { inject: () => () => {} },
    locale: { register(_, dictionary) { translations = dictionary } },
  })
  dispose()
  assert.deepEqual(Array.from(descriptors, d => d.method).sort(), [...PANEL_METHODS].sort())
  const backend = createPanelBackend({})
  for (const { method, id, result, parameters } of descriptors) {
    assert.equal(typeof backend[method], 'function')
    assert.equal(id, PANEL_PACKAGE + '#dshMemory/' + method)
    assert.deepEqual(Array.from(parameters, p => p.wire), ['input'])
    assert.match(result.typeSymbol, /^@missher\/dsh-memory#[A-Z]\w+$/u)
  }
  assert.deepEqual(Object.keys(translations.en).sort(), Object.keys(translations.zh).sort())
})

test('every RPC forwards only to the matching method and propagates its error', async () => {
  const api = new URL('../scripts/bench-typert-stub.mjs', import.meta.url).href
  const hooks = registerHooks({ resolve(name, ctx, next) {
    return name === '@deepseek-ai/dsh-typert-protocol' ? { url: api, shortCircuit: true } : next(name,ctx)
  } })
  const backend = Object.fromEntries(PANEL_METHODS.map(name => [name, input => {
    if (input === null) throw new Error(name)
    return [name, input]
  }]))
  try {
    const remote = await bindTypertRemote({}, backend)
    for (const method of PANEL_METHODS) {
      assert.equal(remote[method].name, method)
      assert.equal(remote[method].length, 1)
      assert.deepEqual(await remote[method](42), [method, 42])
      await assert.rejects(remote[method](null), { message: method })
    }
  } finally { hooks.deregister() }
})

test('the settings slot reads optional status on both DSH hosts without touching a guarded property', t => {
  let plugin, inject
  const loader = { load(module) { plugin = module.factory(() => ({})) } }
  runInNewContext(assembleClient(), { window: { __ModuleLoader__: loader } })
  const current = { getSnapshot: () => ({ key: 'active' }), subscribe: () => () => {} }
  const status = { getSnapshot: () => new Map([['active', { running: true }]]), subscribe: () => () => {} }
  const services = {}
  const dispose = plugin.apply({
    get: key => services[key], effect: run => run(), locale: { register() {}, bind: () => id => id },
    slots: { inject: (_, run) => run(), register(entry) { inject = entry.inject; return () => {} } },
  })
  t.after(dispose)
  const guarded = new Proxy({ adapter: { current } }, {
    get(target, key) {
      if (key === 'sessionStatus') assert.fail('unregistered access to uiSession.sessionStatus')
      return target[key]
    },
  })
  for (const [session, separate, expected] of [
    [guarded, status, status],
    [guarded, undefined, null],
    [{ adapter: { current }, sessionStatus: status }, undefined, status],
    [undefined, undefined, null],
    [guarded, {}, null],
  ]) {
    services.uiSession = session
    services['uiSession.sessionStatus'] = separate
    const props = inject()
    assert.equal(props.sessionSource.getSnapshot()?.key, session ? 'active' : undefined)
    assert.deepEqual(props.sessionStatusSource.getSnapshot(), expected?.getSnapshot() ?? null)
    if (expected) assert.equal(props.sessionStatusSource, expected)
    assert.equal(typeof props.sessionStatusSource.subscribe(() => {}), 'function')
  }
})

function panelFixture(t) {
  let plugin, render, load, view
  const react={
    createElement:(tag,props,...children)=>({tag,props,children}),
    useState:value=>[value==='activity'?view:value,()=>{}], useRef:current=>({current}),
    useEffect(_,deps){ if(deps?.length===1 && typeof deps[0]==='function') load=deps[0] },
    useId:()=> 'filters', useCallback:fn=>fn, useSyncExternalStore:(_,read)=>read(),
  }
  const loader={load(module){ plugin=module.factory(()=>react) }}
  runInNewContext(assembleClient(),{window:{__ModuleLoader__:loader}})
  const dispose=plugin.apply({
    get(){},effect:run=>run(),locale:{register(){}},
    slots:{inject:(_,register)=>register(),register:(_,component)=>{render=component;return ()=>{}}},
  })
  t.after(dispose)
  return (tab,status,key,call)=>{
    view=tab
    const element=render({t:id=>id,store:{getState:()=>({status,call})},
      sessionSource:{getSnapshot:()=>key?{key}:null},sessionStatusSource:{getSnapshot:()=>new Map()}})
    assert.equal(element.props.className,'dsh-memory-root')
    return load
  }
}

test('the assembled panel can render the initial project before any settings or list responses',t=>{
  const render=panelFixture(t)
  for (const status of ['loading','unavailable','ready']) {
    for (const key of [undefined,'active-session']) render('activity',status,key,async()=>({}))
  }
})

test('tab loads request only the visible dataset after checking health',async t=>{
  const render=panelFixture(t)
  const datasets={activity:'activity',memory:'list',profile:'profile',brief:null,capture:null,obsidian:null,library:null,data:null}
  for (const [view,method] of Object.entries(datasets)) {
    for (const status of ['ok','unavailable']) {
      const calls=[]
      const load=render(view,'ready','session',async (name,input)=>{
        calls.push(name)
        return {health:{status},currentProjectKey:'one-project'}
      })
      await load()
      assert.deepEqual(calls,method && status==='ok'?['stats',method]:['stats'],view)
    }
  }
})
