    function revisionDiff(older, newer) {
      if (older === null || newer === null) return null
      const before = String(older.content ?? '')
      const after = String(newer.content ?? '')
      if (before === after) return null
      let start = 0
      while (start < before.length && start < after.length && before[start] === after[start]) start += 1
      let endBefore = before.length - 1
      let endAfter = after.length - 1
      while (endBefore >= start && endAfter >= start && before[endBefore] === after[endAfter]) {
        endBefore -= 1
        endAfter -= 1
      }
      return { removed: before.slice(start, endBefore + 1), added: after.slice(start, endAfter + 1) }
    }

    function ExtractionStatus({ stats, call, t, onSaved, focusRef }) {
      const [retrying, setRetrying] = React.useState(false)
      const [notice, setNotice] = React.useState('')
      const [open,setOpen]=React.useState(false)
      const [inspection, setInspection] = React.useState(null)
      const inspectGeneration = React.useRef(0)
      const counts = stats.capture ?? {}
      const states = ['pending', 'running', 'partial', 'failed', 'unknown']
      const inspectStates = ['partial', 'failed', 'pending', 'unknown']
      const captureTasks = review => Array.isArray(review?.tasks) ? review.tasks : []
      const queued = states.filter(state => counts[state] > 0)
      const showTasks = queued.some(state => state !== 'running') || stats.health?.issues?.some(code => CAPTURE_HEALTH_ISSUES.includes(code))
      const stopped = Math.min(counts.partial ?? 0, stats.captureStoppedPartial ?? 0)
      const displayCounts = { ...counts, partial: (counts.partial ?? 0) - stopped, stopped }
      const warning = ['partial', 'failed', 'unknown'].some(state => displayCounts[state] > 0)
      const value = [...(stats.captureEnabled ? [] : [t('activity.off')]),
        ...[...states, 'stopped'].filter(state => displayCounts[state] > 0)
          .map(state => t('activity.queue.' + state, { count: displayCounts[state] }))].join(' · ') || t('activity.idle')
      const inspect = async () => {
        if (!call) return
        const generation = ++inspectGeneration.current
        setInspection(null)
        try {
          const status = await call('captureStatus', {})
          if (generation === inspectGeneration.current) setInspection({ status })
        } catch (failure) {
          if (generation === inspectGeneration.current) setInspection({ error: messageOf(failure) })
        }
      }
      const retryCapture = async task => {
        if (!call || retrying || !task.recovery.eligible) return
        const confirmUnknown=task.recovery.requiresConfirmation===true
        const question=t(confirmUnknown?'settings.captureUnknownConfirm':'ui.retryAsk')
        if (!window.confirm(t('activity.queue.'+task.status,{count:1})+' · '+task.id+'\n'+question)) return
        setRetrying(true)
        setNotice('')
        try {
          await call('captureRetry',{taskId:task.id,confirmUnknown,expectedRevision:task.revision})
          setNotice(t('settings.captureRetried'))
          await onSaved()
        } catch (failure) {
          setNotice(t('settings.captureRetryFailed',{reason:messageOf(failure)}))
        } finally {
          await inspect()
          setRetrying(false)
        }
      }
      const review=inspection?.status
      const tasks=captureTasks(review).filter(task=>inspectStates.includes(task.status))
      const total=inspectStates.reduce((sum,state)=>sum+(review?.counts?.[state]??0),0)
      const [offset,setOffset]=React.useState(0)
      const start=offset<tasks.length?offset:0
      const heading=h(ActivityHeading,{title:t('activity.extraction'),value,warning})
      if (!open && (!showTasks || !call)) return h('div',{className:'dsh-memory-activity-line'},heading)
      return h(Drill,{t,triggerRef:focusRef,title:t('ui.queue'),open,onChange:setOpen,busy:retrying,
        onOpen:()=>{setOffset(0);setNotice('');void inspect()}},
        h('span',{className:'dsh-memory-activity-line'},heading),
        h('div',{className:'dsh-memory-pair'},value,h('button',{type:'button',className:'dsh-memory-button',disabled:retrying,onClick:inspect},t('actions.refresh'))),
        stats.captureBudget?.automaticPaused && counts.pending ? h('p',null,t('settings.capturePaused')):null,
        !inspection?h('p',{role:'status'},t('settings.loading')):null,
        inspection?.error?h('p',{role:'alert'},inspection.error):null,
        notice?h('p',{role:'status'},notice):null,
        review && tasks.length<total ? h('p',null,t('settings.captureRecentTasks',{shown:tasks.length,total})):null,
        review && !total?h('p',null,t('settings.captureNoTasks')):null,
        h('ul',{className:'dsh-memory-history'},tasks.slice(start,start+10).map(task=>{
          const stopped=task.status==='partial'&&!task.recovery?.eligible
          const state=stopped?'stopped':task.status
          const canRetry=task.recovery?.eligible===true&&!task.continuationTaskIds?.length
          const ref=[task.id,task.resultRequestId,task.resultFailureCode,task.resultHttpStatus].filter(Boolean).join(' · ')
          return h('li',{key:task.id,className:'dsh-memory-history-item'},
            h('strong',null,t('activity.queue.'+state,{count:1}),' · ',t('ui.task',{part:task.segmentIndex==null?'—':(task.segmentIndex+1)+'/'+task.total,tries:task.attempts})),
            h('p',null,(stopped?task.recovery?.reason:task.reason)||task.recovery?.reason||t('settings.captureNoReason')),
            h('p',{className:'dsh-memory-muted'},ref),
            canRetry?h('div',{className:'dsh-memory-pair'},t('settings.captureRetryCost'),
              h('button',{type:'button',className:'dsh-memory-button',disabled:retrying,onClick:()=>retryCapture(task)},t('ui.retry'))):null)
        })), h(InsightPages,{offset:start,size:10,total:tasks.length,setOffset,t}))
    }

    function ActivityTrends({ stats, activity, locale, t }) {
      const storage = stats.captureStorage
      const calls = stats.captureBudget?.used
      const storageNotice = stats.captureStorageState === 'checking' ? 'settings.captureStorageChecking'
        : stats.captureStorageState === 'unavailable' ? 'settings.captureStorageUnavailable' : null
      const [open, setOpen] = React.useState(false)
      const totals = stats.usage?.totals
      const tokens = (totals?.injectTokens ?? 0) + (totals?.extractTokens ?? 0)
      return h(Drill, { t, className: 'dsh-memory-trends-section dsh-memory-disclosure', open,onChange:setOpen,title:t('activity.trends') },
        h('span', { className: 'dsh-memory-disclosure-head' },
          h('span', { className: 'dsh-memory-activity-label' }, t('activity.trends')),
          totals && !open ? h('span', { className: 'dsh-memory-muted' }, t('activity.usageSummary', { tokens: tokens.toLocaleString(locale) })) : null),
        open ? h('div', { className: 'dsh-memory-trends-body' },

          h(TokenTrend, { usage: stats.usage, t }),
          Number.isSafeInteger(calls) || storage || storageNotice ? h('div', { className: 'dsh-memory-trend-facts' },
            Number.isSafeInteger(calls) ? h('span', null, t('settings.captureCallsToday', { used: calls.toLocaleString(locale) })) : null,
            storage ? h('span', null, t('settings.captureStorage', {
              sources: String(storage.sources?.count ?? 0),
              size: ((storage.bytes ?? 0) / 1024 / 1024).toFixed(1) + ' MB',
              tasks: String(storage.tasks ?? 0),
            })) : storageNotice ? h('span', { role: 'status' }, t(storageNotice)) : null) : null) : null)
    }

    const CAPTURE_HEALTH_ISSUES = ['capture-incomplete', 'capture-unknown', 'extraction-route-unavailable']
    const HEALTH_DESTINATIONS = {
      'capture-incomplete': 'extraction', 'capture-unknown': 'extraction', 'extraction-route-unavailable': 'extraction',
      'lexical-failed': 'index', 'semantic-failed': 'semantic', 'injection-failed': 'injection',
      'obsidian-failed': 'sync', 'settings-invalid': 'capture', 'settings-unreadable': 'capture',
    }

    function HealthStatus({ health, t, onNavigate, semanticAvailable }) {
      const [open,setOpen]=React.useState(false)
      if (!health) return null
      const download = () => {
        const blob = new Blob([JSON.stringify(health, null, 2)], { type: 'application/json' })
        const url = URL.createObjectURL(blob), anchor = document.createElement('a')
        anchor.href = url; anchor.download = 'dsh-memory-diagnostics.json'; anchor.click()
        setTimeout(() => URL.revokeObjectURL(url), 1000)
      }
      const unavailable = health.status === 'unavailable'
      const checks = Object.entries(health.components ?? {}).filter(([key]) => key !== 'semantic' || !semanticAvailable)
      const sections = ['waiting', 'running', 'disabled', 'ready'].flatMap(state => {
        const labels = checks.filter(([, check]) => check.state === state).map(([key]) => t('health.component.' + key))
        return labels.length ? [h('p', { key: state, className: 'dsh-memory-muted' },
          t('health.state.' + state), ' · ', labels.join(t('health.separator')))] : []
      })
      const linked = new Set()
      const issues = health.issues.length ? h('ul', { className: 'dsh-memory-activity-issues', role: 'status' },
        health.issues.map(code => {
          const target = HEALTH_DESTINATIONS[code]
          const action = onNavigate && target && !linked.has(target) && (target !== 'semantic' || semanticAvailable)
          if (action) linked.add(target)
          return h('li', { key: code },
            h('div', { className: 'dsh-memory-health-issue' }, h('span', null, t('health.' + code),
              code === 'corrupt-lines' && health.counts?.corruptLines ? ' ' + t('health.corrupt', { count: health.counts.corruptLines }) : null),
              action ? h('button', { type: 'button', className: 'dsh-memory-button', onClick: () => {setOpen(false);onNavigate(target)} },
                t('health.action.' + target)) : null))
        })) : null
      return h('section', null,
        h(ActivityDisclosure, { t, title: t('health.title'), value: t('health.' + health.status), warning: health.status !== 'ok', open,onChange:setOpen },
          unavailable ? null : issues, sections,
          h('div', { className: 'dsh-memory-detail-actions' },
            h('button', { type: 'button', className: 'dsh-memory-button', title: t('health.hint'), onClick: download }, t('health.download')))),
        unavailable ? issues : null)
    }

    function SemanticModelControls({ call, initial, t, focusRef }) {
      const [status, setStatus] = React.useState(initial)
      const [folder, setFolder] = React.useState('')
      const [busy, setBusy] = React.useState('')
      const [error, setError] = React.useState('')
      const operationVersion = React.useRef(0), statusVersion = React.useRef(0)
      const active = ['preparing', 'downloading', 'importing', 'loading', 'indexing'].includes(status?.state)
      React.useEffect(() => {
        if (!busy && !active) setStatus(initial)
      }, [initial])
      React.useEffect(() => {
        if (!call || (!busy && !active)) return undefined
        let stopped = false
        const read = () => {
          const version = ++statusVersion.current
          return call('semanticModel', { action: 'status' }).then(value => {
            if (!stopped && version === statusVersion.current) { setStatus(value); setError('') }
          }).catch(value => { if (!stopped && version === statusVersion.current) setError(messageOf(value)) })
        }
        void read()
        const timer = setInterval(read, 1200)
        return () => { stopped = true; clearInterval(timer) }
      }, [call, busy, active])
      const run = async (action) => {
        const version = ++operationVersion.current
        statusVersion.current++
        setBusy(action);setError('')
        try {
          const result = await call('semanticModel', { action, ...(action === 'import' ? { sourceDir: folder } : {}) })
          if (version === operationVersion.current) setStatus(result)
        } catch (value) { if (version === operationVersion.current) setError(messageOf(value)) }
        finally { if (version === operationVersion.current) setBusy('') }
      }
      const title = t('recall.semantic')
      const value = t('recall.semantic.' + (status?.state ?? 'idle'))
      if (!call || status?.state === 'disabled') return h(ActivityDisclosure, { t, title, value })
      const progress = status?.progress
      return h(ActivityDisclosure, { t, title, value, warning: !!status?.error || status?.state === 'failed', focusRef },
        progress?.total ? h('p', { className: 'dsh-memory-muted', role: 'status' },
          t('recall.model.progress', { file: progress.asset ?? '', done: String(progress.downloaded ?? 0), total: String(progress.total) })) : null,
        progress?.total ? h('progress', { max: progress.total, value: Math.min(progress.total, progress.downloaded ?? 0), 'aria-label': t('recall.semantic') }) : null,
        status?.total ? h('p', { className: 'dsh-memory-muted' },
          t('recall.semanticProgress', { indexed: String(status.indexed), total: String(status.total) })) : null,
        h(SettingRow, { label: t('recall.model.folder'), hint: t('recall.model.folderHint') },
          description => h('input', { className: 'dsh-memory-settings-input', type: 'text', value: folder,
            title: folder || undefined, onChange: event => setFolder(event.target.value), 'aria-label': t('recall.model.folder'), 'aria-describedby': description })),
        h('div', { className: 'dsh-memory-settings-buttons' },
          active
            ? h('button', { type: 'button', className: 'dsh-memory-button', disabled: !!busy, onClick: () => run('cancel') }, t('recall.model.cancel'))
            : h('button', { type: 'button', className: 'dsh-memory-button', disabled: !!busy, onClick: () => run(status?.state === 'failed' ? 'retry' : 'prepare') },
              t(status?.state === 'failed' ? 'recall.model.retry' : 'recall.model.prepare')),
          h('button', { type: 'button', className: 'dsh-memory-button', disabled: !!busy || !folder.trim(), onClick: () => run('import') }, t('recall.model.import'))),
        error ? h('p', { className: 'dsh-memory-error-text', role: 'alert' }, error) : null)
    }

    const EMPTY_SESSION_SOURCE = { subscribe: () => () => {}, getSnapshot: () => null }
