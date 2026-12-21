    function InsightTabs({ items, value, change }) {
      return h('div', { className: 'dm-chips',onKeyDown:radioKeys }, items.map(([id, name]) =>
        h('button', { type: 'button', key: id, className: 'dsh-memory-view-tab', 'data-active': value === id,
          'aria-pressed': value === id, onClick: () => change(id) }, name)))
    }

    function InsightPages({ offset, size, total, setOffset, t, previous }) {
      if (!offset && total <= size) return null
      return h('div', { className: 'dsh-memory-pager' },
        h('span', null, (offset + 1) + '–' + Math.min(offset + size, total) + ' / ' + total),
        h('div', { className: 'dsh-memory-pager-actions' },
          h('button', { type: 'button', className: 'dsh-memory-button', disabled: !offset,
            onClick: () => setOffset(previous ?? Math.max(0,offset-size)) }, t('pager.prev')),
          h('button', { type: 'button', className: 'dsh-memory-button', disabled: offset+size >= total,
            onClick: () => setOffset(offset+size) }, t('pager.next'))))
    }

    function receiptResults(rows, filter, term) {
      const counts = { match: 0, check: 0, none: 0 }
      const items = []
      const needle = term.trim().toLowerCase()
      const number = /^#?\d+$/.test(needle) ? Number(needle.replace('#', '')) : null
      let verified = 0, added = 0, found = 0
      rows.forEach((question, index) => {
        const hits = new Set([...(question.hits ?? []), ...(question.injected ?? []),
          ...(question.notInjected ?? [])].map(e => e.id)).size
        const state = question.answerCoverage === 'covered' ? 'match' : hits ? 'check' : 'none'
        counts[state]++
        if (hits) found++
        if (question.injected?.length) added++
        if ([question.hits, question.injected, question.notInjected].some(group => group?.some(item => item.verified === true))) verified++
        if (filter && state !== filter) return
        if (number !== null ? index + 1 !== number : !String(question.query ?? '').toLowerCase().includes(needle)) return
        items.push({ question, index, state, hits })
      })
      return { items, counts, verified, added, found }
    }

    function ReceiptBrowser({ report, usage, t, locale, warning, status, renderQuestion, children }) {
      const [open, setOpen] = React.useState(false)
      const [term, setTerm] = React.useState('')
      const [filter, setFilter] = React.useState('')
      const [offset, setOffset] = React.useState(0)
      const rows = report.questions ?? []
      const { items, counts, verified, added, found } = receiptResults(rows, filter, term)
      const size = 5
      const start = offset < items.length ? offset : 0
      const prior = usage?.at > (report.contextUsage?.at ?? report.at)
      const omitted = report.budgetOmitted?.length ?? 0
      const title = status || (report.actionOnly ? t('ins.actionOnly')
        : !rows.length ? t('recall.title')
        : counts.none === rows.length ? t('recall.answer.no-evidence')
        : t('recall.coverage', { covered: counts.match, total: report.total ?? rows.length }))
      const filters = Object.keys(counts).filter(key => counts[key] > 0)
      const notes = [Number.isFinite(report.at) && formatTime(report.at, locale),
        report.actionCount > 0 && t('ins.actions', { count: report.actionCount }),
        omitted > 0 && t('ins.omit', { count: omitted })].filter(Boolean)
      return h('div', { className: 'dsh-memory-receipt' },
        prior ? h('p', { className: 'dsh-memory-muted' }, t('ins.earlier')) : null,
        h(Drill, { t, className: 'dsh-memory-disclosure', open, onChange: setOpen, title:t('ins.receipt') },
          h('span', { className: 'dsh-memory-disclosure-head dsh-memory-receipt-summary' },
            h('span', { className: 'dsh-memory-summary-copy' },
              h('span',{className:'dm-recall-line'},h('span',null,t('recall.title')),
                h('span', { className: warning ? 'dsh-memory-activity-warning' : 'dsh-memory-muted' }, title)),
              notes.length ? h('span', { className: 'dsh-memory-muted' }, notes.join(' · ')) : null),
            h('span', { className: 'dsh-memory-inspect' }, rows.length ? t('ins.split', { count: rows.length }) : t('ins.details'))),
          open ? h('div', { className: 'dsh-memory-insight dsh-memory-receipt-body' },
            children,
            rows.length?h('p',{className:'dm-progress'},t('ui.range',{hits:found,verified,added,matches:counts.match})):null,
            rows.length > size || filters.length > 1 || filter || term ? h('div', { className: 'dsh-memory-receipt-tools' },
              rows.length > size || term ? h('input', { type: 'search', className: 'dsh-memory-input', value: term,
                placeholder: t('ins.search'), 'aria-label': t('ins.search'),
                onChange: e => { setTerm(e.target.value); setOffset(0) } }) : null,
              filters.length > 1 || filter ? h(Choice, { t, chips:true, className: 'dsh-memory-select', value: filter,
                'aria-label': t('ins.filter'), onChange: e => { setFilter(e.target.value); setOffset(0) } },
                h('option', { value: '' }, t('ins.any') + ' · ' + rows.length),
                filters.map(key => h('option', { key, value: key }, t('ins.' + key) + ' · ' + counts[key]))) : null) : null,
            rows.length && !items.length ? h('p', { role: 'status', className: 'dsh-memory-muted' }, t('list.noMatch')) : null,
            items.length ? h('ol', { className: 'dsh-memory-queries' },
              items.slice(start, start + size).map(renderQuestion)) : null,
            h(InsightPages, { offset: start, total: items.length, size, setOffset, t })) : null))
    }

    function elapsed(value) {
      return Number.isFinite(value) ? (value < 1000 ? value + ' ms' : (value/1000).toFixed(2) + ' s') : '—'
    }

    function ExtractionTimes({ stats, t }) {
      const c = stats.capture ?? {}
      const max = Math.max(1,stats.captureTimings?.total?.p95 ?? 0)
      return h('div', {className:'dsh-memory-insight'},
        h('strong',null,t('ins.tasks',{done:c.done??0,skip:c.skipped??0,waiting:(c.pending??0)+(c.running??0),
          review:(c.partial??0)+(c.unknown??0)+(c.failed??0)})),
        h('table',{className:'dsh-memory-latency'},
          h('thead',null,h('tr',null,...['ins.stage','ins.count','ins.p50','ins.p95'].map(key=>h('th',{key},t(key))))),
          h('tbody',null,...['queue','model','parse','apply','total'].map(stage=>{
            const data = stats.captureTimings?.[stage]
            return h('tr',{key:stage},h('th',{scope:'row'},t('ins.'+stage)), h('td',null,data?.count ?? '—'),
              h('td',null,elapsed(data?.p50)),h('td',null,elapsed(data?.p95),
                h('div',{className:'dsh-memory-tick',style:{width:Math.min(100,100*(data?.p95??0)/max)+'%'}})))
          }))),
        h('div',{className:'dsh-memory-muted'},t('ins.explain')))
    }

    function ReviewList({ call, t, locale, onSaved, sessionId, projectKey, running }) {
      const [filter, setFilter] = React.useState({reason:'candidate',offset:0})
      const [revision,setRevision] = React.useState(0)
      const [data,setData] = React.useState(null)
      const [busy,setBusy] = React.useState(false)
      const [error,setError] = React.useState('')
      React.useEffect(()=>{
        let alive = true
        setBusy(true); setError('')
        call('memoryReview',filter).then(result=>{
          if (!alive) return
          if (filter.offset && filter.offset >= result.total) {
            setFilter({...filter,offset:Math.max(0,filter.offset-12)})
          } else setData(result)
        }).catch(e=>{if(alive){setError(messageOf(e));setData(null)}})
          .finally(()=>{if(alive)setBusy(false)})
        return ()=>{alive=false}
      },[call,filter,revision])
      const [last,setLast] = React.useState(null)
      const [deferred,setDeferred] = React.useState([])
      const rowKey=r=>JSON.stringify([r.projectKey,r.id])
      const members = r => data.items.filter(item=>item.conflictGroup===r.conflictGroup)
      const change = async (r,action)=>{
        setBusy(true)
        try {
          if (action==='once' || action==='undo' && last?.once) {
            const next=await call('projectRules',{action:'once',sessionId,projectKey,scope:r?.scope,id:r?.id,
              revision:r?.revision,cancel:action==='undo'})
            setLast(next.once?next:null)
            setBusy(false)
            return
          }
          const next=await call('reviewDecision',action==='undo' ? {action,token:last.token} :
            {action,id:r.id,scope:r.scope,projectKey:r.projectKey,
              members:(action==='adopt'?members(r):[r]).map(({id,revision})=>({id,revision}))})
          setLast(next.token?next:null)
          setRevision(v=>v+1)
          await onSaved()
        } catch(e) { setBusy(false);setError(messageOf(e)) }
      }
      const action = (label,onClick) => h('button',{type:'button',className:'dsh-memory-button',disabled:busy,onClick},t(label))
      const choose = (key,label,groups,prefix) => h(Field,{label:t(label)},h(Choice,{t,chips:true,
        className:'dsh-memory-select','aria-label':t(label),value:filter[key]??'',disabled:busy,
        onChange:event=>setFilter({...filter,offset:0,[key]:event.target.value})},
        h('option',{value:''},t('ins.any')),Object.entries(groups).map(([k,n])=>h('option',{key:k,value:k},t(prefix+k)+' · '+n))))
      return h('div',{className:'dsh-memory-insight','aria-busy':busy},
        h('div',{className:'dsh-memory-pair'},h('strong',null,t('ins.all')),action('actions.refresh',()=>setRevision(v=>v+1))),
        error ? h('p',{className:'dsh-memory-error-text',role:'alert'},error) : null,
        last ? h('div',{className:'dsh-memory-pair',role:'status'},
          h('span',null,last.once?t('ins.onceHint'):t('ins.changed',{count:last.changed})),action('ins.undo',()=>change(null,'undo'))) : null,
        data ? h(React.Fragment,null,
          h(InsightTabs,{items:[['candidate',data.candidates],['conflict',data.conflicts],['duplicate',data.duplicates],['expired',data.expired]]
            .map(([k,n])=>[k,t('ins.'+k)+' '+n]),value:filter.reason,change:reason=>{if(!busy)setFilter({reason,offset:0})}}),
          filter.reason==='candidate' ? h('div',{className:'dm-review-filters'},
            h('div',{className:'dsh-memory-age'},data.ages.map((n,i)=>h('div',{key:i},
              h('span',{className:'dsh-memory-muted'},t('ins.age'+i)),h('strong',null,n),
              h('div',{className:'dsh-memory-tick',style:{width:(100*n/Math.max(...data.ages,1))+'%'}})))),
            data.unknownAge ? h('small',null,t('ins.ageUnknown',{count:data.unknownAge})) : null,
            choose('kind','ins.kind',data.byKind,'kind.'),choose('origin','ins.origin',data.bySource,'ins.')) : null,
          h('span',{className:'dsh-memory-muted'},t('ins.reviewHint')),
          busy ? h('div',{role:'status'},t('list.loading')) : data.total ?
          h('ul',{className:'dsh-memory-history'},data.items.map(r=>h('li',{className:'dsh-memory-history-item',key:JSON.stringify([r.projectKey,r.id])},
            h('div',{className:'dsh-memory-brief-meta',title:r.projectKey},[r.conflictGroup ? t('ins.group',{number:r.conflictGroup}) : null,
              r.projectKey ? projectName(r.projectKey,t) : t('library.scope.global'),r.topic,t('kind.'+r.kind),t('ins.'+r.origin),
              t('status.'+r.status),formatTime(r.updatedAt,locale)].filter(Boolean).join(' · ')),
            h('p',{className:'dsh-memory-history-content'},r.content),
            r.original ? h(Drill,{t,className:'dsh-memory-brief-sources'},h('span',null,t('brief.sources')),
              h('blockquote',null,r.original.excerpt), h('span',{className:'dsh-memory-muted'},r.original.sessionId))
              : h('span',{className:'dsh-memory-muted'},t('recall.recordOnly')),
            deferred.includes(rowKey(r)) ? h('div',{className:'dsh-memory-pair'},t('ins.deferred'),action('ins.undo',()=>setDeferred(deferred.filter(id=>id!==rowKey(r))))) :
            h('div',{className:'dsh-memory-pager-actions',style:{flexWrap:'wrap'}},
              filter.reason==='conflict' && members(r).length>1 ?
                h('button',{type:'button',className:'dsh-memory-button',disabled:busy,onClick:()=>change(r,'adopt')},
                  t('ins.confirmChoice',{count:members(r).length-1})) :
                r.status==='candidate' && !(r.validTo && r.validTo<=Date.now()) ?
                  action('ins.new',()=>change(r,'approve')):null,
              sessionId && projectKey && !running && r.origin==='user' && (r.scope==='global'||r.projectKey===projectKey) &&
                !(r.validTo && r.validTo<=Date.now()) ? action('ins.one',()=>change(r,'once')) : null,
              action('ins.later',()=>setDeferred([...deferred,rowKey(r)])),
              action('ins.historyOnly',()=>change(r,'archive')))))) : h('p',{className:'dsh-memory-muted'},t('ins.clean')),
          h(InsightPages,{offset:data.offset,size:data.pageSize||12,previous:data.previousOffset,total:data.total,setOffset:offset=>{if(!busy)setFilter({...filter,offset})},t}))
          : busy ? h('span',{role:'status'},t('list.loading')) : null)
    }

    function MemoryStatus({ call, sessionId, stats, sample, refresh, running, t, locale, onSaved, onRecallChange }) {
      const [section,setSection] = React.useState(null)
      const [saving,setSaving] = React.useState(false)
      const [error,setError] = React.useState('')
      const [stamp,setStamp] = React.useState(0)
      const policy=sample?.policy
      const toggle = async key=>{
        setSaving(true);setError('');setStamp(0)
        try { await call('sessionMemory',{sessionId,[key]:!policy[key]}); setStamp(Date.now()); await refresh() }
        catch(e){setError(messageOf(e))}
        finally{setSaving(false)}
      }
      const report = sample?.report
      const total = stats.captureTimings?.total
      const summaries = {
        review: t('settings.summary', {count:(stats.candidate??0).toLocaleString(locale)}),
        times: total?.count ? 'P50 · ' + elapsed(total.p50) : '',
        controls: !sessionId ? '' : !policy || policy.unavailable ? '' :
          t(policy.read ? policy.write ? 'ins.sessionMode' : 'ins.sessionRead' : policy.write ? 'ins.sessionWrite' : 'ins.sessionDisabled'),
      }
      return h('section',{className:'dsh-memory-insight'},
        h('div',{className:'dm-group dm-operations'},
          ['review','times','controls'].map(id=>h('button',{key:id,type:'button',className:'dm-link',onClick:()=>setSection(id)},
            h('span',null,t('ins.'+id)),
            summaries[id] ? h('span',{className:'dsh-memory-muted'},summaries[id]) : null,
            h(Chevron)))),

        !section ? policy?.read===false ? h('span',{className:'dsh-memory-muted'},t('ins.off')) :
          report ? h(RecallReport,{key:report.at,report,usage:sample?.usage,t,locale,call,onSaved:onRecallChange}) : h('span',{className:'dsh-memory-muted'},t(sessionId&&!sample?'ui.waiting':'ins.empty')) : null,
        !section && policy?.read!==false && sample?.usage?.nativeInstructions?.length ?
          h('p',{className:'dsh-memory-muted'},t('ins.native'),' · ',sample.usage.nativeInstructions.join(' · ')) : null,
        !section && policy?.read!==false && sample?.usage?.appliedRules?.length ?
          h('p',{className:'dsh-memory-muted'},t('ins.inherited'),' · ',
            sample.usage.appliedRules.map(rule=>t('brief.'+rule.mode)+' v'+rule.revision).join(' · ')) : null,
        section?h(Page,{t,stamp,title:t('ins.'+section),onClose:()=>{setStamp(0);setSection(null)},busy:saving},
        section==='review' ? h(ReviewList,{call,t,locale,onSaved,sessionId,projectKey:stats?.currentProjectKey,running}) : null,
        section==='times' ? h(ExtractionTimes,{stats,t}) : null,
        section==='controls' ? !policy || policy.unavailable ? h('span',{className:'dsh-memory-muted'},t('ins.noSession')) :
          h('div',{className:'dm-group'},
            ['read','write'].map(key=>h(SettingRow,{key,label:t('ins.'+key),hint:t('ins.'+key+'Hint')},description=>
              h('button',{type:'button',className:'dsh-memory-switch',role:'switch','aria-checked':policy[key],
                'aria-label':t('ins.'+key),'aria-describedby':description,disabled:saving||running===true,
                onClick:()=>toggle(key)},h('span',{className:'dsh-memory-switch-knob'})))),
            h('p',{className:'dsh-memory-muted'},t(running?'ins.running':'ins.scope')),
            error?h('p',{role:'alert',className:'dsh-memory-error-text'},error):null) : null):null)
    }
