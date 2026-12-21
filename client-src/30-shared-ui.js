    function messageOf(error) {
      if (error === null || error === undefined) return 'unknown error'
      return typeof error.message === 'string' && error.message !== '' ? error.message : String(error)
    }

    // Old releases kept a singleton in <head>. It can outlive the plugin
    // across a live update. Never adopt a node another instance can remove.
    function removeLegacyStyles() {
      if (typeof document === 'undefined') return
      const selector = 'style[data-plugin-css="' + PACKAGE + '/client.css"]'
      for (const node of document.querySelectorAll(selector)) node.remove()
    }

    // Let React commit the stylesheet with the view in its own document.
    // An old instance can unmount at any point without touching this one.
    function panelRoot(...children) {
      return h('div', { className: 'dsh-memory-root' },
        h('style', { 'data-dsh-memory-style': 'panel' }, CSS), ...children)
    }

    function Chevron({ back = false }) {
      return h('svg', { className: 'dm-chev', viewBox: '0 0 16 16', fill: 'none',
        stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round',
        'aria-hidden': true, focusable: false },
        h('path', { d: back ? 'M10 3.5 5.5 8 10 12.5' : 'M6 3.5 10.5 8 6 12.5' }))
    }

    function strictCodec(typeSymbol) {
      return {
        mode: 'strict',
        typeSymbol,
        create: () => ({ parse: (value) => value }),
      }
    }

    function descriptorFor(method) {
      return {
        id: PACKAGE + '#dshMemory/' + method,
        service: NAMESPACE,
        namespace: NAMESPACE,
        method,
        invocation: { kind: 'direct' },
        parameters: [{
          name: 'input',
          wire: 'input',
          source: 'json',
          codec: strictCodec(PACKAGE + '#PanelInput'),
        }],
        result: strictCodec(PACKAGE + '#' + RESULT_TYPES[method]),
        sourceLocation: { file: 'host/remote.js', line: 1, column: 1 },
      }
    }

    const CONTRIBUTION = {
      package: PACKAGE,
      descriptors: Object.keys(RESULT_TYPES).map(descriptorFor),
    }

    async function remoteCall(service, method, input) {
      const invoke = service[method]
      if (typeof invoke !== 'function') throw new Error('Remote method ' + method + ' is not mounted')
      const result = await invoke.call(service, input)
      if (result !== null && typeof result === 'object' && result.ok === true) return result.value
      const failure = result !== null && typeof result === 'object' ? result.error : undefined
      const error = new Error(failure && typeof failure.message === 'string' ? failure.message : 'Remote call failed')
      if (failure && typeof failure.code === 'string') error.code = failure.code
      throw error
    }

    async function webServerCall(path, method, input) {
      const response = await fetch(path, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ method, input: input === undefined ? {} : input }),
      })
      if (!response.ok) throw new Error('Memory RPC failed with HTTP ' + response.status)
      let payload
      try {
        payload = await response.json()
      } catch {
        throw new Error('Memory RPC returned invalid JSON')
      }
      if (payload !== null && typeof payload === 'object' && payload.ok === true) return payload.value
      const failure = payload !== null && typeof payload === 'object' ? payload.error : undefined
      throw new Error(failure && typeof failure.message === 'string' ? failure.message : 'Memory RPC failed')
    }

    /**
     * Async transport state readable through useSyncExternalStore: the panel
     * renders a loading or unavailable state instead of a blank section.
     */
    function createTransportStore(ctx) {
      let state = { status: 'loading', call: null, error: '' }
      const listeners = new Set()
      let unmounted = null
      let disposed = false
      const publish = (next) => {
        if (disposed) return
        state = next
        for (const listener of [...listeners]) listener()
      }
      const subscribe = (listener) => {
        listeners.add(listener)
        return () => {
          listeners.delete(listener)
        }
      }
      const getState = () => state
      const boot = globalThis[BOOT_GLOBAL]
      if (boot !== null && typeof boot === 'object' && typeof boot.path === 'string' && boot.path.startsWith('/')) {
        publish({ status: 'ready', call: (method, input) => webServerCall(boot.path, method, input), error: '' })
      } else {
        void (async () => {
          try {
            const remote = ctx.get('remote')
            if (remote === undefined || remote === null || typeof remote.$mount !== 'function') {
              publish({ status: 'unavailable', call: null, error: 'the remote service is not mounted' })
              return
            }
            const release = await remote.$mount(CONTRIBUTION)
            if (disposed) {
              try {
                void release?.()
              } catch {
                // The page is going away; nothing else to release.
              }
              return
            }
            unmounted = release
            const service = ctx.get(SERVICE_KEY)
            if (service === undefined) {
              publish({ status: 'unavailable', call: null, error: 'remote.' + NAMESPACE + ' is not mounted' })
              return
            }
            publish({ status: 'ready', call: (method, input) => remoteCall(service, method, input), error: '' })
          } catch (error) {
            publish({ status: 'unavailable', call: null, error: messageOf(error) })
          }
        })()
      }
      return {
        subscribe,
        getState,
        dispose: () => {
          disposed = true
          listeners.clear()
          try {
            void unmounted?.()
          } catch {
            // Remote disposal is best effort on page teardown.
          }
        },
      }
    }

    function formatTime(value, locale) {
      if (typeof value !== 'number' || !Number.isFinite(value)) return '\u2014'
      const date = new Date(value)
      try {
        return new Intl.DateTimeFormat(locale || undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(date)
      } catch {
        return date.toLocaleString()
      }
    }

    function SettingRow({ label, hint, error, children }) {
      const descriptionId = React.useId()
      const hasDescription = Boolean(hint || error)
      return h('div', { className: 'dsh-memory-settings-row' },
        h('div', { className: 'dsh-memory-settings-copy' },
          h('span', { className: 'dsh-memory-settings-label' }, label),
          hasDescription ? h('div', { id: descriptionId },
            hint ? h('p', { className: 'dsh-memory-help' }, hint) : null,
            error ? h('p', { className: 'dsh-memory-field-error', role: 'alert' }, error) : null) : null),
        h('div', { className: 'dsh-memory-settings-control' },
          typeof children === 'function' ? children(hasDescription ? descriptionId : undefined) : children))
    }

    function projectName(key, t) {
      const name = key.replace(/-[0-9a-f]{12}$/, '')
      return name === 'default-workspace' ? t('project.default') : name || key
    }

    function projectOptionsFor(keys, t) {
      const names = keys.map(key => projectName(key, t))
      const seen = new Set()
      const duplicates = new Set()
      for (const name of names) {
        if (seen.has(name)) duplicates.add(name)
        seen.add(name)
      }
      return keys.map((key, i) => h('option', { key, value: key, title: key }, duplicates.has(names[i]) ? key : names[i]))
    }

    // Re-measure translated labels and host font/width changes. The indicator
    // is a pseudo-element so it never enters the tab order or radio group.
    function indicatorRef() {
      let observer
      return node => {
        observer?.disconnect()
        if (!node) return
        const measure = () => {
          const button = node.querySelector(':scope > :is([aria-selected=true],[aria-checked=true])')
          if (!button?.offsetWidth) return
          node.style.setProperty('--dm-offset', button.offsetLeft + 'px')
          node.style.setProperty('--dm-width', button.offsetWidth + 'px')
        }
        measure()
        observer = new ResizeObserver(measure)
        for (const button of node.children) observer.observe(button)
      }
    }

    function pulse(node, name) {
      if (!node || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return
      node.classList.remove(name)
      void node.offsetWidth
      node.classList.add(name)
    }

    function radioKeys(event) {
      if (event.target.tagName !== 'BUTTON') return
      const items = [...event.currentTarget.querySelectorAll(':scope > button:not(:disabled)')]
      const index = items.indexOf(event.target)
      const next = { ArrowRight:index+1, ArrowDown:index+1, ArrowLeft:index-1, ArrowUp:index-1, Home:0, End:items.length-1 }[event.key]
      if (next == null || index < 0) return
      event.preventDefault()
      const target = items[(next + items.length) % items.length]
      target.focus()
      target.click()
    }

    function Saved({ stamp, t }) {
      const [visible, setVisible] = React.useState(false)
      React.useEffect(() => {
        if (!stamp) { setVisible(false); return }
        setVisible(true)
        const timer = setTimeout(() => setVisible(false), 1560)
        return () => clearTimeout(timer)
      }, [stamp])
      return h('span',{className:'dm-saved',role:'status','data-visible':visible,'aria-hidden':!visible},stamp ? '✓ ' + t('settings.saved') : null)
    }

    // Only the innermost page is visible. The parent stays mounted to keep
    // its query, caret, pagination and trigger available when going back.
    function Page({ t, title, stamp, onClose, busy = false, children, origin }) {
      const root = React.useRef(null)
      const back = React.useRef(null)
      const close = React.useRef(null)
      close.current = () => { if (!busy) onClose() }
      React.useLayoutEffect(() => {
        const node = root.current
        const previous = origin?.current ?? document.activeElement
        const escape = event => {
          if (event.key !== 'Escape' || event.isComposing || node.querySelector('.dm-page')) return
          event.preventDefault()
          event.stopImmediatePropagation()
          close.current()
        }
        window.addEventListener('keydown', escape, true)
        back.current.focus({ preventScroll: true })
        node.scrollIntoView({ block: 'start' })
        return () => {
          window.removeEventListener('keydown', escape, true)
          requestAnimationFrame(() => {
            if (previous?.isConnected && previous.getClientRects().length && !previous.closest('[hidden]')) {
              pulse(previous.closest('.dsh-memory-root'), 'dm-return')
              previous.focus({ preventScroll: true })
              previous.scrollIntoView({ block: 'nearest' })
            }
          })
        }
      }, [])
      return h('section', { ref: root, className: 'dm-page' },
        h('header',{className:'dsh-memory-header'},
          h('button', { className: 'dm-back', type:'button', ref:back, disabled:busy, onClick:()=>close.current() }, h(Chevron, { back:true }), t('ui.back')),
          h(Saved,{stamp,t})),
        title ? h('h2',{className:'dsh-memory-heading'},title) : null, children)
    }

    function Drill({ t, className, children, disabled, triggerRef, onOpen, onExit, title, busy, suspended, open, onChange }) {
      const [local, setLocal] = React.useState(false)
      const active = open ?? local
      const ref = React.useRef(null)
      const [head, ...content] = React.Children.toArray(children)
      const change = value => {
        if (open == null) setLocal(value)
        onChange?.(value)
        if (value) onOpen?.()
        else onExit?.()
      }
      return h('div', { className },
        h('button', { type:'button', className:'dm-link', disabled, ref:node=>{ref.current=node; triggerRef?.(node)},
          onClick:()=>change(true) }, head, h(Chevron)),
        active && !suspended ? h(Page,{ t, origin:ref, busy, title, onClose:()=>change(false) },
          title ? null : h('div',{className:'dm-page-label'},head), content) : null)
    }

    function Choice({ t, children, value, onChange, disabled, list, chips, 'aria-label': label }) {
      const options = React.Children.toArray(children).map(child => ({
        value:String(child.props.value), label:child.props.children, title:child.props.title, disabled:child.props.disabled,
      }))
      const [query,setQuery]=React.useState('')
      const [open,setOpen]=React.useState(false)
      const selected=options.find(item=>item.value===String(value))
      const pick=item=>{
        setOpen(false)
        setQuery('')
        if (item!==selected) onChange({target:{value:item.value}})
      }
      const long = list || (!chips && options.length>4)
      const matches=options.filter(item=>!long || [item.label,item.title].join(' ').toLowerCase().includes(query.trim().toLowerCase()))
      const buttons=h('div',{className:long?'dm-choices':chips?'dm-chips':'dm-seg',role:'radiogroup',ref:long||chips?undefined:indicatorRef(),'aria-label':label,onKeyDown:radioKeys},
        matches.map(item=>h('button',{key:item.value,type:'button',role:'radio',title:item.title,'aria-label':!long?item.title:undefined,
          tabIndex:item===(matches.includes(selected)?selected:matches.find(o=>!o.disabled)) ? 0 : -1,disabled:disabled||item.disabled,
          'aria-checked':item===selected,onClick:()=>pick(item)},item.label,long&&item===selected?' ✓':'')))
      if (!long) return buttons
      return h(Drill,{t,title:label,disabled,open,onChange:next=>{setQuery('');setOpen(next)},className:'dm-choice-link'},
        h('span',{title:selected?.title},selected?.label || value || label),
        options.length>12?h('input',{className:'dsh-memory-input',type:'search',value:query,placeholder:t('filter.search'),
          onChange:e=>setQuery(e.target.value),'aria-label':t('filter.search')}):null,
        matches.length ? buttons : h('p',{className:'dsh-memory-muted'},t('list.noMatch')))
    }

    function Field({label,hint,wide,children}) {
      return h('div',{className:'dsh-memory-field'+(wide?' dsh-memory-field-wide':''),role:'group','aria-label':label},
        h('div',{className:'dsh-memory-field-copy'},h('span',{className:'dsh-memory-field-label'},label),
          hint?h('span',{className:'dsh-memory-help'},hint):null),
        React.isValidElement(children) && typeof children.type==='string' && !children.props['aria-label']
          ? React.cloneElement(children,{'aria-label':label}) : children)
    }

    function GrowingText(props) {
      const ref=React.useRef(null)
      React.useLayoutEffect(()=>{
        const node=ref.current
        const fit=()=>{
          if (!node.clientWidth) return
          node.style.height='auto'
          node.style.height=(node.scrollHeight+2)+'px'
        }
        fit()
        let width=node.clientWidth
        const watch=new ResizeObserver(()=>{if(node.clientWidth!==width){width=node.clientWidth;fit()}})
        watch.observe(node)
        return ()=>watch.disconnect()
      },[props.value])
      return h('textarea',{...props,ref:node=>{ref.current=node;if(props.focusRef)props.focusRef.current=node},focusRef:undefined})
    }
