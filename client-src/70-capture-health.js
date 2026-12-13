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
      const [inspection, setInspection] = React.useState(null)
      const inspectGeneration = React.useRef(0)
      const counts = stats.capture ?? {}
      const states = ['pending', 'running', 'partial', 'failed', 'unknown']
      const inspectStates = ['partial', 'failed', 'pending', 'unknown']
      const captureTasks = review => Array.isArray(review?.tasks) ? review.tasks : []
      const nextRecovery = (review, unconfirmedOnly = false) => {
        const eligible = captureTasks(review).filter(task => task.recovery?.eligible === true && !task.continuationTaskIds?.length)
        if (unconfirmedOnly) return eligible.find(task => task.recovery.requiresConfirmation === true)
        return inspectStates.map(state => eligible.find(task => task.status === state)).find(Boolean)
      }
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
      const retryCapture = async (unconfirmedOnly = false) => {
        if (call === null || retrying) return
        setRetrying(true)
        setNotice('')
        try {
          const status = await call('captureStatus', {})
          const task = nextRecovery(status, unconfirmedOnly)
          if (task === undefined) {
            setNotice(t('settings.captureNothing'))
            return
          }
          const confirmUnknown = task.recovery.requiresConfirmation === true
          if (confirmUnknown && !window.confirm(t('settings.captureUnknownConfirm'))) return
          await call('captureRetry', { taskId: task.id, confirmUnknown,
            ...(Number.isSafeInteger(task.revision) ? { expectedRevision: task.revision } : {}) })
          setNotice(t('settings.captureRetried'))
          onSaved()
          void inspect()
        } catch (failure) {
          setNotice(t('settings.captureRetryFailed', { reason: messageOf(failure) }))
        } finally {
          setRetrying(false)
        }
      }

      const reasons = new Map()
      const review = inspection?.status
      const next = nextRecovery(review)
      const reviewUnconfirmed = next && next.recovery.requiresConfirmation !== true && nextRecovery(review, true)
      let shown = 0
      for (const task of captureTasks(review)) {
        if (!inspectStates.includes(task.status)) continue
        const state = task.status === 'partial' && task.recovery?.eligible === false ? 'stopped' : task.status
        const statusReason = state === 'stopped'
          ? t('settings.captureStopped', { reason: task.recovery.reason })
          : task.reason || t('settings.captureNoReason')
        const diagnostics = [
          task.resultFailureCode ? t('settings.captureErrorCode', { code: task.resultFailureCode }) : null,
          Number.isInteger(task.resultHttpStatus) ? 'HTTP ' + task.resultHttpStatus : null,
          task.resultRequestId ? t('settings.captureRequestId', { id: task.resultRequestId }) : null,
        ]
        const reason = [statusReason, ...diagnostics].filter(Boolean).join(' · ')
        const key = JSON.stringify([state, reason])
        const group = reasons.get(key) ?? { state, reason, count: 0 }
        group.count++
        reasons.set(key, group)
        shown++
      }
      const total = inspectStates.reduce((sum, state) => sum + (review?.counts?.[state] ?? 0), 0)
      return h('section', { className: 'dsh-memory-extraction-status' },
        h('div', { className: 'dsh-memory-activity-line' },
          h(ActivityHeading, { title: t('activity.extraction'), value, warning })),
        stats.captureBudget?.automaticPaused && counts.pending > 0
          ? h('p', { className: 'dsh-memory-muted', role: 'status' }, t('settings.capturePaused')) : null,
        showTasks && call ? h('details', { ref: focusRef, className: 'dsh-memory-disclosure dsh-memory-extraction-tasks',
          onToggle: event => { if (event.currentTarget.open) void inspect() } },
          h('summary', { className: 'dsh-memory-disclosure-head' }, t('settings.captureInspect')),
          h('div', { className: 'dsh-memory-activity-details' },
            inspection === null ? h('p', { className: 'dsh-memory-muted', role: 'status' }, t('settings.loading')) : null,
            inspection?.error ? h('p', { className: 'dsh-memory-error-text', role: 'alert' }, inspection.error) : null,
            review && (shown < total || shown === 0) ? h('p', { className: 'dsh-memory-muted' },
              t(shown < total ? 'settings.captureRecentTasks' : 'settings.captureNoTasks', { shown, total })) : null,
            reasons.size ? h('ul', { className: 'dsh-memory-activity-issues' }, [...reasons].map(([key, item]) =>
              h('li', { key }, t('activity.queue.' + item.state, { count: item.count }), ' · ', item.reason))) : null,
            next ? h('div', { className: 'dsh-memory-detail-actions' },
              h('p', { className: 'dsh-memory-help' }, t('settings.captureRetryCost')),
              h('button', { type: 'button', className: 'dsh-memory-button', onClick: () => retryCapture(), disabled: retrying },
                t('settings.captureRetry')),
              reviewUnconfirmed ? h('button', { type: 'button', className: 'dsh-memory-button',
                onClick: () => retryCapture(true), disabled: retrying }, t('settings.captureReviewUnconfirmed')) : null) : null,
            notice ? h('p', { className: 'dsh-memory-settings-notice', role: 'status' }, notice) : null)) : null)
    }

    function ActivityTrends({ stats, activity, locale, t }) {
      const storage = stats.captureStorage
      const calls = stats.captureBudget?.used
      const storageNotice = stats.captureStorageState === 'checking' ? 'settings.captureStorageChecking'
        : stats.captureStorageState === 'unavailable' ? 'settings.captureStorageUnavailable' : null
      const [open, setOpen] = React.useState(false)
      const totals = stats.usage?.totals
      const tokens = (totals?.injectTokens ?? 0) + (totals?.extractTokens ?? 0)
      return h('details', { className: 'dsh-memory-trends-section dsh-memory-disclosure', open, onToggle: event => setOpen(event.currentTarget.open) },
        h('summary', { className: 'dsh-memory-disclosure-head' },
          h('span', { className: 'dsh-memory-section-title' }, t('activity.trends')),
          totals && !open ? h('span', { className: 'dsh-memory-muted' }, t('activity.usageSummary', { tokens: tokens.toLocaleString(locale) })) : null),
        open ? h('div', { className: 'dsh-memory-trends-body' },
          h(ActivityHeatmap, { activity, t, locale }),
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
              action ? h('button', { type: 'button', className: 'dsh-memory-button', onClick: () => onNavigate(target) },
                t('health.action.' + target)) : null))
        })) : null
      return h('section', null,
        h(ActivityDisclosure, { title: t('health.title'), value: t('health.' + health.status), warning: health.status !== 'ok', initialOpen: health.status === 'attention' },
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
      if (!call || status?.state === 'disabled') return h(ActivityDisclosure, { title, value })
      const progress = status?.progress
      return h(ActivityDisclosure, { title, value, warning: !!status?.error || status?.state === 'failed', focusRef },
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
