    const HEAT_WEEKS = 53
    const PALETTE_KEY = 'dsh.memory.particle-color.v1'
    const PALETTE_PRESETS = [
      { value: '', key: 'themeColor' },
      { value: '#8b6ccf', key: 'violetColor' },
      { value: '#447fcb', key: 'blueColor' },
      { value: '#369f97', key: 'tealColor' },
      { value: '#c69749', key: 'amberColor' },
      { value: '#ca758f', key: 'roseColor' },
    ]
    const HEAT_MODES = ['daily', 'weekly', 'cumulative']

    function dateKey(date) {
      const month = String(date.getMonth() + 1).padStart(2, '0')
      const day = String(date.getDate()).padStart(2, '0')
      return date.getFullYear() + '-' + month + '-' + day
    }

    function monthShort(date, locale) {
      try {
        return new Intl.DateTimeFormat(locale || undefined, { month: 'short' }).format(date)
      } catch {
        return (date.getMonth() + 1) + '\u6708'
      }
    }

    function compactNumber(value, locale) {
      try {
        return new Intl.NumberFormat(locale || undefined, { notation: 'compact', maximumFractionDigits: 1 }).format(value)
      } catch {
        return String(value)
      }
    }

    function readPalette() {
      try {
        const value = localStorage.getItem(PALETTE_KEY)
        return typeof value === 'string' && /^#[0-9a-f]{6}$/iu.test(value) ? value.toLowerCase() : ''
      } catch {
        return ''
      }
    }

    function writePalette(value) {
      try {
        if (value === '') localStorage.removeItem(PALETTE_KEY)
        else localStorage.setItem(PALETTE_KEY, value)
        return true
      } catch {
        // Still let this view preview the colour if storage is unavailable.
        return false
      }
    }

    function colorLevel(value, maximum) {
      if (value <= 0 || maximum <= 0) return 0
      return Math.min(4, Math.max(1, Math.ceil((4 * value) / maximum)))
    }

    function logarithmicRows(value, maximum) {
      if (value <= 0 || maximum <= 0) return 0
      const ratio = Math.log1p(value) / Math.log1p(maximum)
      return Math.min(7, Math.max(1, Math.ceil(ratio * 7)))
    }

    function cumulativeRows(value, maximum) {
      if (value <= 0 || maximum <= 0) return 0
      return Math.min(7, Math.max(1, Math.ceil((value / maximum) * 7)))
    }

    function buildHeatWeeks(counts, mode, t) {
      const today = new Date()
      today.setHours(0, 0, 0, 0)
      const first = new Date(today)
      first.setDate(today.getDate() - today.getDay() - (HEAT_WEEKS - 1) * 7)
      const daily = []
      for (let week = 0; week < HEAT_WEEKS; week += 1) {
        const days = []
        for (let row = 0; row < 7; row += 1) {
          const date = new Date(first)
          date.setDate(first.getDate() + week * 7 + row)
          if (date.getTime() > today.getTime()) {
            days.push(null)
            continue
          }
          const key = dateKey(date)
          days.push({ key, count: counts.get(key) ?? 0 })
        }
        daily.push(days)
      }
      if (mode === 'daily') {
        const maximum = Math.max(0, ...daily.flat().filter((cell) => cell !== null).map((cell) => cell.count))
        return daily.map((days) => ({
          tip: null,
          cells: days.map((cell) => (cell === null ? null : { ...cell, level: colorLevel(cell.count, maximum) })),
        }))
      }
      if (mode === 'weekly') {
        const totals = daily.map((days) => days.reduce((sum, cell) => sum + (cell === null ? 0 : cell.count), 0))
        const maximum = Math.max(0, ...totals)
        return daily.map((days, index) => {
          const value = totals[index]
          const level = colorLevel(value, maximum)
          const filled = logarithmicRows(value, maximum)
          const present = days.filter((cell) => cell !== null)
          const start = present[0] === undefined ? '' : present[0].key
          const end = present[present.length - 1] === undefined ? '' : present[present.length - 1].key
          return {
            tip: value <= 0 ? null : t('activity.weeklyTooltip', { start, end, count: compactNumber(value) }),
            cells: days.map((cell, row) => (cell === null ? null : { ...cell, level: row >= present.length - filled ? level : 0 })),
          }
        })
      }
      const totals = daily.map((days) => days.reduce((sum, cell) => sum + (cell === null ? 0 : cell.count), 0))
      let running = 0
      const cumulative = totals.map((value) => {
        running += value
        return running
      })
      const maximum = Math.max(0, ...cumulative)
      return daily.map((days, index) => {
        const value = cumulative[index]
        const level = colorLevel(value, maximum)
        const filled = cumulativeRows(value, maximum)
        const present = days.filter((cell) => cell !== null)
        const end = present[present.length - 1] === undefined ? '' : present[present.length - 1].key
        return {
          tip: value <= 0 ? null : t('activity.cumulativeTooltip', { end, count: compactNumber(value) }),
          cells: days.map((cell, row) => (cell === null ? null : { ...cell, level: row >= present.length - filled ? level : 0 })),
        }
      })
    }

    function MemoryTotals({ stats, t, locale }) {
      const counts = ['total', 'active', 'candidate', 'projects']
      return h('section',{className:'dm-metrics','aria-label':t('ui.all')},
        h('dl', { className: 'dsh-memory-activity-totals' },
          counts.map(key => {
            const value = stats[key] ?? 0
            const full = value.toLocaleString(locale || undefined)
            const unit = t(key === 'projects' ? 'stats.projectUnit' : 'stats.memoryUnit')
            return h('div', { key, 'data-metric': key },
              h('dt', null, t('stats.' + key)),
              h('dd', { title:full, 'aria-label':full + unit },
                full.length > 6 ? compactNumber(value,locale) : full,
                unit ? h('span',{className:'dm-unit'},unit) : null))
          })))
    }

    function ActivityHeading({ title, value, warning = false }) {
      return [
        h('span', { key: 'title', className: 'dsh-memory-activity-label' }, title),
        value ? h('span', { key: 'value', className: warning ? 'dsh-memory-activity-warning' : 'dsh-memory-muted' }, value) : null,
      ]
    }

    function ActivityDisclosure({ t, title, value, warning, children, focusRef, open, onChange }) {
      const attrs = { className: 'dsh-memory-activity-disclosure dsh-memory-disclosure' }
      const heading = h(ActivityHeading, { title, value, warning })
      if (children == null) return h('div', { className: 'dsh-memory-activity-line' }, heading)
      return h(Drill, { t, ...attrs, triggerRef: focusRef, title, open, onChange },
        h('span', { className: 'dsh-memory-activity-line dsh-memory-disclosure-head' }, heading),
        h('div', { className: 'dsh-memory-activity-details' }, children))
    }

    function PalettePicker({ color, onColor, t }) {
      const [open, setOpen] = React.useState(false)
      const root = React.useRef(null)
      const trigger = React.useRef(null)
      const picker = React.useRef(null)
      const restore = React.useRef(false)
      const current = PALETTE_PRESETS.find(item => item.value === color)
      const close = (focus = true) => {
        restore.current = focus
        setOpen(false)
      }
      const choose = value => {
        onColor(value)
        close()
      }
      React.useLayoutEffect(() => {
        if (!open) {
          if (restore.current) trigger.current?.focus({ preventScroll: true })
          restore.current = false
          return
        }
        const panel = root.current
        const input = picker.current
        const outside = event => {
          // The host first focuses its dialog on a blank pointer press.
          // Wait for the click to distinguish blank space from a control.
          if (panel.contains(event.target) || (event.type === 'focusin' && event.target.contains(panel))) return
          close(event.type === 'click' && !event.target.closest?.('a,button,input,textarea,[tabindex="0"],[contenteditable=true]'))
        }
        const escape = event => {
          if (event.key !== 'Escape' || event.isComposing) return
          event.preventDefault()
          event.stopImmediatePropagation()
          close()
        }
        // Native colour pickers stream input events while dragging. Close only on commit.
        const commit = () => close()
        input.addEventListener('change', commit)
        window.addEventListener('keydown', escape, true)
        window.addEventListener('click', outside, true)
        window.addEventListener('focusin', outside, true)
        panel.querySelector('[aria-checked=true],input')?.focus({ preventScroll: true })
        return () => {
          input.removeEventListener('change', commit)
          window.removeEventListener('keydown', escape, true)
          window.removeEventListener('click', outside, true)
          window.removeEventListener('focusin', outside, true)
        }
      }, [open])
      const move = event => {
        const items = [...event.currentTarget.querySelectorAll('button,input')]
        const index = items.indexOf(event.target)
        const last = items.length - 1
        const next = { ArrowLeft:index-1, ArrowRight:index+1, ArrowUp:index-1, ArrowDown:index+1, Home:0, End:last }[event.key]
        if (next == null || index < 0) return
        event.preventDefault()
        items[(next + items.length) % items.length].focus({ preventScroll: true })
      }
      const icon = path => h('svg', { width:16, height:16, viewBox:'0 0 16 16', 'aria-hidden':true },
        h('path',{ d:path, stroke:'currentColor', strokeWidth:1.5, strokeLinecap:'round' }))
      const label = t('activity.colorMenu')
      return h('div', { className:'dm-color', ref:root },
        h('button', { className:'dm-color-trigger', type:'button', ref:trigger, hidden:open, 'aria-expanded':open,
          title:current ? t('activity.'+current.key) : color, onClick:()=>setOpen(true) },
          h('span', { className:'dm-bars', 'aria-hidden':true }, h('i'),h('i'),h('i')), label),
        open ? h('div',{className:'dm-seg dm-palette',role:'radiogroup','aria-label':label,onKeyDown:move},
          PALETTE_PRESETS.map(({value,key},index)=>h('button',{key,type:'button',role:'radio',
            'aria-label':t('activity.'+key),title:t('activity.'+key),'aria-checked':value===color,
            tabIndex:value===color ? 0 : -1,onClick:()=>choose(value)},
            h('i',{style:{'--dm-order':index,background:value||'var(--memory-accent)'}}))),
          h('span',{className:'dm-divider','aria-hidden':true}),
          h('label',{className:'dm-custom','data-selected':!current,title:t('activity.customColor')},
            icon('M3 8h10M8 3v10'),
            h('input',{ref:picker,type:'color','aria-label':t('activity.customColor'),value:color||PALETTE_PRESETS[2].value,
              onChange:event=>onColor(event.target.value)})),
          h('button',{type:'button','aria-label':t('actions.close'),onClick:()=>close()},icon('M4 4l8 8M12 4l-8 8'))) : null)
    }

    function ActivityHeatmap(props) {
      const { activity, t, locale } = props
      const [mode, setMode] = React.useState('daily')
      const [color, setColor] = React.useState(readPalette)
      const [hovered, setHovered] = React.useState(null)
      const counts = new Map()
      const days = activity !== null && activity !== undefined && Array.isArray(activity.days) ? activity.days : []
      for (const day of days) {
        if (day === null || typeof day !== 'object' || typeof day.date !== 'string') continue
        const count = Number(day.count)
        if (!Number.isFinite(count) || count <= 0) continue
        counts.set(day.date, count)
      }
      const weeks = counts.size > 0 ? buildHeatWeeks(counts, mode, t) : []
      const labels = []
      let lastMonth = ''
      for (let week = 0; week < weeks.length; week += 1) {
        const firstCell = weeks[week].cells.find((cell) => cell !== null)
        if (firstCell === undefined) continue
        const month = firstCell.key.slice(0, 7)
        if (month === lastMonth) continue
        const isFirst = lastMonth === ''
        lastMonth = month
        if (isFirst) continue
        const sunday = new Date(firstCell.key + 'T00:00:00')
        labels.push({ week, text: monthShort(sunday, locale) })
      }
      const summary = t('ui.recent', { scope: activity?.scope === 'global' ? t('filter.scope.global') :
        activity?.projectKey ? projectName(activity.projectKey, t) : t('filter.scope.project') })
      const describe = (column, cell) => column.tip ?? t('activity.cell', { date: cell.key, count: String(cell.count) })
      return h('section', { className: 'dsh-memory-activity', 'aria-label': t('activity.title'), style: { '--dsh-memory-particle-color': color || 'var(--memory-accent)' } },
        h('div', { className: 'dsh-memory-activity-head', 'data-wide-labels': t('activity.title').length > 6 },
          h('h3', { className:'dsh-memory-activity-title' }, t('activity.title')),
          h(PalettePicker, { color, onColor: (next) => { setColor(next); props.onPreference?.(writePalette(next)) }, t }),
          h('div', { className: 'dm-seg dm-period',ref:indicatorRef(),onKeyDown:radioKeys, role: 'radiogroup', 'aria-label': t('activity.title') },
            HEAT_MODES.map((item) => h('button', {
              key: item,
              type: 'button',
              role: 'radio',
              'aria-checked': mode === item,tabIndex:mode===item?0:-1,
              onClick: () => { setHovered(null); setMode(item) },
            }, t('activity.mode.' + item))))),
        weeks.length === 0
          ? h('p', { className: 'dsh-memory-heat-empty dsh-memory-help' }, summary, ' · ', t('activity.sparseHint'))
          : h(React.Fragment, null,
            h('div', { className: 'dsh-memory-heatmap-stage',onMouseLeave:()=>setHovered(null) },
              h('div', { className: 'dsh-memory-heatmap' },
                weeks.map((column, week) => column.cells.map((cell, row) => (cell === null
                  ? h('span', { key: week + ':' + row, className: 'dsh-memory-heat-cell', 'data-level': '0', 'data-future': 'true' })
                  : h('span', {
                    key: week + ':' + row,
                    className: 'dsh-memory-heat-cell',
                    'data-level': String(cell.level),
                    onMouseEnter: () => setHovered(describe(column, cell)),
                    'aria-label': describe(column, cell),
                  })))))),
            h('div', { className: 'dsh-memory-heat-months' },
              labels.map((label) => h('span', { key: label.week, style: { gridColumn: String(Math.max(3,Math.min(51,label.week + 1))) } }, label.text))),
            h('div',{className:'dm-heat-caption'},
              h('span',{key:hovered||'summary',className:'dsh-memory-muted'},hovered || summary),
              h('span',{className:'dm-legend','aria-hidden':true},t('activity.less'),
                [0,1,2,3,4].map(level=>h('i',{className:'dsh-memory-heat-cell', key:level,'data-level':level})),
                t('activity.more')))))
    }

    function ContextUsage({ sessionId, sample, enabled, preparing, t, locale }) {
      const title = t('contextUsage.title')
      const usage = sample?.sessionId === sessionId ? sample?.usage : null
      const hasUsage = enabled && Number.isInteger(usage?.tokens) && Number.isInteger(usage?.budget) && usage.budget >= 0
      const amount = hasUsage ? t('contextUsage.amount', {
        tokens: usage.tokens.toLocaleString(locale || undefined),
        budget: usage.budget.toLocaleString(locale || undefined),
      }) : null
      const value = hasUsage ? Math.min(usage.tokens, usage.budget) : 0
      const detail = hasUsage
        ? t(usage.budget === 0 ? 'contextUsage.noRoom' : usage.tokens === 0 ? 'contextUsage.detailZero' : 'contextUsage.detail', { items: String(usage.items) })
        : t(!enabled ? 'contextUsage.disabled' : !sessionId ? 'contextUsage.noSession' :
          preparing ? 'contextUsage.preparing' : 'contextUsage.empty')
      return h('section', { className: 'dsh-memory-context-usage' },
        h('div', { className: 'dsh-memory-context-usage-head' },
          h('h3', { className: 'dsh-memory-section-title' }, title),
          amount === null
            ? h('span', { className: 'dsh-memory-muted' }, detail)
            : h('span', { className: 'dsh-memory-context-usage-amount', title: formatTime(usage.at, locale) }, amount)),
        !hasUsage || value === 0 ? null : h('div', {
          className: 'dsh-memory-context-usage-track', role: 'meter', 'aria-label': title,
          'aria-valuemin': 0, 'aria-valuemax': usage.budget, 'aria-valuenow': value, 'aria-valuetext': amount,
        }, h('span', { style: { width: (100 * value / usage.budget) + '%' } })),
        hasUsage ? h('p', { className: 'dsh-memory-help' }, detail) : null)
    }

    function RecallReport({ report, usage, t, locale, call, onSaved }) {
      const [busy, setBusy] = React.useState(false)
      const [error, setError] = React.useState('')
      const forget = async evidence => {
        if (busy || !call || !window.confirm(t('recall.forgetConfirm'))) return
        setBusy(true); setError('')
        try { await call('removeMemory', { id: evidence.id, scope: 'project', projectKey: evidence.projectKey, expectedRevision: evidence.revision ?? undefined }); await onSaved?.() }
        catch (failure) { setError(messageOf(failure)) }
        finally { setBusy(false) }
      }
      const stateKey = { 'not-needed': 'local', completed: 'completed', partial: 'partial', failed: 'failed', unknown: 'unknown', 'budget-exhausted': 'budget' }[report.completionState] ?? 'notSent'
      const sent = ['completed', 'unknown', 'requested'].includes(report.providerState)
      const explain = code => typeof code === 'string' && Object.hasOwn(DICTIONARIES.zh,'check.'+code) ? t('check.'+code) : null
      const explanation = explain(report.reasonCode) ?? report.reason ??
        (report.providerState === 'not-sent' && report.deferred?.length ? t('check.legacy') : null)
      const tokens = report.usage?.totalTokens
      const warning = report.outcome === 'aborted' || ['partial', 'failed', 'unknown', 'budget'].includes(stateKey)
      const status = report.outcome === 'aborted' ? 'recall.answer.aborted' : warning ? 'recall.' + stateKey :
        report.outcome === 'pending' ? 'recall.answer.pending' : null
      const evidenceNode = (evidence, showInjected = false) => {
        const refs = Array.isArray(evidence.sourceRefs) ? evidence.sourceRefs : []
        const source = evidence.noteTitle ?? t('recall.memorySource', {
          kind: t('kind.' + ([...KINDS, 'knowledge', 'source', 'vault'].includes(evidence.kind) ? evidence.kind : 'memory')),
          scope: evidence.scope === 'global' ? t('library.scope.global') :
            evidence.projectKey ? projectName(evidence.projectKey, t) : t('library.scope.project'),
        })
        const provenance = evidence.provenance === 'record' ? t('recall.recordOnly') : null
        return h('div', { key: evidence.id },
          showInjected && evidence.text ? h('blockquote', null, evidence.text) : null,
          h('p', { className: 'dsh-memory-muted', title: evidence.projectKey }, [evidence.verified === false ? t('recall.answer.unverified') : null, source, provenance].filter(Boolean).join(' · ')),
          evidence.revision ? h('span', { className: 'dsh-memory-muted' }, 'v' + evidence.revision,
            evidence.verified && refs.some(ref => ref.excerpt) ? ' · ' + t('ins.proof') : '') : null,
          showInjected ? refs.filter(ref => ref.excerpt).map((ref, key) => h(Drill, { t, key },
            h('span', null, [t('recall.original'), ref.sessionId, Number.isFinite(ref.at) && formatTime(ref.at, locale)].filter(Boolean).join(' · ')),
            h('blockquote', null, ref.excerpt)))
            : evidence.selectedQuote ? h('blockquote', null, evidence.selectedQuote)
              : provenance ? null : refs.map((ref, index) => ref.excerpt ? h('blockquote', { key: index }, ref.excerpt) : null),
          error && evidence.kind === 'source' ? h('p',{role:'alert',className:'dsh-memory-error-text'},error) : null,
          evidence.kind === 'source' ? h('div', { className: 'dsh-memory-danger-actions' }, h('button', {
            type: 'button', className: 'dsh-memory-button', 'data-danger': 'true', disabled: busy,
            onClick: () => forget(evidence),
          }, t('recall.forgetSource'))) : null)
      }
      const renderQuestion = ({ question, index, hits, state }) => {
        const status = t('recall.answer.' + (question.answerCoverage ?? 'pending'))
        const injected = Array.isArray(question.injected) ? question.injected : []
        const injectedIds = new Set(injected.map(evidence => evidence.id))
        const notInjected = Array.isArray(question.notInjected) ? question.notInjected : []
        const hiddenIds = new Set([...injectedIds, ...notInjected.map(evidence => evidence.id)])
        const additionalHits = (question.hits ?? []).filter(evidence => !hiddenIds.has(evidence.id))
        const detailSections = []
        const projected = question.durationAtEvent?.projected === true
        if (injected.length) detailSections.push(h('div', { key: 'injected' },
          h('strong', null, t('recall.injected')),
          projected ? h('blockquote', null, injected[0].text) : null,
          projected ? h('strong', null, t('recall.sourceQuotes')) : null,
          h('ul', null, injected.map((evidence, i) => h('li', { key: evidence.id + ':' + i }, evidenceNode(evidence, !projected))))))
        detailSections.push(h('div', { key: 'answer' }, h('strong', null, t('recall.answer')),
          question.answerCoverage === 'covered' && question.answerExcerpt
            ? h('blockquote', null, question.answerExcerpt)
            : h('p', { className: 'dsh-memory-muted' }, status)))
        if (additionalHits.length) detailSections.push(h('div', { key: 'hits' },
          h('strong', null, t('recall.hits')),
          h('ul', null, additionalHits.map(evidence => h('li', { key: evidence.id }, evidenceNode(evidence))))))
        if (notInjected.length) detailSections.push(h('div', { key: 'not-injected' },
          h('strong', null, t('recall.notInjected')),
          h('ul', null, notInjected.map(evidence => h('li', { key: evidence.id }, evidenceNode(evidence))))))
        const reason = report.budgetOmitted?.includes(question.query) ? 'ins.partial' :
          injected.length ? (question.detail === 'project-handoff' ? 'brief.handoff' : 'ins.current') :
            hits ? 'ins.notChosen' : warning ? 'ins.blocked' : 'ins.notMatched'
        return h('li', { key: index }, h(Drill, { t, className: 'dsh-memory-disclosure' },
          h('span', { className: 'dsh-memory-disclosure-head', title: status },
            h('span', { className: 'dsh-memory-query-id', 'aria-label': t('ins.step', { count: index + 1 }) }, index + 1),
            h('span', { className: 'dsh-memory-query-text' }, question.query),
            h('span', { className: 'dsh-memory-muted', 'data-result': state }, t('ins.' + state))),
          h('div', { className: 'dsh-memory-activity-details' },
            h('p', { className: 'dsh-memory-muted' }, [t('ins.hit', { count: hits }), t('ins.added', { count: injected.length }), t(reason)].join(' · ')),
            explain(question.selectionReason) ? h('p', {className:'dsh-memory-muted'},explain(question.selectionReason)) : null,
            detailSections)))
      }
      return h(ReceiptBrowser, { report, usage, t, locale, warning, status: status && t(status), renderQuestion },
        h('p', { className: 'dsh-memory-brief-meta' },
          report.projectKey ? h('span', { title: report.projectKey }, projectName(report.projectKey, t)) : null,
          h('span', null, t(stateKey === 'local' ? 'recall.local' : stateKey === 'completed' ? 'recall.completed' : sent ? 'ins.sent' : 'ins.noCall')),
          sent && report.provider?.model ? h('span', null, report.provider.model) : null,
          sent ? h('span', null, Number.isFinite(tokens) ? t('recall.usage', { tokens: String(tokens) }) : t('recall.usageUnknown')) : null),
        error ? h('p', { role: 'alert', className: 'dsh-memory-error-text' }, error) : null,
        explanation ? h('p', { className: 'dsh-memory-muted' }, explanation) : null,
        report.someUsageMissing && explain(report.reasonCode) ? h('p',{ className:'dsh-memory-muted' },t('check.someUsageMissing')) : null,
        report.localDeepRecall ? h('p', { className: 'dsh-memory-muted' }, t('recall.localDeepUsage', {
          count: String(report.localDeepRecall.queries.length),
          tokens: report.localDeepRecall.tokens.toLocaleString(locale || undefined),
          limit: report.localDeepRecall.limit.toLocaleString(locale || undefined),
        })) : null)
    }

    function ProjectBrief({ call, sessionId, projectKeys, initialProject, t, locale }) {
      const [filterTopic, setFilterTopic] = React.useState('')
      const [relatedTo, setRelatedTo] = React.useState(null)
      const [project, setProject] = React.useState(initialProject ?? '')
      const [offset, setOffset] = React.useState(0)
      const [result, setResult] = React.useState(null)
      const [error, setError] = React.useState('')
      const [loading, setLoading] = React.useState(false)
      const [refresh, setRefresh] = React.useState(0)
      const options = [...new Set([...projectKeys, ...(initialProject ? [initialProject] : [])])]
      React.useEffect(() => {
        if (!project && initialProject) setProject(initialProject)
      }, [project, initialProject])
      React.useEffect(() => {
        if (!call || !project) return undefined
        let cancelled = false
        setLoading(true); setError('')
        call('projectBrief', { sessionId, projectKey: project, relatedTo, directory: true, topic: filterTopic, offset, limit: 40 })
          .then(next => { if (!cancelled) setResult(next) })
          .catch(failure => { if (!cancelled) setError(messageOf(failure)) })
          .finally(() => { if (!cancelled) setLoading(false) })
        return () => { cancelled = true }
      }, [call, sessionId, project, relatedTo, filterTopic, offset, refresh])
      const share = async (item,mode) => {
        setLoading(true)
        try {
          await call('projectRules', { action:'set', sessionId, projectKey:project, id:item.id, revision:item.revision, mode })
          setRefresh(value=>value+1)
        } catch (e) { setError(messageOf(e)); setLoading(false) }
      }
      const handoff = result?.handoff
      const handoffRow = item => {
        const { ref, field } = item
        const caption = t('brief.'+(field==='pending'?'pendingField':field))
        // Only shorten the collapsed label. The disclosure shows the original.
        const value = ref.excerpt.replace(/^(?:[^。！？!?：:]{0,24}(?:停点|进度)|下一步|接下来|待确认|待解决|未决|卡点|已否决|不采用|放弃方案|已排除|验收结果|验收|验证结果|实测|已决定|最终决定|当前结论|progress|stopped at|next step|blocked on|pending|rejected|verification|decision)\s*[:：]\s*/iu, '')
        const origin = [ref.sessionId,ref.messageId].filter(Boolean).join(' · ')
        return h('li',{key:field,className:'dsh-memory-history-item'},
          h(Drill,{t,className:'dsh-memory-brief-sources'},
            h('span',null,h('strong',null,caption), ' · ',value||ref.excerpt),
            h('blockquote',null,ref.excerpt),
            h('div',{className:'dsh-memory-brief-meta'},formatTime(item.at,locale),' · v',item.revision),
            origin ? h('div',{className:'dsh-memory-brief-meta'},origin) : null))
      }
      const sectionNodes = (result?.sections ?? []).map(section => {
        const items = section.items.map(item => {
          const statusKey = item.conflict ? 'brief.conflict' : item.status !== 'active' ? 'status.' + item.status
            : Number.isFinite(item.validTo) && item.validTo <= Date.now() ? 'brief.expired'
              : Number.isFinite(item.validFrom) && item.validFrom > Date.now() ? 'brief.pending' : 'status.active'
          const sources = (item.sourceRefs ?? []).map((ref, index) => h('div', { key: index },
            item.provenance === 'original' && ref.from != null && ref.excerpt
              ? h('blockquote', null, ref.excerpt) : h('p', null, t('recall.recordOnly')),
            h('p', { className: 'dsh-memory-muted' }, [ref.role === 'user' ? t('brief.user') : ref.role, ref.sessionId].filter(Boolean).join(' · '))))
          return h('li', { key: relatedTo ? JSON.stringify([item.id, item.content]) : item.id, className: 'dsh-memory-history-item' },
            item.relatedTopic ? h('button', { type: 'button', className: 'dsh-memory-button', onClick: () => { setResult(null); setOffset(0); setRelatedTo(item.id) } }, t('brief.related', { topic: item.relatedTopic })) : null,
            h('p', { className: 'dsh-memory-history-content' }, item.content),
            result?.rules?.choices?.[item.id] ? h(SettingRow, {label:t('brief.scope'),hint:t('brief.scopeHint')}, () =>
              h(Choice, { t, className:'dsh-memory-select', 'aria-label':t('brief.scope'), value:result.rules.choices[item.id],
                onChange:event=>share(item,event.target.value), disabled:loading },
                (result.rules.repository ? ['private','children','repository'] : ['private','children']).map(mode =>
                  h('option', {key:mode,value:mode,title:t('brief.'+mode)}, t('choice.'+mode))))) : null,
            h(Drill, { t, className: 'dsh-memory-brief-sources dsh-memory-brief-entry' },
              h('span', null,
                h('span', { className: 'dsh-memory-brief-meta' },
                  h('span', null, t(statusKey), ' · v', item.revision),
                  Number.isFinite(item.updatedAt) ? h('span', null, t('row.updated', { value: formatTime(item.updatedAt, locale) })) : null,
                  item.supersedesId ? h('span', null, t('brief.replaces', { id: item.supersedesId })) : null,
                  Number.isFinite(item.validFrom) ? h('span', null, t('brief.since', { time: formatTime(item.validFrom, locale) })) : null,
                  Number.isFinite(item.validTo) ? h('span', null, t('brief.until', { time: formatTime(item.validTo, locale) })) : null),
                h('span', { className: 'dsh-memory-brief-toggle' }, t('brief.sources'), sources.length ? ' · ' + sources.length : '')),
              sources.length ? sources : h('p', { className: 'dsh-memory-muted' }, t('recall.recordOnly'))))
        })
        return h('section', { key: section.id, className: 'dsh-memory-brief-section' },
          h('h3', { className: 'dsh-memory-section-title' }, t('brief.' + section.id)),
          h('ul', { className: 'dsh-memory-history' }, items))
      })
      return h('section', { className: 'dsh-memory-brief' },
        h('div', { className: 'dsh-memory-section-head' },
          h('h3', { className: 'dsh-memory-section-title' }, result ? t('pager.total', { total: String(result.total) }) : null),
          h('button', { type: 'button', className: 'dsh-memory-button', disabled: loading || !project, onClick: () => setRefresh(value => value + 1) }, t('actions.refresh'))),
        h('div', { className: 'dsh-memory-brief-tools' },
          h(Field, { label: t('brief.project') },
            h(Choice, { t, list:true, className: 'dsh-memory-select', value: project, title: project, 'aria-label': t('brief.project'), onChange: event => { setResult(null); setProject(event.target.value); setFilterTopic(''); setRelatedTo(null); setOffset(0) } },
              !project ? h('option', { value: '' }, t('brief.choose')) : null,
              projectOptionsFor(options, t))),
          !relatedTo && result?.directory?.length ? h(Field, { label: t('brief.topics') },
            h(Choice, { t, list:true, className: 'dsh-memory-select', value: filterTopic, title: filterTopic, 'aria-label': t('brief.topics'),
              onChange: event => { setFilterTopic(event.target.value); setOffset(0) } },
              h('option', { value: '' }, t('brief.allTopics')),
              result.directory.map(({ name, count }) => h('option', { key: name, value: name }, name + ' · ' + count)))) : null,
          relatedTo ? h('button', { type: 'button', className: 'dsh-memory-button', onClick: () => { setResult(null); setOffset(0); setRelatedTo(null) } }, t('brief.all')) : null),
        loading ? h('p', { role: 'status', className: 'dsh-memory-muted' }, t('list.loading')) : null,
        error ? h('p', { role: 'alert', className: 'dsh-memory-error-text' }, error) : null,
        !project ? h('p', { className: 'dsh-memory-muted' }, t('error.missingProject')) : null,
        result?.total === 0 ? h('p', { className: 'dsh-memory-muted' }, t('brief.empty')) : null,
        !loading && !error && handoff?.length ? h('section',{className:'dsh-memory-brief-section'},
          h('h3',{className:'dsh-memory-section-title'},[t('brief.handoff'),handoff[0].topic].filter(Boolean).join(' · ')),
          h('ul',{className:'dsh-memory-history'},handoff.map(handoffRow)),
          ['next','pending'].filter(field=>!handoff.some(item=>item.field===field)).map(field=>
            h('p',{key:field,className:'dsh-memory-muted'},t('brief.'+(field==='pending'?'pendingField':field)),' · ',t('brief.noProof')))) : null,
        !loading && !error && result?.rulesUnavailable ? h('p',{className:'dsh-memory-muted'},t('brief.scopeFailed')) : null,
        !loading && !error && result?.rules && offset===0 ? h(React.Fragment,null,
          result.rules.inherited.length ? h(Drill,{t,className:'dsh-memory-brief-sources'},
            h('span',null,t('brief.inherited'),' · ',result.rules.inherited.length),
            result.rules.inherited.map((rule,i)=>h('p',{key:i},t('brief.'+rule.mode),' · v',rule.revision,' · ',rule.content))) : null,
          result.rules.inherited.length || Object.keys(result.rules.choices).length ? h('small',{className:'dsh-memory-muted'},t('brief.native')) : null) : null,
        loading || error ? null : sectionNodes,
        result && (offset || result.nextOffset != null) && !loading && !error ? h('div', { className: 'dsh-memory-pager' },
          h('span', null, t('pager.total', { total: String(result.total) })),
          h('div', { className: 'dsh-memory-pager-actions' },
            h('button', { type: 'button', className: 'dsh-memory-button', disabled: offset === 0 || loading, onClick: () => setOffset(Math.max(0, offset - 40)) }, t('pager.prev')),
            h('button', { type: 'button', className: 'dsh-memory-button', disabled: result.nextOffset == null || loading, onClick: () => setOffset(result.nextOffset) }, t('pager.next')))) : null)
    }

    function ProfileView(props) {
      const { profile, t } = props
      const traits = profile !== null && profile !== undefined && Array.isArray(profile.traits) ? profile.traits : []
      const total = typeof profile?.total === 'number' ? profile.total : traits.length
      return h('section', { className: 'dsh-memory-profile' },
        h('div', { className: 'dsh-memory-section-head' },
          h('span', { className: 'dsh-memory-list-total' }, t('profile.summary', { count: String(total) }))),
        traits.length === 0
          ? h('p', { className: 'dsh-memory-muted' }, t('profile.empty'))
          : h('ul', { className: 'dsh-memory-profile-list' },
            traits.map(trait => {
              const evidence = Array.isArray(trait.evidence) ? trait.evidence.slice(0, 3) : []
              const heading = h('span', { className: 'dsh-memory-profile-line' },
                h('span', { className: 'dsh-memory-profile-statement' }, trait.statement),
                h('span', { className: 'dsh-memory-profile-meta' },
                  t('profile.evidence', { count: String(trait.evidenceCount) }), ' · ',
                  t('row.confidence', { value: Number(trait.confidence).toFixed(2) })))
              return h('li', { key: trait.id, className: 'dsh-memory-profile-item' },
                evidence.length === 0 ? heading : h(Drill, { t, className: 'dsh-memory-disclosure' },
                  h('span', { className: 'dsh-memory-disclosure-head' }, heading),
                  h('ul', { className: 'dsh-memory-profile-evidence' },
                    evidence.map(item => h('li', { key: item.id }, item.content)))))
            })))
    }

    /** Seven-day injection and extraction token usage. */
    function TokenTrend(props) {
      const { usage, t } = props
      const days = usage !== null && usage !== undefined && Array.isArray(usage.days) ? usage.days : []
      const totals = usage !== null && usage !== undefined && usage.totals !== null && typeof usage.totals === 'object' ? usage.totals : {}
      const number = (value) => (typeof value === 'number' && Number.isFinite(value) ? value : 0)
      const tokensOf = (day, kind) => {
        if (day === null || day === undefined || day[kind] === null || day[kind] === undefined) return 0
        return number(day[kind].tokens)
      }
      const injectTokens = number(totals.injectTokens)
      const extractTokens = number(totals.extractTokens)
      const total = injectTokens + extractTokens
      const max = days.reduce((peak, day) => Math.max(peak, tokensOf(day, 'inject'), tokensOf(day, 'extract')), 0)
      const barHeight = (value) => (value <= 0 ? '0px' : Math.max(3, Math.round((value / Math.max(1, max)) * 60)) + 'px')
      const overBudget = number(totals.overBudget)
      const chart = days.length === 0 || total === 0
        ? h('p', { className: 'dsh-memory-trend-empty' }, t('usage.empty'))
        : h('div', { className: 'dsh-memory-trend-chart', role: 'img', 'aria-label': t('usage.total', { tokens: String(total) }) },
          days.map((day) => h('div', {
            key: day.date,
            className: 'dsh-memory-trend-col',
            title: t('usage.day', {
              date: String(day.date ?? ''),
              inject: String(tokensOf(day, 'inject')),
              extract: String(tokensOf(day, 'extract')),
            }),
          },
          h('div', { className: 'dsh-memory-trend-bars' },
            h('i', { className: 'dsh-memory-trend-bar', 'data-kind': 'inject', style: { height: barHeight(tokensOf(day, 'inject')) } }),
            h('i', { className: 'dsh-memory-trend-bar', 'data-kind': 'extract', style: { height: barHeight(tokensOf(day, 'extract')) } })),
          h('span', { className: 'dsh-memory-trend-date' }, String(day.date ?? '').slice(5).replace('-', '/')))))
      return h('div', { className: 'dsh-memory-trend' },
        h('div', { className: 'dsh-memory-trend-head' },
          h('h4', { className: 'dsh-memory-trend-title' }, t('usage.title')),
          h('span', { className: 'dsh-memory-trend-total' }, t('usage.total', { tokens: String(total) }))),
        chart,
        total === 0
          ? null
          : h('div', { className: 'dsh-memory-trend-legend' },
            h('span', null, h('i', { 'data-kind': 'inject' }), t('usage.inject') + ' ' + String(injectTokens)),
            h('span', null, h('i', { 'data-kind': 'extract' }), t('usage.extract') + ' ' + String(extractTokens)),
            h('span', null, t('usage.avg', {
              tokens: String(number(totals.injectCalls) === 0 ? 0 : Math.round(injectTokens / number(totals.injectCalls))),
            })),
            overBudget > 0 ? h('em', null, t('usage.overBudget', { count: String(overBudget) })) : null),
        total === 0 && number(totals.extractProviderCalls) === 0
          ? null
          : h('p', { className: 'dsh-memory-trend-note' }, number(totals.extractProviderCalls) > 0
            ? t('usage.provider', {
              calls: String(totals.extractProviderCalls),
              input: String(totals.extractProviderInputTokens ?? '—'),
              output: String(totals.extractProviderOutputTokens ?? '—'),
              total: String(totals.extractProviderTotalTokens ?? '—'),
            })
            : t('usage.providerMissing')))
    }
