
    function ObsidianSyncStatus({call,t,disabled}) {
      const [status,setStatus]=React.useState(null), [statusError,setStatusError]=React.useState(''), [actionError,setActionError]=React.useState(''), [busy,setBusy]=React.useState(false)
      React.useEffect(()=>{
        if(!call)return undefined
        let stopped=false
        const read=()=>call('obsidianStatus',{}).then(v=>{if(!stopped){setStatus(v.automatic);setStatusError('')}}).catch(e=>{if(!stopped)setStatusError(messageOf(e))})
        void read();const timer=setInterval(read,5000)
        return()=>{stopped=true;clearInterval(timer)}
      },[call])
      const action=async(method,input={})=>{
        setBusy(true)
        setActionError('')
        try{await call(method,input);const current=await call('obsidianStatus',{});setStatus(current.automatic);setStatusError('')}
        catch(e){setActionError(messageOf(e))}finally{setBusy(false)}
      }
      const summary = status?.at
        ? t('obsidian.syncStatus', {
          time: new Date(status.at).toLocaleTimeString(), sent: status.exported,
          received: status.imported, conflicts: status.conflicts.length,
        }) + ' · ' + t('obsidian.mode.' + (status.mode === 'full' ? 'full' : 'incremental'))
        : t('obsidian.notYet')
      return h(React.Fragment, null,
        h(SettingRow, { label: t('obsidian.status'), hint: h('span', { role: 'status' }, summary) },
          h('button', { type: 'button', className: 'dsh-memory-button', disabled: disabled || busy || !call,
            onClick: () => action('obsidianSync', { fullScan: true }) }, t(busy ? 'obsidian.syncing' : 'obsidian.fullScan'))),
        status?.pendingFiles ? h('p', { className: 'dsh-memory-help' }, t('obsidian.pending', { count: status.pendingFiles })) : null,
        status?.fullScanPending ? h('p', { className: 'dsh-memory-help' }, t('obsidian.fullPending')) : null,
        statusError?h('p',{className:'dsh-memory-error-text',role:'alert'},statusError):null,
        actionError?h('p',{className:'dsh-memory-error-text',role:'alert'},actionError):null,
        (status?.errors??[]).map((e,i)=>h('p',{key:i,className:'dsh-memory-error-text'},e.file+': '+e.message)),
        (status?.conflicts??[]).map(c=>h(Drill,{t,key:c.key,className:'dsh-memory-sync-conflict'},
          h('span',null,c.file+' · '+c.reason),
          h('p',{className:'dsh-memory-muted'},c.copies.join('\n')),
          h('strong',null,'Memory'),h('pre',null,c.memoryText??t('obsidian.deleted')),
          h('strong',null,'Obsidian'),h('pre',null,c.vaultText??t('obsidian.deleted')),
          h('div',{className:'dsh-memory-settings-buttons'},['memory','vault'].map(side=>h('button',{key:side,type:'button',className:'dsh-memory-button',disabled:disabled||busy,onClick:()=>action('obsidianResolve',{key:c.key,token:c.token,side})},t(side==='memory'?'obsidian.keepMemory':'obsidian.keepVault')))))))
    }

    // A host can unmount the settings slot without a navigation event.
    // Keep pending fields in memory for this transport only, never on disk.
    const settingsDrafts = new WeakMap()
    function settingsKeys(group) {
      if (group==='obsidian') return ['obsidianAuto','obsidianVault','obsidianFolder']
      if (group==='capture') return ['capture','autoRetry','inject','budget','retention','maintenance']
      return []
    }

    function NumberControl({ label, value, unit, min, max, error, description, disabled, t, onChange }) {
      const box = React.useRef(null)
      const hold = React.useRef(null)
      const latest = React.useRef(value)
      latest.current = value
      const stop = () => {
        clearTimeout(hold.current?.timer)
        hold.current = null
      }
      React.useEffect(() => {
        window.addEventListener('blur', stop)
        return () => { stop(); window.removeEventListener('blur', stop) }
      }, [])
      const change = next => {
        latest.current = next
        onChange({target:{value:next}})
      }
      const step = delta => {
        const now = Number(latest.current || 0)
        const next = Math.max(min, Math.min(max, now + delta))
        if (next === now && latest.current !== '') {
          pulse(box.current, 'dm-bump')
          return false
        }
        change(String(next))
        pulse(box.current, 'dm-tick')
        return true
      }
      const button = delta => {
        const plus = delta > 0
        return h('button', {
          type:'button', disabled, 'aria-label':t(plus?'ui.increase':'ui.reduce') + label,
          'aria-disabled':plus ? Number(value)>=max : value!=='' && Number(value)<=min,
          onPointerDown: e => {
            if (!e.isPrimary || e.button !== 0) return
            e.currentTarget.setPointerCapture(e.pointerId)
            stop()
            const press = { repeated:false }
            hold.current = press
            const repeat = () => {
              if (hold.current !== press) return
              press.repeated = true
              if (step(delta)) press.timer = setTimeout(repeat, 80)
            }
            press.timer = setTimeout(repeat, 380)
          },
          onPointerUp: e => {
            if (!e.isPrimary || !hold.current) return
            const rect = e.currentTarget.getBoundingClientRect()
            if (!hold.current.repeated && e.clientX >= rect.left && e.clientX <= rect.right &&
                e.clientY >= rect.top && e.clientY <= rect.bottom) step(delta)
            stop()
          },
          onPointerCancel:stop,onLostPointerCapture:stop,
          onClick:e=>{if (e.detail===0) step(delta)},
        }, h('svg',{width:16,height:16,viewBox:'0 0 16 16','aria-hidden':true,focusable:'false'},
          h('path',{d:plus?'M4 8h8M8 4v8':'M4 8h8',stroke:'currentColor',strokeWidth:1.25,strokeLinecap:'round'})))
      }
      return h('div',{className:'dm-step',ref:box},button(-1),
        h('span',{className:'dm-step-mid'},
          h('input',{type:'text',inputMode:'numeric',role:'spinbutton',value,disabled,
            'aria-valuemin':min,'aria-valuemax':max,'aria-valuenow':value===''?undefined:Number(value),
            style:{'--digits':Math.max(1,value.length)+'ch'},'aria-label':label,'aria-describedby':description,'aria-invalid':Boolean(error),
            onKeyDown:e=>{
              if (e.key==='ArrowUp'||e.key==='ArrowDown') {e.preventDefault();step(e.key==='ArrowUp'?1:-1)}
              if (e.key==='Home'||e.key==='End') {e.preventDefault();change(String(e.key==='Home'?min:max))}
            },
            onChange:e=>{if (/^[0-9]{0,6}$/.test(e.target.value)) change(e.target.value)}}),
          h('span',{className:'dm-step-unit',lang:unit==='Token'?'en':undefined},unit)),button(1))
    }

    function SettingsCard(props) {
      const { stats, call, t, onSaved, onRebuild, rebuilding, actionBusy, focusRef, group = 'capture' } = props
      const { guard, sessionStore, onConfirmed } = props
      const [saving,setSaving] = React.useState(false)
      const [blocked,setBlocked] = React.useState(false)
      const [editingPath,setEditingPath] = React.useState(false)
      const pending = React.useRef(null)
      const queuedExit = React.useRef(null)
      const inFlight = React.useRef(false)
      const mounted = React.useRef(false)
      React.useLayoutEffect(()=>{
        mounted.current=true
        return ()=>{mounted.current=false;queuedExit.current=null}
      },[])
      const savedDrafts = settingsDrafts.get(sessionStore) ?? {}
      if (!settingsDrafts.has(sessionStore)) settingsDrafts.set(sessionStore,savedDrafts)
      const [sharing,setSharing] = React.useState(null)
      const [currentDraft, setDraft] = React.useState({
        capture: true, autoRetry: false, inject: true, budget: '360', retention: '90', maintenance: true,
        obsidianVault: '', obsidianAuto: false, obsidianFolder: 'DSH Memory',
      })
      const { capture, autoRetry, inject, budget, retention, maintenance, obsidianVault, obsidianAuto, obsidianFolder } = currentDraft
      const [baseline, setBaseline] = React.useState(null)
      const baselineRef = React.useRef(null)
      const draftRef = React.useRef(null)
      const [busy, setBusy] = React.useState(false)
      const [notice, setNotice] = React.useState('')
      const [noticeArea, setNoticeArea] = React.useState('')
      const [fieldErrors, setFieldErrors] = React.useState({})
      const [sharingUrl, setSharingUrl] = React.useState('')
      const fileRef = React.useRef(null)
      React.useEffect(()=>{
        if (!call || group!=='data' || busy) return
        let alive=true
        const poll=()=>call('localSharing',{action:'status'}).then(result=>{
          if (!alive) return
          setSharing(result)
          if (!result.running) setSharingUrl('')
        }).catch(()=>{if(alive)setSharing(null)})
        void poll()
        const timer=setInterval(poll,5000)
        return ()=>{alive=false;clearInterval(timer)}
      }, [call,group,busy])


      function applyDraft(nextBaseline, nextDraft) {
        baselineRef.current = nextBaseline
        draftRef.current = nextDraft
        setBaseline(nextBaseline)
        setDraft(nextDraft)
      }

      React.useEffect(() => {
        if (stats === null || typeof stats !== 'object' ||
            typeof stats.captureEnabled !== 'boolean' || typeof stats.injectEnabled !== 'boolean' ||
            !Number.isInteger(stats.injectMaxTokens) || stats.injectMaxTokens < 100 || stats.injectMaxTokens > 8000 ||
            !Number.isInteger(stats.retentionEpisodeDays) || stats.retentionEpisodeDays < 0 || stats.retentionEpisodeDays > 36500 ||
            typeof stats.maintenanceEnabled !== 'boolean' || typeof stats.obsidianAutoSync !== 'boolean' ||
            (stats.obsidianVaultPath !== null && typeof stats.obsidianVaultPath !== 'string') || typeof stats.obsidianFolder !== 'string') return
        const next = {
          capture: stats.captureEnabled,
          autoRetry: stats.captureAutoRetry === true,
          inject: stats.injectEnabled,
          budget: String(stats.injectMaxTokens),
          retention: String(stats.retentionEpisodeDays),
          maintenance: stats.maintenanceEnabled,
          obsidianAuto: stats.obsidianAutoSync,
          obsidianVault: stats.obsidianVaultPath ?? '',
          obsidianFolder: stats.obsidianFolder,
        }
        const previous = baselineRef.current
        const currentDraft = draftRef.current
        if (previous === null || currentDraft === null) {
          // A host-level navigation can interrupt a debounce or an RPC. Recover
          // outstanding edits visibly, but don't replay them over newer settings.
          const prior = savedDrafts[group]
          const restored = {...next,...prior?.draft}
          if (prior && Object.keys(prior.draft).some(key=>!fieldEqual(key,next[key],restored[key]))) {
            setBlocked(true)
            setNoticeArea(group)
            setNotice(t('settings.state.dirty'))
          }
          applyDraft(next,restored)
          return
        }
        const nextBaseline = { ...previous }
        const nextDraft = { ...currentDraft }
        for (const key of Object.keys(next)) {
          if (!inFlight.current && fieldEqual(key, currentDraft[key], previous[key])) {
            nextBaseline[key] = next[key]
            nextDraft[key] = next[key]
          }
        }
        applyDraft(nextBaseline, nextDraft)
      }, [stats])

      const fieldEqual = (key, left, right) => {
        if ((key === 'budget' || key === 'retention') && left !== '' && right !== '') {
          const a = Number(left), b = Number(right)
          if (Number.isInteger(a) && Number.isInteger(b)) return a === b
        }
        return left === right
      }
      const updateDraft = (key, value) => {
        onConfirmed(false)
        queuedExit.current=null
        if (!blocked) setNotice('')
        pending.current = typeof value === 'boolean' ? 0 : 240
        const current = draftRef.current ?? currentDraft
        draftRef.current = { ...current, [key]: value }
        setDraft(draftRef.current)
        const field = key === 'obsidianVault' ? 'obsidianVaultPath' : key === 'obsidianFolder' ? 'obsidianFolder' : null
        if (field) setFieldErrors(previous => ({ ...previous, [field]: '' }))
      }
      const repairing = stats?.settingsIssue?.code === 'settings-invalid'
      const pageKeys = settingsKeys(group)
      const dirtyFields = baseline === null ? [] : pageKeys.filter(key => !fieldEqual(key, currentDraft[key], baseline[key]))
      const dirty = dirtyFields.length > 0 || repairing
      const discard = () => {
        if (!baseline || busy || inFlight.current) return
        pending.current=null
        setBlocked(false)
        delete savedDrafts[group]
        applyDraft(baseline,baseline)
        setFieldErrors({})
        setNotice('')
      }
      React.useLayoutEffect(()=>{
        if (baseline) {
          if (blocked && !dirtyFields.length && !repairing && !inFlight.current) {
            setBlocked(false)
            setNotice('')
          }
          const pick=src=>Object.fromEntries(dirtyFields.map(k=>[k,src[k]]))
          if (dirtyFields.length) savedDrafts[group]={draft:pick(currentDraft)}
          else delete savedDrafts[group]
        }
        guard.current=proceed=>{
          if (busy) return false
          if (inFlight.current || (dirtyFields.length && canSave && !blocked && !repairing && call && !actionBusy)) {
            queuedExit.current=proceed
            if (!inFlight.current) void save()
            return false
          }
          if (dirtyFields.length && !window.confirm(t('ui.ask'))) return false
          delete savedDrafts[group]
          return true
        }
        return ()=>{guard.current=null}
      })
      const snapshot = () => ({ ...(draftRef.current ?? currentDraft) })
      const budgetValue = budget.trim() === '' ? NaN : Number(budget)
      const retentionValue = retention.trim() === '' ? NaN : Number(retention)
      const budgetValid = Number.isInteger(budgetValue) && budgetValue >= 100 && budgetValue <= 8000
      const retentionValid = Number.isInteger(retentionValue) && retentionValue >= 0 && retentionValue <= 36500
      const numbersValid = budgetValid && retentionValid
      const canSave = repairing ? numbersValid : group !== 'capture' || numbersValid
      const save = async () => {
        if (!call || busy || inFlight.current || actionBusy || !dirty || !canSave) return
        pending.current=null
        inFlight.current=true
        setSaving(true)
        setNoticeArea(group)
        setNotice('')
        setFieldErrors({})
        try {
          const submitted = snapshot()
          const fields = {
            capture: 'captureEnabled', autoRetry: 'captureAutoRetry', inject: 'injectEnabled', budget: 'injectMaxTokens', retention: 'retentionEpisodeDays',
            maintenance: 'maintenanceEnabled', obsidianAuto: 'obsidianAutoSync', obsidianVault: 'obsidianVaultPath', obsidianFolder: 'obsidianFolder',
          }
          const normalize = (key, value) => key === 'budget' ? Number(value) : key === 'retention' ? Number(value)
            : key === 'obsidianVault' ? value.trim() : key === 'obsidianFolder' ? value.trim().slice(0, 64) : value
          const patch = {}, expected = {}
          const fieldsToSave = repairing ? Object.keys(fields) : dirtyFields
          for (const key of Object.keys(fields)) {
            if (!fieldsToSave.includes(key)) continue
            patch[fields[key]] = normalize(key, submitted[key])
            if (!repairing) expected[fields[key]] = normalize(key, baseline[key])
          }
          const result = await call('updateSettings', { changes: patch, expected })
          if (!mounted.current) return
          if (result?.conflict) {
            queuedExit.current=null
            setBlocked(true)
            const keyForField = Object.fromEntries(Object.entries(fields).map(([key, field]) => [field, key]))
            const nextBaseline = { ...baselineRef.current }
            for (const conflict of result.conflicts ?? []) {
              const key = keyForField[conflict.field]
              if (key && Object.hasOwn(result.currentValues ?? {}, conflict.field)) {
                nextBaseline[key] = key === 'budget' || key === 'retention' ? String(result.currentValues[conflict.field])
                  : key === 'obsidianVault' ? result.currentValues[conflict.field] ?? '' : result.currentValues[conflict.field]
              }
            }
            baselineRef.current = nextBaseline
            setBaseline(nextBaseline)
            setNotice(t('settings.conflict'))
            onSaved()
            return
          }
          const nextBaseline = { ...(baselineRef.current ?? baseline) }
          const nextDraft = { ...(draftRef.current ?? submitted) }
          for (const key of Object.keys(fields)) {
            if (!Object.hasOwn(patch, fields[key])) continue
            const value = key === 'budget' || key === 'retention' ? String(patch[fields[key]]) : patch[fields[key]]
            nextBaseline[key] = value
            if (fieldEqual(key, nextDraft[key], submitted[key])) nextDraft[key] = value
          }
          setBlocked(false)
          applyDraft(nextBaseline, nextDraft)
          const caughtUp = pageKeys.every(key=>fieldEqual(key,nextDraft[key],nextBaseline[key]))
          onConfirmed(caughtUp, patch)
          if (caughtUp) {
            delete savedDrafts[group]
            pending.current=null
            onSaved()
            queuedExit.current?.()
            queuedExit.current=null
          }
        } catch (failure) {
          queuedExit.current=null
          setBlocked(true)
          const reason = messageOf(failure)
          const match = /^(obsidianVaultPath|obsidianFolder):\s*(.*)$/u.exec(reason)
          if (match) {
            const field = match[1]
            setFieldErrors(previous => ({ ...previous, [field]: t(field === 'obsidianVaultPath' ? 'settings.obsidian.pathInvalid' : 'settings.obsidian.folderInvalid') }))
            setNotice(t('settings.failed', { reason: t(field === 'obsidianVaultPath' ? 'settings.obsidian.pathInvalid' : 'settings.obsidian.folderInvalid') }))
          } else setNotice(t('settings.failed', { reason }))
        } finally {
          inFlight.current=false
          setSaving(false)
        }
      }

      // Coalesce key repeats. Only user edits arm a write. Conflicts, failures
      // and repairs require an explicit retry, never a polling-driven retry.
      React.useEffect(()=>{
        if (!dirty || !canSave || saving || busy || actionBusy || !call || repairing ||
            blocked || editingPath || pending.current===null) return
        const timer=setTimeout(save,pending.current)
        return ()=>clearTimeout(timer)
      },[currentDraft,dirty,canSave,saving,busy,actionBusy,call,repairing,blocked,editingPath])

      const runTransfer = async (area, task) => {
        if (!call || busy) return
        setBusy(true)
        setNoticeArea(area)
        setNotice('')
        try {
          await task()
        } catch (failure) {
          setNotice(t(area === 'sync' ? 'obsidian.failed' : 'data.failed', { reason: messageOf(failure) }))
        } finally {
          setBusy(false)
        }
      }
      const exportAll = () => runTransfer('records', async () => {
        const data = await call('exportData', {})
        const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' })
        const url = URL.createObjectURL(blob)
        const anchor = document.createElement('a')
        anchor.href = url
        anchor.download = 'dsh-memory-' + new Date().toISOString().slice(0, 10) + '.json'
        document.body.appendChild(anchor)
        anchor.click()
        anchor.remove()
        URL.revokeObjectURL(url)
        setNotice(t('data.exported'))
      })
      const importAll = event => {
        const input = event.target, file = input.files?.[0]
        if (!file) return
        return runTransfer('records', async () => {
          const payload = JSON.parse(await file.text())
          const preview = await call('importData', { payload, dryRun: true })
          const counts = { imported: String(preview.imported ?? 0), skipped: String(preview.skipped ?? 0) }
          if (!window.confirm(t('data.importConfirm', counts))) {
            setNotice(t('data.importCanceled'))
            return
          }
          const result = await call('importData', { payload })
          setNotice(t('data.imported', { imported: String(result.imported ?? 0), skipped: String(result.skipped ?? 0) }) +
            (result.protectedDeleted > 0 ? ' ' + t('data.protectedDeleted', { count: String(result.protectedDeleted) }) : ''))
          onSaved()
        }).finally(() => { input.value = '' })
      }
      const backupNow = format => runTransfer('backup', async () => {
        const result = await call('backup', { format })
        setNotice(t('data.backupDone', { path: String(result.path ?? '') }))
      })
      const openLocalSharing = () => runTransfer('sharing', async () => {
        let popup = null
        try { popup = window.open('about:blank', '_blank'); if (popup) popup.opener = null } catch {}
        try {
          const result = await call('localSharing', { action: 'start' })
          setSharingUrl(result.url)
          if (popup) popup.location.replace(result.url)
          setNotice(t('data.sharingReady'))
        } catch (failure) {
          try { popup?.close() } catch {}
          throw failure
        }
      })
      const stopLocalSharing = () => runTransfer('sharing', async () => {
        await call('localSharing', { action: 'stop' })
        setSharingUrl('')
        setNotice(t('data.sharingStopped'))
      })
      const transfer = async (kind, direction) => {
        if (dirty) return
        return runTransfer('sync', async () => {
          const result = kind === 'notes'
            ? await call('knowledgeSync', { direction })
            : await call(direction === 'export' ? 'obsidianExport' : 'obsidianImport', {
              vaultPath: baselineRef.current?.obsidianVault, folder: baselineRef.current?.obsidianFolder, ...(direction === 'import' ? { dryRun: false } : {}),
            })
          setNotice(direction === 'export'
            ? t('library.exportResult', { written: String(result?.written ?? 0), skipped: String(result?.skipped ?? 0) })
            : t('library.importResult', { imported: String(result?.imported ?? 0), conflicts: String(result?.conflicts?.length ?? result?.conflicts ?? 0), skipped: String(result?.skipped ?? 0) }))
          onSaved()
        })
      }

      const switchRow = (label, checked, onChange, hint, focusTarget) => h(SettingRow, { label, hint },
        description => h('button', {
          type: 'button',
          className: 'dsh-memory-switch',
          role: 'switch',
          'aria-checked': checked,
          'aria-label': label,
          'aria-describedby': description,
          ref: focusRef?.(focusTarget),
          disabled:busy, onClick: () => onChange(!checked),
        }, h('span', { className: 'dsh-memory-switch-knob' })))
      const numberRow = (label, value, unit, min, max, hint, error, onChange) =>
        h(SettingRow,{label,hint,error},description=>h(NumberControl,{
          label,value,unit,min,max,error,description,disabled:busy,t,onChange,
        }))
      const textRow = (label, value, placeholder, error, maxLength, onChange) => h(SettingRow, { label, error },
        description => h('input', {
          className: 'dsh-memory-settings-input',
          type: 'text',
          value,
          title: value || undefined,
          placeholder,
          maxLength,disabled:busy,
          onFocus:()=>setEditingPath(true),
          onBlur:()=>{pending.current=0;setEditingPath(false)},
          onKeyDown:e=>{if (e.key==='Enter' && !e.nativeEvent.isComposing) e.currentTarget.blur()},
          'aria-label': label,
          'aria-describedby': description,
          'aria-invalid': Boolean(error),
          onChange,
        }))
      const groupSection = (title, ...content) => h('section', { className: 'dsh-memory-settings-group' },
        h('h3', { className: 'dsh-memory-settings-group-title', ref: title === 'sync' ? focusRef?.('sync') : null,
          tabIndex: title === 'sync' ? -1 : undefined }, t('settings.group.' + title)), h('div',{className:'dm-group'},...content))
      const button = (label, onClick, disabled = false) => h('button', {
        type: 'button',
        className: 'dsh-memory-button',
        onClick,
        disabled: busy || disabled,
      }, label)
      const feedbackAt = area => notice !== '' && noticeArea === area
        ? h('p', { className: 'dsh-memory-settings-notice', role: 'status' }, notice) : null

      const budgetError = !budgetValid && (dirtyFields.includes('budget') || repairing) ? t('settings.invalid.budget') : ''
      const retentionError = !retentionValid && (dirtyFields.includes('retention') || repairing) ? t('settings.invalid.retention') : ''
      const behavior = h(React.Fragment, null,
        groupSection('capture',
          switchRow(t('settings.capture'), capture, value => updateDraft('capture', value), null, 'capture'),
          switchRow(t('settings.autoRetry'), autoRetry, value => updateDraft('autoRetry', value), t('settings.autoRetryHint')),
          switchRow(t('settings.inject'), inject, value => updateDraft('inject', value), null, 'injection'),
          numberRow(t('settings.budget'), budget, 'Token', 100, 8000, t('settings.budgetHint'), budgetError,
            event => updateDraft('budget', event.target.value))),
        groupSection('retention',
          numberRow(t('settings.retention'), retention, t('settings.days'), 0, 36500, t('settings.retentionHint'), retentionError,
            event => updateDraft('retention', event.target.value)),
          switchRow(t('settings.maintenance'), maintenance, value => updateDraft('maintenance', value)),
          h(SettingRow, { label: t('settings.index') },
            h('button', { type: 'button', className: 'dsh-memory-button', ref: focusRef?.('index'), onClick: onRebuild, disabled: busy || saving || dirty || actionBusy },
              t(rebuilding ? 'actions.rebuilding' : 'actions.rebuild')))))
      const dataSettings = h(React.Fragment, null,
        groupSection('records',
          h(SettingRow, { label: t('settings.data.records') },
            button(t('data.export'), exportAll),
            button(t('data.import'), () => fileRef.current?.click()),
            h('input', { ref: fileRef, type: 'file', accept: 'application/json', className: 'dsh-memory-file-input', onChange: importAll })),
          feedbackAt('records'),
          h(SettingRow, { label: t('data.backup'), hint: t('data.backupHint') },
            button(t('data.backupAction'), () => backupNow('fast')),
            button(t('data.backupCompatible'), () => backupNow('compatible'))),
          feedbackAt('backup')),
        groupSection('sharing',
          h(SettingRow, { label: t('data.localSharing'), hint: h(React.Fragment,null,sharing?t(sharing.running?'ui.shared':'ui.stopped'):t('ui.noUpdate'),
            sharingUrl?h('a',{href:sharingUrl,target:'_blank',rel:'noopener noreferrer'},' · '+t('data.sharingLink')):null) },
            button(t('data.openSharing'), openLocalSharing), button(t('data.stopSharing'), stopLocalSharing, sharing?.running===false && !sharingUrl)),
          feedbackAt('sharing')))
      const obsidianSettings = h(React.Fragment, null,
        groupSection('obsidian',
          textRow(t('obsidian.vault'), obsidianVault, t('obsidian.vaultPlaceholder'), fieldErrors.obsidianVaultPath, 1024,
            event => updateDraft('obsidianVault', event.target.value)),
          textRow(t('obsidian.folder'), obsidianFolder, 'DSH Memory', fieldErrors.obsidianFolder, 64,
            event => updateDraft('obsidianFolder', event.target.value)),
          switchRow(t('obsidian.auto'), obsidianAuto, value => updateDraft('obsidianAuto', value), t('obsidian.autoHint'))),
        groupSection('sync',
          !baseline?.obsidianVault ? h('p',{className:'dsh-memory-muted'},t('ui.notSynced')) : h(ObsidianSyncStatus, { call, t, disabled: busy || saving || dirty }),
          h(Drill, { t, busy, title:t('sync.manual'), className: 'dsh-memory-manual-sync dsh-memory-disclosure' },
            h('span', { className: 'dsh-memory-disclosure-head' }, t('sync.manual')),
            dirty || !baseline?.obsidianVault ? h('p',{className:'dsh-memory-muted'},t(dirty?'ui.saveFirst':'ui.notSynced')):null,
            h('div',{className:'dm-group'},['memories', 'notes'].map(kind => h(SettingRow, { key: kind, label: t('sync.' + kind) },
              ['export', 'import'].map(direction => h('button', {
                key: direction, type: 'button', className: 'dsh-memory-button',
                'aria-label': t('data.' + direction) + ' · ' + t('sync.' + kind),
                disabled: !call || busy || saving || dirty || !baselineRef.current?.obsidianVault,
                onClick: () => transfer(kind, direction),
              }, t('data.' + direction)))))),
            feedbackAt('sync'))))
      const content = group === 'capture' ? behavior : group === 'data' ? dataSettings : obsidianSettings
      return h('section', { className: 'dsh-memory-settings', 'aria-label': t('view.' + group) },
        stats?.settingsIssue ? h('p', { className: 'dsh-memory-error', role: 'alert' }, stats.settingsIssue.message) : null,
        baseline === null ? h('p', { className: 'dsh-memory-muted', role: 'status' }, t('settings.loading')) : null,
        baseline !== null && repairing && !numbersValid ? h('p', { className: 'dsh-memory-error', role: 'alert' }, t('settings.repair.numbersInvalid')) : null,
        baseline !== null && stats?.maintenance?.backupError && group === 'capture'
          ? h('p', { className: 'dsh-memory-error', role: 'alert' }, stats.maintenance.backupError.message) : null,
        baseline === null ? null : content,
        !baseline || group==='data' || !(repairing || blocked || (dirty && !canSave)) ? null :
          h('div',{className:'dm-recovery'},
            feedbackAt(group),
            dirtyFields.length ? h('button',{type:'button',className:'dsh-memory-button',disabled:busy||saving,onClick:discard},t('ui.discard')) : null,
            canSave ? h('button',{type:'button',className:'dsh-memory-button dsh-memory-button-primary',onClick:save,
              disabled:busy||saving||actionBusy||!dirty},t(saving?'settings.saving':'settings.save')) : null))
    }
