    function InsightTabs({ items, value, change }) {
      return h('div', { className: 'dsh-memory-subnav' }, items.map(([id, name]) =>
        h('button', { type: 'button', key: id, className: 'dsh-memory-view-tab', 'data-active': value === id,
          'aria-pressed': value === id, onClick: () => change(id) }, name)))
    }

    function InsightPages({ offset, size, total, setOffset, t }) {
      if (total <= size) return null
      return h('div', { className: 'dsh-memory-pager' },
        h('span', null, (offset + 1) + '–' + Math.min(offset + size, total) + ' / ' + total),
        h('div', { className: 'dsh-memory-pager-actions' },
          h('button', { type: 'button', className: 'dsh-memory-button', disabled: !offset,
            onClick: () => setOffset(Math.max(0,offset-size)) }, t('pager.prev')),
          h('button', { type: 'button', className: 'dsh-memory-button', disabled: offset+size >= total,
            onClick: () => setOffset(offset+size) }, t('pager.next'))))
    }

    function ReceiptMap({ report, usage, t, locale }) {
      const rows = report.questions ?? []
      const [picked,setPicked] = React.useState(0)
      const index = picked < rows.length ? picked : 0
      const row = rows[index]
      const offset = Math.floor(index/55)*55
      const hits = q => new Set([...(q.hits ?? []), ...(q.injected ?? []), ...(q.notInjected ?? [])].map(e => e.id)).size
      const state = q => q.answerCoverage === 'covered' ? 'match' : hits(q) ? 'check' : 'none'
      const verified = rows.filter(q => q.injected?.some(item => item.verified === true)).length
      const sent = ['requested','completed','unknown'].includes(report.providerState)
      const prior = usage?.at > (report.contextUsage?.at ?? report.at)
      const warning = ['failed','unknown','partial','budget-exhausted'].includes(report.completionState)
      const counts = { match: 0, check: 0, none: 0 }
      for (const q of rows) counts[state(q)]++
      return h('div', { className: 'dsh-memory-insight' },
        prior ? h('span',{className:'dsh-memory-muted'},t('ins.earlier')) : null,
        h('div', { className: 'dsh-memory-pair dsh-memory-muted' },
          h('span', null, Number.isFinite(report.at) ? formatTime(report.at,locale) : null,
            report.actionCount ? ' · ' + t('ins.actions',{ count: report.actionCount }) : ''),
          h('span', null, t('ins.omit',{ count: report.budgetOmitted?.length ?? 0 }), ' · ',
            t(sent ? 'ins.sent' : 'ins.noCall'))),
        warning ? h('div', { className: 'dsh-memory-error-text' }, t('recall.' + (report.completionState === 'budget-exhausted' ? 'budget' : report.completionState)),
          report.reason ? ' · ' + report.reason : null) : null,
        report.actionOnly ? h('span', { className:'dsh-memory-muted' }, t('ins.actionOnly')) : null,
        row ? h(React.Fragment, null,
          h('div', { className:'dsh-memory-pair' },
            h('strong', null, t('ins.split', {count: rows.length})),
            h('span', { className: 'dsh-memory-muted' }, t('ins.verified',{count:verified}))),
          h('div', { className: 'dsh-memory-path', 'aria-live': 'polite' },
            h('strong', null, t('ins.step', {count:index+1})), '  ',
            t('ins.hit',{count:hits(row)}), '  ›  ', t('ins.added',{count:row.injected?.length ?? 0}), '  ›  ',
            t('recall.answer.'+(row.answerCoverage ?? 'pending'))),
          h('div', { className: 'dsh-memory-slots' },
            rows.slice(offset,offset+55).map((q,i) => h('button', { type:'button', key:offset+i,
              'data-result':state(q), 'aria-pressed':index === offset+i, title:q.query,
              'aria-label': [t('ins.step',{count:offset+i+1}), t('recall.answer.'+(q.answerCoverage ?? 'pending'))].join(' · '),
              onClick:()=>setPicked(offset+i) },offset+i+1))),
          h('div', { className: 'dsh-memory-legend dsh-memory-muted' }, Object.keys(counts).map(key =>
            h('span',{key},h('i',{'data-result':key}),t('ins.'+key), ' ', counts[key]))),
          h(InsightPages,{offset,size:55,total:rows.length,setOffset:setPicked,t}),
          h('details', { className: 'dsh-memory-brief-sources', key:index },
            h('summary', null, row.query),
            h('p',{className:'dsh-memory-muted'},t(report.budgetOmitted?.includes(row.query) ? 'ins.partial' :
              row.injected?.length ? (row.detail==='project-handoff' ? 'brief.handoff' : 'ins.current') :
                warning ? 'ins.blocked' : hits(row) ? 'ins.notChosen' : 'ins.notMatched')),
            ...(row.injected ?? []).map((item,i) => h('div', {key:i},
              h('blockquote',null,item.text),
              h('div',{className:'dsh-memory-brief-meta'},[item.projectKey ?? (item.scope==='global'?t('library.scope.global'):null),
                item.revision?'v'+item.revision:null,item.verified && item.sourceRefs?.some(ref=>ref.excerpt)?t('ins.proof'):t('recall.recordOnly')].filter(Boolean).join(' · ')),
              (item.sourceRefs??[]).filter(ref=>ref.excerpt).map((ref,key)=>h('details',{key},
                h('summary',null,[t('brief.sources'),ref.sessionId,Number.isFinite(ref.at)?formatTime(ref.at,locale):null].filter(Boolean).join(' · ')),
                h('blockquote',null,ref.excerpt))))),
            ...(row.notInjected??[]).map((item,i)=>h('p',{key:'n'+i,className:'dsh-memory-muted'},
              [t('ins.notChosen'),item.projectKey,item.revision?'v'+item.revision:null,item.sourceRefs?.[0]?.sessionId].filter(Boolean).join(' · '))),
            row.answerExcerpt ? h('p',null,t('recall.answer'),' · ',row.answerExcerpt) : h('span', {className:'dsh-memory-muted'}, t('recall.answer.'+(row.answerCoverage ?? 'pending'))))
        ) : null)
    }

    function ExtractionTimes({ stats, t }) {
      const c = stats.capture ?? {}
      const ms = value => Number.isFinite(value) ? (value < 1000 ? value + ' ms' : (value/1000).toFixed(2) + ' s') : '—'
      const max = Math.max(1,stats.captureTimings?.total?.p95 ?? 0)
      return h('div', {className:'dsh-memory-insight'},
        h('strong',null,t('ins.tasks',{done:c.done??0,skip:c.skipped??0,waiting:(c.pending??0)+(c.running??0),
          review:(c.partial??0)+(c.unknown??0)+(c.failed??0)})),
        h('table',{className:'dsh-memory-latency'},
          h('thead',null,h('tr',null,...['ins.stage','ins.count','ins.p50','ins.p95'].map(key=>h('th',{key},t(key))))),
          h('tbody',null,...['queue','model','parse','apply','total'].map(stage=>{
            const data = stats.captureTimings?.[stage]
            return h('tr',{key:stage},h('th',{scope:'row'},t('ins.'+stage)), h('td',null,data?.count ?? '—'),
              h('td',null,ms(data?.p50)),h('td',null,ms(data?.p95),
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
      const choose = (key,label,groups,prefix) => h(SettingRow,{label:t(label)},()=>h(Select,{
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
          filter.reason==='candidate' ? h('div',null,
            h('div',{className:'dsh-memory-age'},data.ages.map((n,i)=>h('div',{key:i},
              h('span',{className:'dsh-memory-muted'},t('ins.age'+i)),h('strong',null,n),
              h('div',{className:'dsh-memory-tick',style:{width:(100*n/Math.max(...data.ages,1))+'%'}})))),
            data.unknownAge ? h('small',null,t('ins.ageUnknown',{count:data.unknownAge})) : null,
            choose('kind','ins.kind',data.byKind,'kind.'),choose('origin','ins.origin',data.bySource,'ins.')) : null,
          h('span',{className:'dsh-memory-muted'},t('ins.reviewHint')),
          busy ? h('div',{role:'status'},t('list.loading')) : data.total ?
          h('ul',{className:'dsh-memory-history'},data.items.map(r=>h('li',{className:'dsh-memory-history-item',key:r.id},
            h('div',{className:'dsh-memory-brief-meta'},[r.conflictGroup ? t('ins.group',{number:r.conflictGroup}) : null,
              r.projectKey??t('library.scope.global'),r.topic,t('kind.'+r.kind),t('ins.'+r.origin),
              t('status.'+r.status),formatTime(r.updatedAt,locale)].filter(Boolean).join(' · ')),
            h('p',{className:'dsh-memory-history-content'},r.content),
            r.original ? h('details',{className:'dsh-memory-brief-sources'},h('summary',null,t('brief.sources')),
              h('blockquote',null,r.original.excerpt), h('span',{className:'dsh-memory-muted'},r.original.sessionId))
              : h('span',{className:'dsh-memory-muted'},t('recall.recordOnly')),
            deferred.includes(r.id) ? h('div',{className:'dsh-memory-pair'},t('ins.deferred'),action('ins.undo',()=>setDeferred(deferred.filter(id=>id!==r.id)))) :
            h('div',{className:'dsh-memory-pager-actions',style:{flexWrap:'wrap'}},
              filter.reason==='conflict' && members(r).length>1 ?
                h('button',{type:'button',className:'dsh-memory-button',disabled:busy,onClick:()=>change(r,'adopt')},
                  t('ins.confirmChoice',{count:members(r).length-1})) :
                r.status==='candidate' && !(r.validTo && r.validTo<=Date.now()) ?
                  action('ins.new',()=>change(r,'approve')):null,
              sessionId && projectKey && !running && r.origin==='user' && (r.scope==='global'||r.projectKey===projectKey) &&
                !(r.validTo && r.validTo<=Date.now()) ? action('ins.one',()=>change(r,'once')) : null,
              action('ins.later',()=>setDeferred([...deferred,r.id])),
              action('ins.historyOnly',()=>change(r,'archive')))))) : h('p',{className:'dsh-memory-muted'},t('ins.clean')),
          h(InsightPages,{offset:data.offset,size:12,total:data.total,setOffset:offset=>{if(!busy)setFilter({...filter,offset})},t}))
          : busy ? h('span',{role:'status'},t('list.loading')) : null)
    }

    function MemoryStatus({ call, sessionId, stats, sample, refresh, running, t, locale, onSaved }) {
      const [section,setSection] = React.useState('receipt')
      const [saving,setSaving] = React.useState(false)
      const [error,setError] = React.useState('')
      const policy=sample?.policy
      const toggle = async key=>{
        setSaving(true);setError('')
        try { await call('sessionMemory',{sessionId,[key]:!policy[key]}); await refresh() }
        catch(e){setError(messageOf(e))}
        finally{setSaving(false)}
      }
      const report = sample?.report
      return h('section',{className:'dsh-memory-insight'},
        h(InsightTabs,{items:['receipt','review','times','controls'].map(key=>[key,t('ins.'+key)]),value:section,change:setSection}),
        section==='receipt' ? policy?.read===false ? h('span',{className:'dsh-memory-muted'},t('ins.off')) :
          report ? h(ReceiptMap,{key:report.at,report,usage:sample?.usage,t,locale}) : h('span',{className:'dsh-memory-muted'},t('recall.empty')) : null,
        section==='receipt' && policy?.read!==false && sample?.usage?.nativeInstructions?.length ?
          h('p',{className:'dsh-memory-muted'},t('ins.native'),' · ',sample.usage.nativeInstructions.join(' · ')) : null,
        section==='receipt' && policy?.read!==false && sample?.usage?.appliedRules?.length ?
          h('p',{className:'dsh-memory-muted'},t('ins.inherited'),' · ',
            sample.usage.appliedRules.map(rule=>t('brief.'+rule.mode)+' v'+rule.revision).join(' · ')) : null,
        section==='review' ? h(ReviewList,{call,t,locale,onSaved,sessionId,projectKey:stats?.currentProjectKey,running}) : null,
        section==='times' ? h(ExtractionTimes,{stats,t}) : null,
        section==='controls' ? !policy || policy.unavailable ? h('span',{className:'dsh-memory-muted'},t('ins.noSession')) :
          h('div',null,
            ['read','write'].map(key=>h(SettingRow,{key,label:t('ins.'+key),hint:t('ins.'+key+'Hint')},description=>
              h('button',{type:'button',className:'dsh-memory-switch',role:'switch','aria-checked':policy[key],
                'aria-label':t('ins.'+key),'aria-describedby':description,disabled:saving||running===true,
                onClick:()=>toggle(key)},h('span',{className:'dsh-memory-switch-knob'})))),
            h('p',{className:'dsh-memory-muted'},t(running?'ins.running':'ins.scope')),
            error?h('p',{role:'alert',className:'dsh-memory-error-text'},error):null) : null)
    }
