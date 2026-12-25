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

test('recall filters partition the report without renumbering questions or double-counting hits', () => {
  let results
  const loader = { load(module) { results = module.factory(() => ({})).receiptResults } }
  const source = assembleClient().replace('return { inject, apply }', 'return { inject, apply, receiptResults }')
  runInNewContext(source, { window: { __ModuleLoader__: loader } })
  for (const n of [0, 1, 5, 6, 55, 56, 132, 1000]) {
    const rows = Array.from({ length: n }, (_, i) => ({
      query: 'DSH ' + (i + 1),
      ...[
        { answerCoverage: 'covered', hits: [{ id: 'a' }], injected: [{ id: 'a', verified: true }] },
        { hits: [{ id: 'b' }], notInjected: [{ id: 'b' }] },
        {},
      ][i % 3],
    }))
    const all = results(rows, '', ' dSh ')
    assert.equal(all.items.length, n)
    assert.equal(all.verified, Math.ceil(n / 3))
    const indices = []
    for (const [group, state] of ['match', 'check', 'none'].entries()) {
      const part = results(rows, state, '')
      assert.equal(part.items.length, all.counts[state])
      for (const { question, index, hits } of part.items) {
        assert.equal(index % 3, group)
        assert.equal(question, rows[index])
        assert.equal(hits, group === 2 ? 0 : 1)
        indices.push(index)
      }
    }
    assert.deepEqual(indices.sort((a, b) => a - b), [...rows.keys()])
    for (const term of ['#52', '52']) {
      assert.deepEqual(Array.from(results(rows, 'match', term).items, item => item.index), n >= 52 ? [51] : [])
      assert.equal(results(rows, 'none', term).items.length, 0)
    }
    assert.equal(results(rows, '', 'unmatched').items.length, 0)
  }
})

test('dirty settings on every other page are outside the save scope', () => {
  let keys
  const loader = { load(module) { keys = module.factory(() => ({})).settingsKeys } }
  const source = assembleClient().replace('return { inject, apply }', 'return { inject, apply, settingsKeys }')
  runInNewContext(source, { window: { __ModuleLoader__: loader } })
  const settings = ['capture','autoRetry','inject','budget','retention','maintenance','obsidianAuto','obsidianVault','obsidianFolder']
  for (let mask = 0; mask < 1 << settings.length; mask++) {
    const changed = settings.filter((key, index) => mask & (1 << index))
    for (const page of ['capture','obsidian','data','unknown']) {
      const allowed = changed.filter(key => keys(page).includes(key))
      assert.deepEqual(allowed, changed.filter(key => page === (key.startsWith('obsidian') ? 'obsidian' : 'capture')))
    }
  }
})

test('coverage counts evidence per question independently of inclusion and answer state', () => {
  let results
  const loader = { load(module) { results = module.factory(() => ({})).receiptResults } }
  const source = assembleClient().replace('return { inject, apply }', 'return { inject, apply, receiptResults }')
  runInNewContext(source, { window: { __ModuleLoader__: loader } })
  const example = { id: 'a', verified: true }
  for (const count of [1, 2, 13, 132, 500]) {
    const rows = Array.from({length: count}, () => [
      { hits: [example,example], notInjected: [example] },
      { hits: [example], injected: [example], answerCoverage: 'covered' },
      { hits: [{id: 'b'}], answerCoverage: 'unverified' },
      { answerCoverage: 'no-evidence' },
    ]).flat()
    for (const filter of ['', 'check', 'none', 'match']) {
      const { found, verified, added, counts } = results(rows, filter, '#52')
      assert.deepEqual([found,verified,added,counts.match,counts.none], [3*count,2*count,count,count,count])
    }
  }
})

test('recovery always confirms the selected task and sends its revision regardless of presentation order', async () => {
  let render, accepted, question, cursor
  const state = [], calls = []
  const react = {
    createElement(type, props, ...children) { return { type, props, children: children.flat() } },
    useState(initial) {
      const slot = cursor++
      if (!(slot in state)) state[slot] = initial
      return [state[slot], value => { state[slot] = value }]
    },
    useRef: current => ({current}),
    useEffect: effect => effect(),
  }
  const loader = { load(module) { render = module.factory(() => react).ExtractionStatus } }
  const source = assembleClient().replace('return { inject, apply }', 'return { inject, apply, ExtractionStatus }')
  runInNewContext(source, { window: {
    __ModuleLoader__: loader,
    confirm(message) { question = message; return accepted },
  } })
  const tasks = ['pending','unknown','failed','partial'].map((status, i) => ({
    id: 'task-' + i, status, revision: i+5, recovery: { eligible: i !== 3, requiresConfirmation: i === 1 },
  }))
  const capture = {pending:1,unknown:1,failed:1,partial:1}
  const call = async (name, args) => {
    if (name === 'captureStatus') return { counts:capture, tasks }
    calls.push([name, {...args}])
  }
  const view = () => {
    cursor = 0
    return render({t: key => key, stats: {capture}, call, onSaved: async () => {}})
  }
  function buttons(node) {
    if (!node?.children) return []
    if (node.type === 'button' && node.children.includes('ui.retry')) return [node]
    return node.children.flatMap(buttons)
  }
  for (let i=0; i<tasks.length; i++) {
    tasks.push(tasks.shift())
    const panel = view()
    panel.props.onChange(true)
    panel.props.onOpen()
    await new Promise(setImmediate)
    const choices = buttons(view())
    assert.equal(choices.length, 3)
    for (const [index, task] of tasks.filter(t => t.recovery.eligible).entries()) {
      accepted = false
      await choices[index].props.onClick()
      assert.equal(calls.length, 0)
      assert.ok(question.includes(task.id))
      assert.ok(question.includes(task.status === 'unknown' ? 'settings.captureUnknownConfirm' : 'ui.retryAsk'))
      accepted = true
      await choices[index].props.onClick()
      assert.deepEqual(calls.splice(0), [['captureRetry', {
        taskId: task.id, confirmUnknown: task.status === 'unknown', expectedRevision: task.revision,
      }]])
    }
  }
})

test('the mounted panel owns its CSS across overlapping upgrades and late disposal of the prior release', t => {
  const key = PANEL_PACKAGE + '/client.css'
  const styles = new Set()
  function sheet(name) {
    const element = {dataset:{pluginCss:name}, textContent:'stale', remove(){styles.delete(this)}}
    styles.add(element)
    return element
  }
  const other = sheet('another-plugin/client.css')
  const document = {
    querySelectorAll(selector) {
      return [...styles].filter(node => selector === 'style[data-plugin-css="' + node.dataset.pluginCss + '"]')
    },
    querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null },
    createElement: () => sheet(''), head: {appendChild: node => styles.add(node)},
  }
  const react = {
    createElement:(tag,props,...children)=>({tag,props,children}),
    useState:value=>[value,()=>{}], useRef:current=>({current}),
    useEffect(){}, useId:()=> 'filter', useCallback:fn=>fn, useSyncExternalStore:(_,read)=>read(),
  }
  function activate() {
    let plugin, render
    runInNewContext(assembleClient(),{document,window:{__ModuleLoader__:{load(module){plugin=module.factory(()=>react)}}}})
    const dispose=plugin.apply({
      get(){},effect:run=>run(),locale:{register(){}},
      slots:{inject:(_,register)=>register(),register:(_,component)=>{render=component;return ()=>{}}},
    })
    return {dispose, open:status=>render({t:id=>id,store:{getState:()=>({status,call:null})},
      sessionSource:{getSnapshot:()=>null},sessionStatusSource:{getSnapshot:()=>null}})}
  }
  for (const order of ['clean','removed-first','late','orphaned']) {
    const old = order === 'clean' ? null : sheet(key)
    if (order === 'removed-first') old.remove()
    const first = activate()
    const second = activate()
    if (order === 'late') old.remove()
    first.dispose()
    assert.deepEqual([...styles],[other],order)
    for (const status of ['loading','unavailable','ready','ready']) {
      const panel=second.open(status)
      const sheets=panel.children.filter(node=>node?.tag==='style')
      assert.equal(sheets.length,1,order)
      const css=sheets[0].children[0]
      assert.equal(sheets[0].props['data-dsh-memory-style'], 'panel')
      // A stale sheet after a hot update leaves tabs and the colour picker unstyled.
      assert.match(css, /\.dm-color-trigger\s*\{[^}]*height:\s*var\(--sz-24\)/)
      assert.match(css, /\.dm-step\s*\{[^}]*width:fit-content;min-width:108px/)
      assert.match(css, /\.dm-step-mid\s*\{[^}]*align-items:baseline[^}]*translateY\(-\.5px\)/)
      assert.match(css, /field-sizing:content;[^}]*-1px/)
      assert.match(css, /\.dm-tabs\s*\{[^}]*height:36px;[^}]*border-bottom:1px solid/)
      assert.match(css, /\.dm-tabs::after\s*\{[^}]*height:2px/)
      assert.match(css, /--r-ctl:12px;/)
      assert.match(css, /--dm-spring:linear\(/)
      assert.match(css, /prefers-reduced-motion:reduce/)
      assert.match(css, /\.dm-group,[^{}]*\{padding:0;border:0;background:transparent\}/)
      assert.match(css, /scrollbar-width:none; -ms-overflow-style:none;/)
      assert.match(css, /::-webkit-scrollbar\s*\{\s*display:none;width:0;height:0/)
      if (status === 'ready') {
        const tabs = panel.children.find(node => node?.props?.className === 'dsh-memory-page-top')
          .children.find(node => node?.props?.role === 'tablist')
        assert.equal(tabs.props.className,'dm-tabs')
        const items = Array.from(tabs.children.flat())
        assert.equal(items.length, 3)
        assert.equal(items.filter(item => item.props['aria-selected']).length, 1)
        for (const item of items) {
          assert.equal(item.props.role, 'tab')
          assert.equal(item.props.tabIndex, item.props['aria-selected'] ? 0 : -1)
        }
      }
      for (const token of ['.dm-seg','.dm-palette i','.dm-custom input','.dm-group','.dsh-memory-activity-totals']) {
        assert.ok(css.includes(token),token)
      }
      assert.doesNotMatch(css,/gradient\(|backdrop-filter|scrollbar-width:\s*(auto|thin)|width:\s*168px|\.dm-health|overflow(?:-y)?\s*:\s*(auto|scroll)/i)
    }
    second.dispose()
    assert.deepEqual([...styles],[other])
  }
})
