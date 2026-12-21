    function MemoryPanel(props) {
      const { t, store, sessionSource, sessionStatusSource } = props
      const locale = props.locale
      const transport = React.useSyncExternalStore(store.subscribe, store.getState, store.getState)
      const call = transport.status === 'ready' ? transport.call : null
      const session = React.useSyncExternalStore(sessionSource.subscribe, sessionSource.getSnapshot, sessionSource.getSnapshot)
      const sessionId = typeof session?.key === 'string' ? session.key : undefined
      const readRunning = React.useCallback(
        () => sessionStatusSource.getSnapshot()?.get(sessionId)?.running,
        [sessionStatusSource, sessionId],
      )
      const sessionRunning = React.useSyncExternalStore(sessionStatusSource.subscribe, readRunning, readRunning)

      const [scope, setScope] = React.useState('project')
      const [projectSelection, setProjectSelection] = React.useState({ sessionId: null, key: null })
      const [status, setStatus] = React.useState('')
      const [kind, setKind] = React.useState('')
      const [topic, setTopic] = React.useState('')
      const [queryInput, setQueryInput] = React.useState('')
      const [query, setQuery] = React.useState('')
      const [page, setPage] = React.useState(0)
      const [pageSize, setPageSize] = React.useState(10)
      const [view, setView] = React.useState('activity')
      const [healthTarget, setHealthTarget] = React.useState(null)
      const focusHealthTarget = React.useCallback(node => {
        if (!node) return
        node.scrollIntoView({ block:'nearest' })
        node.focus({ preventScroll:true })
        if (node.classList.contains('dm-link')) node.click()
        setHealthTarget(null)
      }, [])
      const [library, setLibrary] = React.useState(null)
      const [libraryLoading, setLibraryLoading] = React.useState(false)
      const [libraryError, setLibraryError] = React.useState('')
      const [libraryRefresh, setLibraryRefresh] = React.useState(0)
      const [dataState, setData] = React.useState(null)
      const [sessionPanel, setSessionPanel] = React.useState(null)
      const [loading, setLoading] = React.useState(true)
      const [error, setError] = React.useState('')
      const [notice, setNotice] = React.useState('')
      const [busy, setBusy] = React.useState('')
      const historyRequest = React.useRef(0)
      const settingsGuard = React.useRef(null)
      const [savedStamp,setSavedStamp] = React.useState(0)
      const confirmPreference = (ok, applied) => {
        // Commit only fields acknowledged by updateSettings. A quick return
        // to the panel can precede the subsequent stats refresh.
        if (applied) setData(prev => prev?.stats && prev.sessionId === sessionId
          ? { ...prev, stats:{ ...prev.stats, ...applied, settingsIssue:null } } : prev)
        setSavedStamp(ok ? Date.now() : 0)
      }
      const tabsRef = React.useRef(null)
      const [stale, setStale] = React.useState(false)
      const [sessionStale, setSessionStale] = React.useState(false)
      const [editing, setEditing] = React.useState(null)
      const [editError, setEditError] = React.useState('')
      const [confirmingId, setConfirmingId] = React.useState('')
      const [selection, setSelected] = React.useState([])
      const [historyRecord, setHistoryRecord] = React.useState(null)
      const [historyData, setHistoryData] = React.useState(null)
      const [historyError, setHistoryError] = React.useState('')
      const [historyBusy, setHistoryBusy] = React.useState(false)
      const [topicSuggestOpen, setTopicSuggestOpen] = React.useState(false)
      const [topicSuggestions, setTopicSuggestions] = React.useState(null)
      const [topicSuggestBusy, setTopicSuggestBusy] = React.useState(false)
      const [bulkTagOpen, setBulkTagOpen] = React.useState(false)
      const [bulkTagValue, setBulkTagValue] = React.useState('')
      const loadGeneration = React.useRef(0)
      const sessionRequestGeneration = React.useRef(0)
      const projectViewGeneration = React.useRef(0)
      const projectSelectionRef = React.useRef(projectSelection)
      projectSelectionRef.current = projectSelection
      const activeSessionId = React.useRef(sessionId)
      activeSessionId.current = sessionId
      const pageKey = JSON.stringify([sessionId,scope,projectSelection.key,page,pageSize,query,status,kind,topic])
      const activePage = React.useRef(pageKey)
      activePage.current = pageKey
      React.useEffect(()=>{
        setSelected([])
        setConfirmingId('')
        historyRequest.current++
        setHistoryRecord(null)
        setHistoryData(null)
        setEditing(null)
        setBulkTagOpen(false)
        setTopicSuggestOpen(false)
        setBulkTagValue('')
      },[pageKey,view])
      const data = dataState !== null && dataState.scope === scope && dataState.sessionId === sessionId ? dataState : null

      React.useEffect(() => {
        const timer = setTimeout(() => {
          setQuery(queryInput.trim())
          setPage(0)
        }, 300)
        return () => clearTimeout(timer)
      }, [queryInput])

      React.useEffect(() => {
        if (notice === '') return
        const timer = setTimeout(() => setNotice(''), 4000)
        return () => clearTimeout(timer)
      }, [notice])

      // Navigation can finish before an edit's refresh. The latest tab owns
      // that refresh, even when the edit was started in the previous tab.
      const dataset = ['memory', 'activity', 'profile'].includes(view) ? view : null
      const activeDataset = React.useRef(dataset)
      activeDataset.current = dataset
      const load = React.useCallback(async () => {
        if (call === null) return
        const requestedDataset = activeDataset.current
        const requestedSelection = projectSelection
        if (projectSelectionRef.current !== requestedSelection) return
        const request = ++loadGeneration.current
        const requestedSessionId = activeSessionId.current
        const requestedProjectView = projectViewGeneration.current
        const isCurrent = () => request === loadGeneration.current && requestedDataset === activeDataset.current &&
          requestedSessionId === activeSessionId.current &&
          requestedSelection === projectSelectionRef.current && requestedProjectView === projectViewGeneration.current
        setLoading(true)
        setError('')
        try {
          const stats = await call('stats', { scope, sessionId: requestedSessionId })
          if (!isCurrent()) return
          if (stats?.health?.status === 'unavailable') {
            setData({ scope, sessionId: requestedSessionId, projectKey: null, stats, list: null, activity: null, profile: null })
            return
          }
          const selectedProjectKey = scope === 'project'
            ? (requestedSelection.sessionId === requestedSessionId ? requestedSelection.key : null) ??
              stats?.currentProjectKey ?? stats?.browseableProjectKeys?.[0]
            : undefined
          const result = { pageKey, scope, projectKey: selectedProjectKey ?? null, sessionId: requestedSessionId, stats,
            activity: null, profile: null, list: null }
          if (requestedDataset === 'activity') {
            result.activity = await call('activity', { scope, projectKey: selectedProjectKey, days: 371 })
          } else if (requestedDataset === 'profile') {
            result.profile = await call('profile', { limit: 10 })
          } else if (requestedDataset === 'memory') {
            result.list = await call('list', {
              withUsage: true, scope, projectKey: selectedProjectKey, limit: pageSize, offset: page * pageSize,
              status: status || undefined, kind: kind || undefined, topic: topic || undefined, query: query || undefined,
            })
            result.projectKey = result.list?.projectKey ?? result.projectKey
          }
          if (isCurrent()) { setStale(false); setData(result) }
        } catch (failure) {
          if (isCurrent()) setError(messageOf(failure))
        } finally {
          if (request === loadGeneration.current) setLoading(false)
        }
      }, [call, scope, status, kind, topic, query, page, pageSize, sessionId, projectSelection, dataset])

      React.useEffect(() => {
        void load()
      }, [load])

      const refreshSessionPanel = React.useCallback(async () => {
        if (!call || !sessionId) return
        const request = ++sessionRequestGeneration.current
        const requestedSessionId = sessionId
        try {
          const stats = await call('stats', { sessionId: requestedSessionId, sessionOnly: true })
          if (request !== sessionRequestGeneration.current) return
          setSessionStale(false)
          setSessionPanel({ sessionId: requestedSessionId, usage: stats?.contextUsage,
            policy: stats?.sessionPolicy, report: stats?.lastRecall ?? null, injectEnabled: stats?.injectEnabled })
        } catch {
          if (request === sessionRequestGeneration.current) setSessionStale(true)
        }
      }, [call, sessionId])

      React.useEffect(() => {
        if (view !== 'activity' || !call || !sessionId) return undefined
        let disposed = false
        let timer
        const interval = sessionRunning === true ? 400 : sessionRunning === false ? 5000 : 1000
        const poll = async () => {
          await refreshSessionPanel()
          if (!disposed) timer = setTimeout(poll, interval)
        }
        void poll()
        return () => { disposed = true; sessionRequestGeneration.current++; clearTimeout(timer) }
      }, [view, call, refreshSessionPanel, sessionId, sessionRunning])

      React.useEffect(() => {
        if (view !== 'activity' || !call) return undefined
        let disposed = false
        let refreshing = false
        const timer = setInterval(async () => {
          if (refreshing) return
          refreshing = true
          try {
            const generation=loadGeneration.current
            const stats=await call('stats',{scope,sessionId})
            if (disposed || generation!==loadGeneration.current) return
            const projectKey=scope==='project' ?
              (projectSelection.sessionId===sessionId ? projectSelection.key : null) ?? stats.currentProjectKey ?? stats.browseableProjectKeys?.[0] : undefined
            const activity=stats.health?.status==='unavailable'?null:await call('activity',{scope,projectKey,days:371})
            if (disposed || generation!==loadGeneration.current) return
            setData({scope,sessionId,stats,activity,projectKey:projectKey??null,list:null,profile:null})
            setError('')
            setStale(false)
          } catch {
            if (!disposed) setStale(true)
          } finally { refreshing = false }
        }, 5000)
        return () => { disposed = true; clearInterval(timer) }
      }, [view, call, scope, sessionId, projectSelection])

      const reloadAfterRecallChange = React.useCallback(async () => {
        await Promise.all([load(), refreshSessionPanel()])
      }, [load, refreshSessionPanel])

      React.useEffect(() => {
        if (view !== 'library' || call === null) return undefined
        let cancelled = false
        setLibraryLoading(true)
        setLibraryError('')
        call('knowledgeList', {})
          .then((next) => { if (!cancelled) setLibrary(next) })
          .catch((failure) => { if (!cancelled) setLibraryError(messageOf(failure)) })
          .finally(() => { if (!cancelled) setLibraryLoading(false) })
        return () => { cancelled = true }
      }, [view, call, libraryRefresh])



      React.useEffect(() => {
        const listed = data?.pageKey===pageKey ? data.list : null
        if (listed === null || typeof listed.total !== 'number') return
        if (page > 0 && page * pageSize >= listed.total) {
          setPage(Math.max(0, Math.ceil(listed.total / pageSize) - 1))
        }
      }, [data, page, pageSize])

      const runAction = async (key, action, success, showError = setError) => {
        if (call === null || busy !== '') return
        const projectView = projectViewGeneration.current
        const targetPage = pageKey
        setBusy(key)
        showError('')
        try {
          const result = await action(call)
          if (projectView !== projectViewGeneration.current || targetPage !== activePage.current) return
          if (typeof success === 'function') success(result)
          else if (success) setNotice(t(success))
          await load()
        } catch (failure) {
          if (projectView === projectViewGeneration.current && targetPage===activePage.current) showError(messageOf(failure))
        } finally {
          setBusy('')
        }
      }

      const targetOf = (record) => ({
        id: record.id,
        expectedRevision: record.revision,
        scope: record.scope,
        projectKey: record.projectKey === null ? undefined : record.projectKey,
      })

      const approve = (record) => runAction('approve:' + record.id, (invoke) => invoke('update', {
        ...targetOf(record),
        patch: { status: 'active' },
      }), 'notice.approved')

      const archive = (record) => runAction('archive:' + record.id, (invoke) => invoke('update', {
        ...targetOf(record),
        patch: { status: 'archived' },
      }), 'notice.archived')

      const remove = (record) => {
        const projectView = projectViewGeneration.current
        return runAction('delete:' + record.id, (invoke) => invoke('removeMemory', targetOf(record)), 'notice.deleted')
          .then(() => { if (projectView === projectViewGeneration.current) setConfirmingId('') })
      }

      const restore = (record) => runAction('restore:' + record.id, (invoke) => invoke('restoreMemory', targetOf(record)), 'notice.restored')

      const purge = (record) => {
        if (!window.confirm(t('ui.purge'))) return
        void runAction('purge:' + record.id, (invoke) => invoke('purgeMemory', targetOf(record)), 'notice.purged')
      }

      const openHistory = async (record) => {
        if (call === null) return
        const request = ++historyRequest.current
        setHistoryRecord(record)
        setHistoryData(null)
        setHistoryError('')
        setHistoryBusy(true)
        try {
          const history = await call('history', targetOf(record))
          if (request !== historyRequest.current) return
          if (history.id !== record.id || history.projectKey !== record.projectKey ||
              history.scope !== record.scope || history.revisions[0]?.revision !== record.revision) throw Error(t('ui.changed'))
          setHistoryData(history)
        } catch (failure) {
          if (request===historyRequest.current) setHistoryError(messageOf(failure))
        } finally {
          if (request===historyRequest.current) setHistoryBusy(false)
        }
      }

      const restoreRevision = revision => {
        if (!historyRecord || historyRecord.id!==historyData?.id || busy || !window.confirm(t('ui.restore',{revision}))) return
        const request=historyRequest.current
        void runAction('revision:'+revision,invoke=>invoke('restoreRevision',{...targetOf(historyRecord),revision}),()=>{
          if(request===historyRequest.current) closeHistory()
          setNotice(t('notice.restored'))
        }, setHistoryError)
      }

      const toggleSelected = (id) => {
        setSelected((previous) => previous.includes(id)
          ? previous.filter((value) => value !== id)
          : [...previous, id])
      }

      const bulk = async (action, extra) => {
        if (!selected.length || loading || queryInput.trim()!==query || busy) return
        if (action==='delete' && !window.confirm(t('ui.delete',{count:selected.length}))) return
        const expectedRevisions = Object.fromEntries(items.filter(r=>selected.includes(r.id)).map(r=>[r.id,r.revision]))
        return runAction('bulk:' + action, invoke => invoke('bulkAction', { action, ...topicScope, ids: selected, expectedRevisions, ...extra }), result => {
          if (result.rolledBack === true) {
            setNotice(t('notice.bulkRolledBack', { failed: String(result.failedCount) })+' '+(result.failed?.[0]?.reason ?? ''))
          } else if (result.failedCount > 0) {
            setNotice(t('notice.bulkPartial', { updated: String(result.updatedCount), failed: String(result.failedCount) }))
          } else {
            setNotice(t('notice.bulkDone', { count: String(result.updatedCount) }))
          }
          setSelected([])
          setBulkTagOpen(false)
          setBulkTagValue('')
        })
      }

      const openTopicSuggestions = async () => {
        if (call === null) return
        const projectView = projectViewGeneration.current
        setTopicSuggestOpen(true)
        setTopicSuggestions(null)
        setTopicSuggestBusy(true)
        try {
          const suggestions = await call('topicSuggestions', topicScope)
          if (projectView === projectViewGeneration.current) setTopicSuggestions(suggestions)
        } catch (failure) {
          if (projectView === projectViewGeneration.current) {
            setError(messageOf(failure))
            setTopicSuggestOpen(false)
          }
        } finally {
          if (projectView === projectViewGeneration.current) setTopicSuggestBusy(false)
        }
      }

      const mergeTopic = item => runAction('topic:merge', invoke =>
        invoke('mergeTopics', { ...topicScope, from: item.from, to: item.to }), result => {
          setNotice(t('topic.merged', { count: String(result.merged ?? 0) }))
          setTopicSuggestOpen(false)
        })

      const submitBulkTag = () => {
        const tags = bulkTagValue.split(',').map((tag) => tag.trim()).filter((tag) => tag !== '')
        if (tags.length === 0) return
        void bulk('tag', { tags })
      }

      const rebuild = () => runAction('rebuild', (invoke) => invoke('rebuildIndex', {}), 'notice.rebuilt')

      const saveEdit = async patch => {
        if (!editing) return
        return runAction('save', invoke => invoke('update', { ...targetOf(editing), patch }), () => {
          setEditing(null)
          setNotice(t('notice.saved'))
        }, setEditError)
      }

      const previousView=React.useRef(view)
      React.useEffect(()=>{
        const prev=previousView.current
        previousView.current=view
        if (prev === view || !tabsRef.current) return
        const root = tabsRef.current.closest('.dsh-memory-root')
        const trigger = root.querySelector('#dm-open-'+prev)
        root.classList.remove('dm-return','dm-change')
        pulse(root,trigger?'dm-return':'dm-change')
        trigger?.focus()
        setSavedStamp(0)
      },[view])
      const heading = h('h2', { className: 'dsh-memory-heading' }, t('panel.title'))
      const header = h('header', { className: 'dsh-memory-header' }, heading,
        h(Saved,{stamp:savedStamp,t}))

      if (transport.status === 'loading') {

        return panelRoot(
          header,
          h('p', { className: 'dsh-memory-muted', role: 'status' }, t('list.loading')))
      }

      if (transport.status === 'unavailable') {
        return panelRoot(
          header,
          h('div', { className: 'dsh-memory-error-card', role: 'alert' },
            h('h3', { className: 'dsh-memory-error-title' }, t('list.unavailable.title')),
            h('p', { className: 'dsh-memory-error-text' }, t('list.unavailable.body')),
            transport.error === '' ? null : h('code', { className: 'dsh-memory-detail' }, transport.error)))
      }

      const stats = data === null ? null : data.stats
      const activeSessionPanel = sessionPanel?.sessionId === sessionId ? sessionPanel : null
      const listed = data?.pageKey===pageKey ? data.list : null
      const items = listed === null ? [] : listed.items
      const selected = selection.filter(id=>items.some(record=>record.id===id))
      const total = listed === null ? 0 : listed.total
      const kindCounts = listed !== null && listed.kindCounts !== undefined && listed.kindCounts !== null ? listed.kindCounts : {}
      const kindCountsTotal = Object.values(kindCounts).reduce((sum, value) => sum + (Number(value) || 0), 0)
      const topicCounts = listed !== null && listed.topicCounts !== undefined && listed.topicCounts !== null ? listed.topicCounts : {}
      const pageCount = Math.max(1, Math.ceil(total / pageSize))
      const projectOverride = projectSelection.sessionId === sessionId ? projectSelection.key : null
      const currentProjectKey = scope === 'project'
        ? (data?.scope === 'project' ? data.projectKey : projectOverride ?? stats?.currentProjectKey ?? stats?.browseableProjectKeys?.[0] ?? null)
        : null
      const topicScope = { scope, projectKey: typeof currentProjectKey === 'string' ? currentProjectKey : undefined }
      const projectOptions = [...new Set([...(stats?.projectKeys ?? []), ...(stats?.browseableProjectKeys ?? []),
        ...(typeof currentProjectKey === 'string' ? [currentProjectKey] : [])])]
      const selectProject = key => {
        if (scope !== 'project' || key === currentProjectKey) return
        projectViewGeneration.current += 1
        loadGeneration.current += 1
        setProjectSelection({ sessionId, key })
        setData(null)
        setPage(0)
        setStatus('')
        setKind('')
        setTopic('')
        setQueryInput('')
        setQuery('')
        setSelected([])
        setEditing(null)
        setEditError('')
        setConfirmingId('')
        setHistoryRecord(null)
        setHistoryData(null)
        setHistoryError('')
        setHistoryBusy(false)
        setTopicSuggestOpen(false)
        setTopicSuggestions(null)
        setTopicSuggestBusy(false)
        setBulkTagOpen(false)
        setBulkTagValue('')
        setError('')
        setNotice('')
      }
      const filtering = query !== '' || status !== '' || kind !== '' || topic !== ''
      const hasMemories = stats?.total > 0
      const showMissingProject = !filtering && scope === 'project' && currentProjectKey === null && hasMemories

      const main = ['brief','library','profile'].includes(view)?'memory':['data','obsidian'].includes(view)?'capture':view
      const secondary = main!==view
      const navigate = next => {
        if (next===view || settingsGuard.current?.(()=>setView(next))===false) return
        setHealthTarget(null)
        setSavedStamp(0)
        setView(next)
      }
      const track = indicatorRef()
      const viewTabs = h('div',{ref:node=>{tabsRef.current=node;track(node)},className:'dm-tabs',role:'tablist','aria-label':t('nav.sections'),onKeyDown:radioKeys},
        [['activity','activity'],['memory','memory'],['capture','settings']].map(([id,name])=>
          h('button',{type:'button',key:id,role:'tab','aria-selected':id===main,tabIndex:id===main?0:-1,
            onClick:()=>navigate(id)}, t('section.'+name))))
      const pageTop = secondary ? null : h('div',{className:'dsh-memory-page-top'},header,viewTabs)
      const links = ids=>h('div',{className:'dm-group dm-shortcuts'},ids.map(id=>h('button',{type:'button',key:id,
        id:'dm-open-'+id, className:'dm-link',onClick:()=>navigate(id)},
        h('span',null,t(id==='brief'?'section.brief':'view.'+id)),
        id==='data' || id==='obsidian' ? h('span',{className:'dsh-memory-muted'},
          id==='data'?t('settings.transfer'):stats?.obsidianVaultPath ? stats.obsidianFolder : t('settings.unset')) : null,h(Chevron))))
      const subview = content => panelRoot(h(Page,{t,stamp:savedStamp,title:view==='brief'?t('section.brief'):t('view.'+view),onClose:()=>navigate(main)},content))
      const navigateHealth = target => {
        const destination = { extraction: 'activity', semantic: 'activity', capture: 'capture',
          index: 'capture', injection: 'capture', sync: 'obsidian' }[target]
        if (!destination) return
        setHealthTarget(target)
        setView(destination)
      }
      const healthRef = target => target === healthTarget ? focusHealthTarget : null

      if (stats?.health?.status === 'unavailable') return panelRoot(header, h(HealthStatus, { health: stats.health, t }))

      if (view === 'brief') {
        return subview(h(React.Fragment,null,
          error ? h('p', { className: 'dsh-memory-error-text', role: 'alert' }, error) : null,
          h(ProjectBrief, { call, sessionId, t, locale, initialProject: stats?.currentProjectKey, projectKeys: stats?.projectKeys ?? [] })))
      }

      if (view === 'activity') {
        return panelRoot(pageTop,
          error ? h('div',{className:'dsh-memory-pair',role:'alert'},
            h('p',{className:'dsh-memory-error-text'},error),
            h('button',{type:'button',className:'dsh-memory-button',onClick:()=>load()},t('list.error.retry'))) : null,
          loading && !stats ? h('p',{role:'status'},t('list.loading')) : null,
          stats ? h('div', { className: 'dsh-memory-activity-view' },
            stale || sessionStale ? h('p',{role:'status',className:'dsh-memory-error-text'},t('ui.stale')):null,
            h(MemoryTotals, { stats, t, locale }),
            h(ActivityHeatmap,{activity:data?.activity,t,locale,onPreference:confirmPreference}),

            h('div', { className: 'dsh-memory-activity-overview' },
              h(ContextUsage, { sessionId,
                sample: activeSessionPanel === null ? null : { sessionId: activeSessionPanel.sessionId, usage: activeSessionPanel.usage },
                enabled: (activeSessionPanel?.injectEnabled ?? stats.injectEnabled) && activeSessionPanel?.policy?.read !== false, preparing: sessionRunning === true, t, locale }),
              h(MemoryStatus, { key: sessionId, call, sessionId, stats, sample: activeSessionPanel, refresh: refreshSessionPanel,
                running: sessionRunning, t, locale, onSaved: load, onRecallChange: reloadAfterRecallChange })),
            h('section', { className: 'dsh-memory-activity-operations' },
              h('h3', { className: 'dsh-memory-section-title' }, t('activity.operations')),
              h('div',{className:'dm-group'},h(HealthStatus, { health: stats.health, t, locale, call, refresh:load, onNavigate: call ? navigateHealth : null, semanticAvailable: Boolean(stats.semantic) }),
              h(ExtractionStatus, { stats, call, t, onSaved: load, focusRef: healthRef('extraction') }),
              activeSessionPanel?.report && activeSessionPanel.policy?.read === false ? h(RecallReport, { key: activeSessionPanel.report.at, report: activeSessionPanel.report, t, locale, call, onSaved: reloadAfterRecallChange }) : null,
              stats.semantic ? h(SemanticModelControls, { call, initial: stats.semantic, t, focusRef: healthRef('semantic') }) : null,
              stats.idleMaintenance ? h(ActivityDisclosure, { t, title: t('idle.title'), value: t('idle.' + stats.idleMaintenance) }) : null,
              h(ActivityTrends, { stats, activity: data?.activity, t, locale })))) : null)
      }

      if (view === 'profile') {
        return subview(h(React.Fragment,null,
          notice === '' ? null : h('p', { className: 'dsh-memory-notice', role: 'status' }, notice),
          error === '' ? null : h('p', { className: 'dsh-memory-error-text', role: 'alert' }, error),
          loading ? h('p',{role:'status'},t('list.loading')) : h(ProfileView, { profile: data === null ? null : data.profile, t })))
      }

      if (view === 'library') {
        return subview(h(React.Fragment,null,
          notice === '' ? null : h('p', { className: 'dsh-memory-notice', role: 'status' }, notice),
          error === '' ? null : h('p', { className: 'dsh-memory-error-text', role: 'alert' }, error),
          h(KnowledgeLibrary, { onConfigure: () => navigate('obsidian'),
            data: library,
            loading: libraryLoading,
            error: libraryError,
            t,
            call,
            projectKeys: stats?.projectKeys ?? (stats?.currentProjectKey ? [stats.currentProjectKey] : []),
            onChanged: () => {
              setLibraryRefresh((value) => value + 1)
            },
          })))
      }

      if (view === 'capture' || view === 'data' || view === 'obsidian') {
        const card = h(React.Fragment,null,
          notice ? h('p',{role:'status',className:'dsh-memory-notice'},notice):null,
          error ? h('p',{role:'alert',className:'dsh-memory-error-text'},error):null,
          h(SettingsCard,{stats,call,t,onSaved:load,onConfirmed:confirmPreference,group:view,onRebuild:rebuild,rebuilding:busy==='rebuild',
            actionBusy:busy!=='',focusRef:healthRef,guard:settingsGuard,sessionStore:store,key:view}))
        return secondary ? subview(card) : panelRoot(pageTop,card,
          h('section',null,h('h3',{className:'dsh-memory-settings-group-title'},t('settings.more')),links(['data','obsidian'])))
      }

      const suggestionItems = topicSuggestions !== null && Array.isArray(topicSuggestions.suggestions) ? topicSuggestions.suggestions : []
      const suggestionRows = suggestionItems.map((item) => {
        return h('li', { key: item.from + '>' + item.to, className: 'dsh-memory-history-item' },
          h('div', { className: 'dsh-memory-history-foot' },
            h('span', { className: 'dsh-memory-history-content' }, t('topic.mergeLine', {
              from: item.from,
              fromCount: String(item.fromCount),
              to: item.to,
              toCount: String(item.toCount),
            })),
            h('button', {
              type: 'button',
              className: 'dsh-memory-button',
              onClick: () => mergeTopic(item),
              disabled: busy !== '',
            }, t('topic.mergeAction'))))
      })
      const suggestionNode = suggestionRows.length === 0
        ? h('p', { className: 'dsh-memory-muted' }, t('topic.none'))
        : h('ul', { className: 'dsh-memory-history' }, suggestionRows)

      const revisionRows = (historyData !== null && Array.isArray(historyData.revisions) ? historyData.revisions : []).map((revision, index, revisions) => {
        const diff = revisionDiff(index + 1 < revisions.length ? revisions[index + 1] : null, revision)
        const diffNode = diff === null
          ? null
          : h('div', { className: 'dsh-memory-diff' },
            diff.removed === '' ? null : h('span', { className: 'dsh-memory-diff-del' }, t('history.diffRemoved', { text: diff.removed })),
            diff.added === '' ? null : h('span', { className: 'dsh-memory-diff-add' }, t('history.diffAdded', { text: diff.added })))
        const isCurrent = revision.revision === (historyData.revisions[0] === undefined ? -1 : historyData.revisions[0].revision)
        return h('li', { key: revision.revision, className: 'dsh-memory-history-item' },
          h('div', { className: 'dsh-memory-history-head' },
            h('strong', null, 'r' + revision.revision),
            h('span', { className: 'dsh-memory-status-pill', 'data-status': revision.status }, t('status.' + revision.status)),
            isCurrent ? h('span', { className: 'dsh-memory-row-meta' }, t('history.current')) : null),
          h('p', { className: 'dsh-memory-history-content' }, revision.content),
          diffNode,
          h('div', { className: 'dsh-memory-history-foot' },
            h('span', { className: 'dsh-memory-row-meta' }, t('history.time', { time: formatTime(revision.updatedAt, locale) })),
            isCurrent ? null : h('button', { type: 'button', disabled:!!busy, className: 'dsh-memory-button', onClick: () => restoreRevision(revision.revision) }, t('history.restore'))))
      })
      const closeHistory = () => { historyRequest.current++; setHistoryRecord(null); setHistoryData(null) }
      const pageFeedback = error ? h('p',{role:'alert',className:'dsh-memory-error-text'},error) :
        notice ? h('p',{role:'status',className:'dsh-memory-notice'},notice) : null
      const historyModal = historyRecord === null ? null : h(Page, { t, title: t('history.title'), busy: !!busy, onClose: closeHistory },
        historyBusy
          ? h('p', { className: 'dsh-memory-muted', role: 'status' }, t('history.loading'))
          : historyError !== ''
            ? h('p', { className: 'dsh-memory-error-text', role: 'alert' }, historyError)
            : h('ul', { className: 'dsh-memory-history' }, revisionRows),
        h('div', { className: 'dsh-memory-modal-actions' },
          h('button', { type: 'button', className: 'dsh-memory-button', onClick: closeHistory, disabled:!!busy }, t('actions.close'))))
      const closeBulkTag = () => { setBulkTagOpen(false); setBulkTagValue('') }
      const bulkTagModal = bulkTagOpen ? h(Page, { t, title: t('bulk.tagTitle'), onClose: closeBulkTag, busy: busy !== '' },
        pageFeedback,
        h('input', {
          className: 'dsh-memory-input',
          'aria-label': t('bulk.tagTitle'),
          value: bulkTagValue,
          placeholder: t('bulk.tagPlaceholder'),
          onChange: (event) => setBulkTagValue(event.target.value),
        }),
        h('div', { className: 'dsh-memory-modal-actions' },
          h('button', { type: 'button', className: 'dsh-memory-button', onClick: closeBulkTag, disabled: busy !== '' }, t('actions.cancel')),
          h('button', { type: 'button', className: 'dsh-memory-button dsh-memory-button-primary', disabled: bulkTagValue.trim() === '' || busy !== '', onClick: submitBulkTag }, t('bulk.tagApply')))) : null
      const closeTopicSuggestions = () => setTopicSuggestOpen(false)
      const topicModal = topicSuggestOpen ? h(Page, { t, title: t('topic.mergeTitle'), onClose: closeTopicSuggestions },
        pageFeedback,
        topicSuggestBusy ? h('p', { className: 'dsh-memory-muted', role: 'status' }, t('history.loading')) : suggestionNode,
        h('div', { className: 'dsh-memory-modal-actions' },
          h('button', { type: 'button', className: 'dsh-memory-button', onClick: closeTopicSuggestions }, t('actions.close')))) : null

      const topics = Object.keys(topicCounts).filter(key => key !== '__none__').sort()
      const showSelection = error === '' && items.length > 0 && selected.length > 0
      const selectionToolbar = h('div', { className: 'dsh-memory-bulk', 'data-inactive': !showSelection },
        h('span', { className: 'dsh-memory-bulk-count', role: 'status' }, t('ui.selection', { count: String(selected.length) })),
        h('div', { className: 'dsh-memory-bulk-actions' },
          h('button', {
            type: 'button', className: 'dsh-memory-button',
            disabled: items.every(record => selected.includes(record.id)),
            onClick: () => setSelected(items.map(record => record.id)),
          }, t('bulk.selectAll')),
          status === 'deleted'
            ? h('button', { type: 'button', className: 'dsh-memory-button', onClick: () => bulk('restore') }, t('bulk.restore'))
            : h('button', { type: 'button', className: 'dsh-memory-button', onClick: () => bulk('archive') }, t('bulk.archive')),
          status === 'deleted'
            ? null
            : h('button', { type: 'button', className: 'dsh-memory-button', onClick: () => setBulkTagOpen(true) }, t('bulk.tag')),
          h('button', { type: 'button', className: 'dsh-memory-button', onClick: event => {
            const firstSelected = event.currentTarget.closest('.dsh-memory-root')
              ?.querySelector('.dsh-memory-row[data-selected="true"] .dsh-memory-select-box')
            setSelected([])
            firstSelected?.focus({ preventScroll: true })
          } }, t('bulk.clear')),
          status === 'deleted' ? null : h('div', { className: 'dsh-memory-danger-actions' },
            h('button', { type: 'button', className: 'dsh-memory-button', 'data-danger': 'true', disabled: loading || !!busy || queryInput.trim()!==query, onClick: () => bulk('delete') }, t('bulk.delete')))))

      return panelRoot(pageTop,
        links(['brief','library','profile']),
        h('div', { className: 'dsh-memory-toolbar' },
          h('div', { className: 'dsh-memory-search-row' },
            h('div', { className: 'dsh-memory-search' },
              h('svg',{className:'dsh-memory-search-icon',viewBox:'0 0 16 16',fill:'none',stroke:'currentColor',
                strokeWidth:1.5,strokeLinecap:'round','aria-hidden':true},
                h('circle',{cx:7,cy:7,r:4.5}),h('path',{d:'M10.5 10.5 14 14'})),
              h('input', {
                className: 'dsh-memory-input',
                type: 'search',
                value: queryInput,
                placeholder: t('filter.searchPlaceholder'),
                onChange: event => setQueryInput(event.target.value),
                'aria-label': t('filter.search'),
              }),
              queryInput ? h('button',{className:'dm-search-clear',type:'button','aria-label':t('ui.clearSearch'),
                onClick:event=>{
                  event.currentTarget.previousElementSibling.focus()
                  setQueryInput('')
                  setQuery('')
                  setPage(0)
                }},'×') : null),
            h('button', {
              type: 'button',
              className: 'dsh-memory-button',
              onClick: () => runAction('refresh', async () => {}, null),
              disabled: loading || busy !== '',
            }, t('actions.refresh'))),
          h('div', { className: 'dsh-memory-scope' },
            h(Field, { label: t('filter.scope') },
            h(Choice, { t,
              chips:true, className: 'dsh-memory-select',
              value: scope,
              onChange: (event) => {
                projectViewGeneration.current += 1
                loadGeneration.current += 1
                setScope(event.target.value)
                setData(null)
                setPage(0)
                setStatus('')
                setKind('')
                setTopic('')
                setQueryInput('')
                setQuery('')
                setSelected([])
                setEditing(null)
                setConfirmingId('')
                setHistoryRecord(null)
                setHistoryData(null)
                setTopicSuggestOpen(false)
                setTopicSuggestions(null)
              },
              'aria-label': t('filter.scope'),
            },
            h('option', { value: 'project' }, t('filter.scope.project')),
            h('option', { value: 'global' }, t('filter.scope.global')))),
          scope === 'project' && projectOptions.length > 1 ? h(Field, { label: t('filter.project') },
            h(Choice, { t,
              list:true, className: 'dsh-memory-select dsh-memory-project-select',
              value: currentProjectKey ?? '',
              onChange: event => selectProject(event.target.value),
              'aria-label': t('filter.project'),
              title: currentProjectKey ?? '',
            }, projectOptionsFor(projectOptions, t))) : null),
          h('div', { className: 'dsh-memory-filter-details' },
            h(Field, { label: t('filter.status') },
            h(Choice, { t,
              chips:true, className: 'dsh-memory-select',
              value: status,
              onChange: (event) => {
                setStatus(event.target.value)
                setPage(0)
              },
              'aria-label': t('filter.status'),
            },
            h('option', { value: '' }, t('filter.status.all')),
            STATUSES.map((value) => h('option', { key: value, value }, t(value==='deleted'?'ui.trash':'status.' + value))))),
            h(Field, { label: t('filter.topic') },
              h(Choice, { t, list:true, className: 'dsh-memory-select', value: topic,
                'aria-label': t('filter.topic'),
                onChange: event => { setTopic(event.target.value); setPage(0) },
              },
              h('option', { value: '' }, t('filter.topic.all')),
              h('option', { value: '__none__' }, t('filter.topic.none')),
              topics.map(key => h('option', { key, value: key }, key + ' (' + String(topicCounts[key]) + ')')))),
            topics.length > 1 ? h('div', { className: 'dsh-memory-filter-actions' },
              h('button', { type: 'button', className: 'dsh-memory-button', onClick: openTopicSuggestions }, t('topic.suggest'))) : null)),
        notice === '' ? null : h('p', { className: 'dsh-memory-notice', role: 'status' }, notice),
        error === '' ? null : h('div', { className: 'dsh-memory-error-card', role: 'alert' },
          h('h3', { className: 'dsh-memory-error-title' }, t('list.error.title')),
          h('p', { className: 'dsh-memory-error-text' }, error),
          h('div', null, h('button', {
            type: 'button',
            className: 'dsh-memory-button',
            onClick: () => load(),
          }, t('list.error.retry')))),
        data === null ? null : h('div', { className: 'dsh-memory-list-context' },
          h('div', { className: 'dsh-memory-list-head', 'data-inactive': showSelection },
          h('div', { className: 'dsh-memory-kind-tabs', role: 'group', 'aria-label': t('filter.kind') },
            h('span',{className:'dm-filter-label'},t('filter.kind')),
            h('div',{className:'dm-chips',onKeyDown:radioKeys},
            h('button', {
              type: 'button',
              'aria-pressed': kind === '',
              'data-active': kind === '' ? 'true' : 'false',
              className: 'dsh-memory-kind-tab',
              onClick: () => {
                setKind('')
                setPage(0)
              },
            }, t('filter.kind.all'), h('span', { className: 'dsh-memory-kind-count' }, String(kindCountsTotal))),
            KINDS.map((value) => h('button', {
              key: value,
              type: 'button',
              'aria-pressed': kind === value,
              'data-active': kind === value ? 'true' : 'false',
              className: 'dsh-memory-kind-tab',
              onClick: () => {
                setKind(value)
                setPage(0)
              },
            }, t('kind.' + value), h('span', { className: 'dsh-memory-kind-count' }, String(kindCounts[value] ?? 0)))))),
          kind === '' && total === kindCountsTotal ? null
            : h('span', { className: 'dsh-memory-list-total' }, t('pager.total', { total: String(total) }))),
          selectionToolbar),
        (loading || data?.pageKey!==pageKey) && listed === null && !error ? h('p', { className: 'dsh-memory-muted', role: 'status' }, t('list.loading')) : null,
        error !== '' || ((loading || data?.pageKey!==pageKey) && listed === null && !error) ? null : items.length === 0
          ? h('div', { className: 'dsh-memory-empty' },
            h('p', { className: 'dsh-memory-empty-title' }, filtering ? t('list.noMatch') : t(hasMemories ? 'list.empty.scope' : 'list.empty.title')),
            filtering || showMissingProject
              ? null
              : h('p', { className: 'dsh-memory-empty-body' }, hasMemories
                ? t('list.empty.otherScopes', { count: stats.total.toLocaleString(locale) })
                : t('list.empty.body')),
            showMissingProject ? h('p', { className: 'dsh-memory-empty-body' }, t('error.missingProject')) : null)
          : h('ul', { className: 'dsh-memory-list' },
            items.map((record) => {
              const deleted = record.status === 'deleted'
              const isConfirming = !deleted && confirmingId===record.id
              const actionBusy = busy !== ''
              const deleteLabel = deleted ? 'actions.purge'
                : (isConfirming ? 'actions.deleteConfirm' : 'actions.delete')
              const deleteRecord = () => {
                if (deleted) { void purge(record); return }
                if (!isConfirming) { setConfirmingId(record.id); return }
                setConfirmingId('')
                void remove(record)
              }
              return h('li', { key: record.id, className: 'dsh-memory-row', 'data-kind': record.kind, 'data-selected': selected.includes(record.id) },
                h('div', { className: 'dsh-memory-row-head' },
                  h('label', { className: 'dsh-memory-row-select' }, h('input', {
                    type: 'checkbox',
                    className: 'dsh-memory-select-box',
                    checked: selected.includes(record.id),
                    onChange: () => toggleSelected(record.id),
                    'aria-label': t('bulk.selectRow') + ' · ' + record.content.slice(0, 44),
                  })),
                  h('span', { className: 'dsh-memory-kind', 'data-kind': record.kind }, t('kind.' + record.kind)),
                  h('span', { className: 'dsh-memory-status-pill', 'data-status': record.status }, t('status.' + record.status)),
                  record.pinned === true ? h('span', { className: 'dsh-memory-pin' }, t('row.pinned')) : null),
                h('p', { className: 'dsh-memory-content' }, record.content),
                Array.isArray(record.tags) && record.tags.length > 0
                  ? h('ul', { className: 'dsh-memory-tags' }, record.tags.map((tag, index) => h('li', { key: tag + ':' + index, className: 'dsh-memory-tag' }, tag)))
                  : null,
                h(Drill, { t, className: 'dsh-memory-row-foot dsh-memory-disclosure',
                  onOpen:()=>{setConfirmingId('');setNotice('')}, onExit:()=>setConfirmingId(''), suspended:!!editing||!!historyRecord, busy:actionBusy, title:t('row.manage') },
                  h('span', { className: 'dsh-memory-disclosure-head' },
                    h('span', { className: 'dsh-memory-row-meta' },
                    h('span', null, record.recallCount ? t('ins.uses',{count:record.recallCount,time:formatTime(record.lastRecalledAt,locale)}) : t('ins.noUsage')),
                    h('span', null, t('row.updated', { value: formatTime(record.updatedAt, locale) })),
                    h('span', null, t('row.confidence', { value: Number(record.confidence).toFixed(2) }))),
                    h('span', { className: 'dsh-memory-inspect' }, t('row.manage'))),
                  h('p',{className:'dsh-memory-history-content'},record.content),
                  pageFeedback,
                  h('div', { className: 'dsh-memory-row-controls' },
                    h('div', { className: 'dsh-memory-row-actions' },
                      deleted
                      ? [
                        h('button', {
                          key: 'restore',
                          type: 'button',
                          className: 'dsh-memory-button',
                          onClick: () => restore(record),
                          disabled: actionBusy,
                        }, t('actions.restore')),
                        h('button', {
                          key: 'history',
                          type: 'button',
                          className: 'dsh-memory-button',
                          onClick: () => openHistory(record),
                          disabled: actionBusy,
                        }, t('actions.history')),
                      ]
                      : [
                        h('button', {
                          key: 'edit',
                          type: 'button',
                          className: 'dsh-memory-button',
                          onClick: () => {
                            setEditError('')
                            setEditing(record)
                          },
                          disabled: actionBusy,
                        }, t('actions.edit')),
                        record.status === 'candidate'
                          ? h('button', {
                            key: 'approve',
                            type: 'button',
                            className: 'dsh-memory-button dsh-memory-button-primary',
                            onClick: () => approve(record),
                            disabled: actionBusy,
                          }, t('actions.approve'))
                          : null,
                        record.status !== 'archived' && record.status !== 'superseded'
                          ? h('button', {
                            key: 'archive',
                            type: 'button',
                            className: 'dsh-memory-button',
                            onClick: () => archive(record),
                            disabled: actionBusy,
                          }, t('actions.archive'))
                          : null,
                        h('button', {
                          key: 'history',
                          type: 'button',
                          className: 'dsh-memory-button',
                          onClick: () => openHistory(record),
                          disabled: actionBusy,
                        }, t('actions.history')),
                      ]),
                    h('div', { className: 'dsh-memory-row-danger dm-group' },
                      h('span',{className:'dm-danger-icon','aria-hidden':true},
                        h('svg',{width:16,height:16,viewBox:'0 0 16 16',fill:'none',stroke:'currentColor',strokeWidth:1.4,strokeLinecap:'round',strokeLinejoin:'round'},
                          h('path',{d:'M2 4h12M6 4V2h4v2M4 4l.6 10h6.8L12 4M7 7v4M9 7v4'}))),
                      h('strong',null,t('ui.danger')),
                      isConfirming?h('button',{type:'button',className:'dsh-memory-button',onClick:()=>setConfirmingId('')},t('actions.cancel')):null,
                      h('button', {
                      type: 'button',
                      className: 'dsh-memory-button',
                      'data-danger': 'true',
                      'data-confirming': isConfirming,
                      onClick: deleteRecord,
                      disabled: actionBusy,
                    }, t(deleteLabel))))))
            })),
        data === null || total === 0 ? null : h('div', { className: 'dsh-memory-pager' },
          h('span', null, t('pager.summary', { page: String(page + 1), pages: String(pageCount), total: String(total) })),
          h('div', { className: 'dsh-memory-pager-actions' },
            h('label', { className: 'dsh-memory-page-size' },
              h('span', null, t('pager.perPageLabel')),
              h(Choice, { t,
                className: 'dsh-memory-select dsh-memory-page-select',
                value: String(pageSize),
                onChange: (event) => {
                  setPageSize(Number(event.target.value))
                  setPage(0)
                },
                'aria-label': t('pager.perPageLabel'),
              }, [10, 20, 50].map((size) => h('option', { key: size, value: String(size) }, String(size))))),
            h('button', {
              type: 'button',
              className: 'dsh-memory-button',
              onClick: () => setPage(Math.max(0, page - 1)),
              disabled: loading || page <= 0,
            }, t('pager.prev')),
            h('button', {
              type: 'button',
              className: 'dsh-memory-button',
              onClick: () => setPage(page + 1),
              disabled: loading || page + 1 >= pageCount,
            }, t('pager.next')))),
        editing === null ? null : h(MemoryEditor, {
          t,
          record: editing,
          busy: busy === 'save',
          error: editError,
          onCancel: () => setEditing(null),
          onSave: saveEdit,
        }),
        historyModal,
        bulkTagModal,
        topicModal)
    }
