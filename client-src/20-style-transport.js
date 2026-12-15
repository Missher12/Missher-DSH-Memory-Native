    const CSS = `
    .dsh-memory-root {
      --sz-16:16px; --sz-24:24px; --sz-32:32px; --sz-40:40px;
      --sp-0:0px; --sp-4:4px; --sp-8:8px; --sp-12:12px; --sp-16:16px; --sp-24:24px; --sp-32:32px;
      --r-group:16px; --r-group-row:max(0px,calc(var(--r-group) - var(--sp-4)));
      --r-seg:16px; --r-seg-inner:max(0px,calc(var(--r-seg) - var(--sp-4)));
      --thumb-hairline:light-dark(color-mix(in srgb,var(--memory-text) 4.5%,transparent),color-mix(in srgb,var(--memory-text) 8%,transparent));
      --r-ctl:8px; --r-ctl-inner:max(0px,calc(var(--r-ctl) - var(--sp-4)));
      --memory-caption:var(--dsw-alias-label-tertiary,var(--dsw-alias-label-secondary));
      --memory-text:var(--dsw-alias-label-primary); --memory-muted:var(--dsw-alias-label-secondary);
      --memory-fill:var(--dsw-alias-bg-layer-1); --memory-track:var(--dsw-alias-bg-module-platform);
      --memory-rule:var(--dsw-alias-border-l1,var(--dsw-alias-border-l2)); --memory-line:var(--dsw-alias-border-l2);
      --memory-hover:var(--dsw-alias-interactive-bg-hover); --memory-danger:var(--dsw-alias-state-error-primary);
      --memory-accent:var(--dsw-alias-label-primary); --ico-first-label:calc((24px - var(--sz-16)) / 2);
      container-type:inline-size; width:100%; color:var(--memory-text); font:inherit;
      font-size:13px; line-height:20px; font-variant-numeric:tabular-nums; overflow-wrap:anywhere;
    }
    .dsh-memory-root, .dsh-memory-root * {box-sizing:border-box;min-width:0}
    /* The host applies a superellipse to all descendants, including round swatches. */
    .dsh-memory-root *,.dsh-memory-root *::before,.dsh-memory-root *::after {corner-shape:round}
    .dsh-memory-root :is(h2,h3,h4,p,ul,ol,dl,dd,dt,pre,blockquote,fieldset) {margin:0;padding:0;list-style:none}
    .dsh-memory-root fieldset {min-width:0}
    .dsh-memory-root fieldset:not(.dm-editor) {border:0}
    .dsh-memory-root :is(button,input,textarea) {font:inherit;color:inherit;max-width:100%}
    .dsh-memory-root button {appearance:none;background:transparent;border:0;cursor:pointer;padding:0;text-align:center}
    .dsh-memory-root button:disabled {cursor:default;opacity:.45}
    .dsh-memory-root :is(button,input,textarea,a):focus-visible, .dm-custom:focus-within, .dm-step:focus-within {
      outline:2px solid var(--dsw-alias-link);outline-offset:2px;
    }
    .dsh-memory-root :is(pre,blockquote), .dsh-memory-content,.dsh-memory-history-content {white-space:pre-wrap;overflow-wrap:anywhere;font:inherit}
    .dsh-memory-root blockquote {padding-inline-start:var(--sp-12);border-left:2px solid var(--memory-line);color:var(--memory-muted)}
    .dsh-memory-root,.dm-page,.dsh-memory-activity-view,.dsh-memory-settings {display:flex;flex-direction:column;gap:var(--sp-24)}
    .dsh-memory-activity-overview,.dsh-memory-insight,.dsh-memory-brief,.dsh-memory-profile,.dsh-memory-library,
    .dsh-memory-receipt-body,.dsh-memory-trends-body,.dsh-memory-form,.dsh-memory-row-controls {
      display:flex;flex-direction:column;gap:var(--sp-16)
    }
    .dsh-memory-page-top {display:flex;flex-direction:column;gap:var(--sp-16);margin-bottom:calc(-1 * var(--sp-8))}
    .dsh-memory-header {display:flex;align-items:center;gap:var(--sp-12);min-height:var(--sz-32)}
    .dm-health {
      display:inline-flex;align-items:center;gap:var(--sp-8);height:var(--sz-24);padding-inline:var(--sp-8);
      border-radius:999px;border:1px solid var(--memory-rule);color:var(--memory-muted);
      background:color-mix(in srgb,var(--memory-track) 45%,var(--memory-fill));font-size:12px;font-weight:500;line-height:16px
    }
    .dm-health::before {content:'';width:var(--sp-8);height:var(--sp-8);border-radius:50%;background:var(--dsw-alias-state-warn-primary,var(--memory-muted))}
    .dm-health[data-status=ok]::before {background:var(--dsw-alias-state-success-primary,var(--memory-muted))}
    .dm-health[data-status=unavailable]::before {background:var(--memory-danger)}
    .dm-page {gap:var(--sp-16);scroll-margin-top:var(--sp-16)}
    /* Flatten just the active path. The host remains the only scroll owner. */
    :is(.dsh-memory-root,.dsh-memory-root *):has(.dm-page) > :not(.dm-page):not(:has(.dm-page)) {display:none!important}
    .dsh-memory-root *:has(.dm-page) {display:contents!important}
    .dsh-memory-root [hidden],.dsh-memory-root [data-inactive=true],.dsh-memory-file-input {display:none!important}
    .dsh-memory-root h2 {font-size:20px;line-height:32px;font-weight:600;letter-spacing:-.02em}
    .dsh-memory-root :is(h3,h4),.dm-page-label {font-size:13px;line-height:20px;font-weight:600;color:var(--memory-muted)}
    .dsh-memory-root :is(.dsh-memory-settings-group-title,.dsh-memory-activity-operations h3) {
      margin-bottom:var(--sp-8);min-height:var(--sz-24);display:flex;align-items:center
    }
    .dsh-memory-root :is(.dsh-memory-muted,.dsh-memory-help,.dsh-memory-row-meta,.dsh-memory-brief-meta,.dsh-memory-library-file,
    .dsh-memory-settings-state,.dsh-memory-empty-body,.dsh-memory-profile-meta,.dsh-memory-list-total,.dsh-memory-inspect,.dm-progress) {
      color:var(--memory-caption);font-size:12px;line-height:16px
    }
    .dsh-memory-root :is(.dsh-memory-error-text,.dsh-memory-error,.dsh-memory-field-error,.dsh-memory-library-conflict,[role=alert]) {color:var(--memory-danger)}
    .dsh-memory-activity-warning {color:var(--dsw-alias-state-warn-primary)}
    .dsh-memory-root :is(.dm-back,.dm-link) {
      display:flex;align-items:flex-start;gap:var(--sp-8);width:100%;text-align:left;
      font-size:14px;font-weight:500;line-height:24px;padding:var(--sp-8) 0;
    }
    .dsh-memory-root .dm-back {width:fit-content;padding:var(--sp-4) var(--sp-8) var(--sp-4) 0;color:var(--memory-muted);font-size:13px}
    .dm-link > :first-child {flex:1;overflow-wrap:anywhere}
    .dm-chev {width:var(--sz-16);height:var(--sz-16);display:block;margin-top:var(--ico-first-label);flex:none;color:var(--memory-caption)}
    .dm-group,.dm-choices,.dsh-memory-root fieldset.dm-editor {
      border:1px solid var(--memory-rule);border-radius:var(--r-group);padding:var(--sp-4);
      background:color-mix(in srgb,var(--memory-track) 45%,var(--memory-fill))
    }
    .dm-group > *, .dm-choices > button {position:relative}
    .dm-group > .dsh-memory-settings-row,.dm-choices > button,.dm-group .dsh-memory-activity-line:not(.dm-link > *) {min-height:calc(var(--sz-32) + var(--sp-16))}
    .dm-group > :is(.dm-link,.dsh-memory-disclosure) {min-height:calc(var(--sz-32) + var(--sp-16))}
    .dsh-memory-root .dm-group .dm-link {min-height:calc(var(--sz-32) + var(--sp-16));padding-block:var(--sp-12)}
    .dsh-memory-root .dm-group .dsh-memory-activity-line:not(.dm-link > *) {padding-block:var(--sp-12)}
    .dm-group .dsh-memory-settings-control {min-height:var(--sz-32);max-width:min(304px,55%)}
    .dm-group .dm-link:hover::before,.dm-group .dm-link:hover + .dm-link::before {opacity:0}
    .dm-group .dm-link:focus-visible {outline-offset:-2px}
    .dm-group > * + *::before,.dm-choices > button + button::before {content:'';position:absolute;top:0;left:var(--sp-12);right:var(--sp-12);height:1px;background:var(--memory-rule)}
    .dsh-memory-root .dm-group .dm-link,.dm-group .dsh-memory-activity-line:not(.dm-link > *) {
      padding-inline:var(--sp-12);border-radius:var(--r-group-row)
    }
    .dm-group > .dsh-memory-settings-row,.dm-group > p,.dm-choices > button,.dm-editor .dsh-memory-form {
      border-radius:var(--r-group-row);padding:var(--sp-8) var(--sp-12)
    }
    .dm-group .dm-link:hover,.dm-choices button:hover,.dm-chips button:hover,.dsh-memory-root .dsh-memory-library-open:hover {background:var(--memory-hover)}
    .dm-shortcuts {display:flex;flex-wrap:wrap}
    .dm-shortcuts > .dm-link {flex:1 1 112px;padding-inline:var(--sp-12)}
    .dm-shortcuts > .dm-link + .dm-link::before {inset:var(--sp-8) auto var(--sp-8) 0;width:1px;height:auto}
    @container (max-width:368px) {
      .dm-shortcuts {display:block}
      .dm-shortcuts > .dm-link + .dm-link::before {inset:0 var(--sp-12) auto;width:auto;height:1px}
    }
    .dm-choices button {display:block;width:100%;text-align:left;line-height:24px}
    .dm-choice-link {width:100%;max-width:100%}
    .dsh-memory-root .dm-choice-link > .dm-link {font-size:13px;color:var(--memory-muted);text-align:right;padding:var(--sp-4) 0}
    .dm-choice-link .dm-link span:first-child {white-space:nowrap;text-overflow:ellipsis;overflow:hidden}
    .dsh-memory-root .dsh-memory-settings-control .dm-seg > button {padding-inline:var(--sp-4)}
    .dsh-memory-settings-control:has(.dm-seg) {max-width:70%}
    .dm-seg,.dm-step {display:inline-flex;align-items:center;align-self:flex-start;gap:var(--sp-4);padding:var(--sp-4);
      border-radius:var(--r-seg);background:var(--memory-track);height:var(--sz-32);max-width:100%;flex:none}
    .dsh-memory-root .dm-seg > button,.dm-custom,.dsh-memory-root .dm-step button {
      display:inline-flex;align-items:center;justify-content:center;white-space:nowrap;
      height:var(--sz-24);border-radius:var(--r-seg-inner);border:1px solid transparent;background:transparent;
      padding:0 var(--sp-12);color:var(--memory-muted);font-size:13px;line-height:20px;font-weight:400}
    .dsh-memory-root .dm-seg > :is([aria-selected=true],[aria-checked=true],[data-selected=true]),.dsh-memory-root .dm-step button:hover {
      background:var(--memory-fill);border-color:var(--thumb-hairline);color:var(--memory-text);font-weight:500}
    .dsh-memory-root .dm-seg button:hover,.dsh-memory-root .dm-color-trigger:hover,.dm-custom:hover {color:var(--memory-text)}
    .dm-color {display:flex;align-items:center;flex:none}
    .dsh-memory-root .dm-color-trigger {display:inline-flex;align-items:center;justify-content:center;gap:var(--sp-8);
      height:var(--sz-24);border-radius:var(--r-seg-inner);padding-inline:var(--sp-8);font-size:12px;line-height:16px;color:var(--memory-caption)}
    .dm-bars {display:inline-flex;gap:2px}
    .dm-bars i {width:3px;height:var(--sp-12);border-radius:2px;background:var(--dsh-memory-particle-color)}
    .dm-bars i:first-child {opacity:.28}
    .dm-bars i:nth-child(2) {opacity:.62}
    .dsh-memory-root .dm-seg.dm-palette > button,.dm-custom,.dsh-memory-root .dm-step button {
      position:relative;padding:0;width:var(--sz-24);flex:none;cursor:pointer}
    .dm-palette i {display:block;width:var(--sp-12);height:var(--sp-12);border-radius:50%}
    .dm-divider {width:1px;flex:none;height:var(--sp-12);background:var(--memory-line)}
    .dm-custom input {position:absolute;inset:0;width:100%;height:100%;opacity:0;cursor:pointer}
    .dsh-memory-root .dm-step button {border-radius:var(--r-ctl-inner)}
    .dm-step {display:inline-grid;border-radius:var(--r-ctl);grid-template-columns:var(--sz-24) minmax(72px,1fr) var(--sz-24);
      width:168px;gap:var(--sp-4);outline:1px solid var(--memory-rule);outline-offset:-1px}
    .dm-step > span {display:flex;position:relative;right:.25px;align-items:center;justify-content:center;gap:var(--sp-4);color:var(--memory-muted);font-size:12px;white-space:nowrap}
    /* Align ink rather than font boxes. Keep corrections on whole device pixels. */
    .dm-step-unit {transform:translateY(1px)}
    @media (min-resolution:2dppx) {
      .dm-step input {transform:translateY(-.5px)}
      .dm-step-unit {transform:none}
      .dm-step-unit[lang=en] {transform:translateY(.5px)}
    }
    .dm-step input {border:0;background:none;outline:none!important;text-align:center;padding:0;font-size:13px;color:var(--memory-text);font-variant-numeric:tabular-nums}
    .dm-chips,.dsh-memory-kind-tabs,.dsh-memory-pair,.dsh-memory-settings-buttons,.dsh-memory-modal-actions,.dsh-memory-bulk,
    .dsh-memory-bulk-actions,.dsh-memory-danger-actions,.dsh-memory-row-actions,.dsh-memory-section-head,.dsh-memory-activity-head,
    .dsh-memory-health-issue,.dsh-memory-detail-actions,.dsh-memory-row-head,.dsh-memory-settings-foot,.dsh-memory-pager,.dsh-memory-pager-actions,
    .dsh-memory-search-row,.dsh-memory-list-head,.dsh-memory-tags,.dsh-memory-brief-tools,.dsh-memory-history-head,.dsh-memory-history-foot,
    .dsh-memory-activity-title,.dsh-memory-page-size,.dsh-memory-row-meta,.dsh-memory-brief-meta,.dsh-memory-receipt-tools,.dsh-memory-context-usage-head,
    .dsh-memory-trend-head,.dsh-memory-row-danger {display:flex;gap:var(--sp-8);align-items:center;flex-wrap:wrap}
    .dsh-memory-pair,.dsh-memory-section-head,.dsh-memory-activity-head,.dsh-memory-context-usage-head,.dsh-memory-history-foot,
    .dsh-memory-pager,.dsh-memory-list-head,.dsh-memory-trend-head {justify-content:space-between}
    .dsh-memory-root :is(.dsh-memory-button,.dsh-memory-kind-tab,.dm-chips button,.dsh-memory-input,.dsh-memory-settings-input,.dsh-memory-textarea) {
      padding:0 var(--sp-12);min-height:var(--sz-32);border:1px solid var(--memory-rule);border-radius:var(--r-ctl);background:var(--memory-track);
      display:inline-flex;align-items:center;justify-content:center;gap:var(--sp-8);font-size:13px;line-height:20px
    }
    .dsh-memory-root :is(.dsh-memory-kind-tab,.dm-chips button) {border-radius:var(--r-seg);height:var(--sz-32);background:transparent;color:var(--memory-muted);border-color:transparent}
    .dsh-memory-root :is(.dsh-memory-kind-tab,.dm-chips button)[data-active=true],.dsh-memory-root .dm-chips button[aria-checked=true],
    .dsh-memory-root .dsh-memory-button[aria-pressed=true] {font-weight:500;background:var(--memory-track);color:var(--memory-text);border-color:transparent}
    .dsh-memory-root .dsh-memory-button:hover:not(:disabled),.dsh-memory-root .dsh-memory-kind-tab:hover {background:var(--memory-hover)}
    .dsh-memory-root :is(.dsh-memory-button-primary,button[data-primary=true]) {background:var(--dsw-alias-brand-primary);color:var(--dsw-alias-label-primary-foreground)}
    .dsh-memory-root :is(.dsh-memory-button-primary,button[data-primary=true]):hover:not(:disabled) {background:var(--dsw-alias-brand-primary);opacity:.85}
    .dsh-memory-root button[data-danger=true] {color:var(--memory-danger);border-color:color-mix(in srgb,var(--memory-danger) 32%,transparent);background:transparent}
    .dsh-memory-root :is(.dsh-memory-input,.dsh-memory-settings-input,.dsh-memory-textarea) {width:100%;text-align:center;color:var(--memory-text)}
    .dsh-memory-root .dsh-memory-textarea {display:block;resize:none;overflow:hidden;text-align:start;padding:var(--sp-8);white-space:pre-wrap}
    .dsh-memory-root input[aria-invalid=true] {border-color:var(--memory-danger)}
    .dsh-memory-root input[type=search]::-webkit-search-cancel-button {display:none}
    .dsh-memory-search {flex:1 1 160px;position:relative}
    .dsh-memory-search input {padding:0 var(--sp-32)!important}
    .dsh-memory-search-icon {position:absolute;left:var(--sp-12);top:var(--sp-8);width:var(--sz-16);height:var(--sz-16);color:var(--memory-muted);pointer-events:none}
    .dsh-memory-root .dm-search-clear {position:absolute;inset:var(--sp-4) var(--sp-4) auto auto;width:var(--sz-24);height:var(--sz-24);
      color:var(--memory-muted);border-radius:var(--r-ctl-inner);font-size:16px;line-height:24px}
    .dm-search-clear:hover {background:var(--memory-hover)}
    .dsh-memory-activity-totals {display:grid;grid-auto-columns:minmax(0,1fr);grid-auto-flow:column;gap:var(--sp-16);padding-bottom:var(--sp-16)!important;border-bottom:1px solid var(--memory-rule)}
    .dsh-memory-activity-totals > div {position:relative;display:flex;text-align:start;flex-direction:column-reverse;gap:var(--sp-4)}
    .dsh-memory-activity-totals > div + div {padding-left:var(--sp-16)}
    .dsh-memory-activity-totals > div + div::before {content:'';position:absolute;inset:var(--sp-4) auto var(--sp-4) 0;width:1px;background:var(--memory-rule)}
    .dsh-memory-activity-totals dt {font-size:12px;line-height:16px;color:var(--memory-caption);white-space:nowrap}
    .dsh-memory-activity-totals dd {letter-spacing:-.02em;font-size:24px;line-height:32px;font-weight:600;white-space:nowrap;font-variant-numeric:tabular-nums}
    .dsh-memory-root :is(.dsh-memory-toolbar,.dsh-memory-filter-details,.dsh-memory-scope,.dsh-memory-activity,.dsh-memory-history-item,.dsh-memory-activity-details,
    .dsh-memory-brief-section,.dsh-memory-empty,.dsh-memory-profile-item,.dsh-memory-summary-copy,.dsh-memory-brief-sources,.dsh-memory-library-description,.dsh-memory-context-usage) {
      display:flex;flex-direction:column;gap:var(--sp-8)
    }
    .dsh-memory-context-usage-track,.dsh-memory-tick {height:4px;background:var(--memory-line);border-radius:2px}
    .dsh-memory-context-usage-track > span {display:block;height:100%;background:var(--memory-accent)}
    .dsh-memory-activity-line,.dsh-memory-disclosure-head,.dsh-memory-profile-line {
      display:flex;align-items:flex-start;justify-content:space-between;gap:var(--sp-8);line-height:24px
    }
    .dsh-memory-activity-line > .dsh-memory-muted,.dsh-memory-disclosure-head > .dsh-memory-muted,.dsh-memory-disclosure-head > .dsh-memory-inspect {line-height:24px;text-align:right}
    .dsh-memory-activity-line > :first-child {flex:none}
    .dsh-memory-activity-line > :last-child {max-width:60%}
    .dsh-memory-query-text {flex:1}
    .dsh-memory-query-id {color:var(--memory-muted)}
    .dm-operations {order:5}
    .dm-recall-line,.dm-heat-caption,.dm-legend {display:flex;gap:var(--sp-8);align-items:center;flex-wrap:wrap}
    .dm-recall-line > .dsh-memory-muted {font-weight:400}
    .dm-heat-caption {align-items:baseline;justify-content:space-between}
    .dm-heat-caption > :first-child {flex:1 1 168px}
    .dm-legend {font-size:12px;line-height:16px;color:var(--memory-caption);gap:var(--sp-4)}
    .dm-legend i {width:var(--sp-8);height:var(--sp-8)}
    .dsh-memory-root .dsh-memory-activity-title {display:block;flex:none;white-space:nowrap;color:var(--memory-text);font-size:14px;line-height:24px;font-weight:600}
    .dsh-memory-activity-head {height:var(--sz-32);flex-wrap:nowrap;justify-content:flex-start}
    .dsh-memory-activity-head .dm-period {margin-left:auto;align-self:center}
    .dsh-memory-root .dsh-memory-activity-head[data-wide-labels=true] .dm-period button {padding-inline:var(--sp-8)}
    @container (max-width:620px) {
      .dsh-memory-activity-head[data-wide-labels=true]:has(.dm-palette) .dm-period {display:none}
    }
    @container (max-width:488px) {
      .dsh-memory-activity-head:has(.dm-palette) .dm-period {display:none}
    }
    @container (max-width:452px) {
      .dsh-memory-activity-head[data-wide-labels=true] {display:grid;grid-template-columns:max-content 1fr;grid-template-rows:repeat(2,var(--sz-32));height:auto}
      .dsh-memory-activity-head[data-wide-labels=true] .dm-period {grid-column:1/-1;margin-left:0;width:fit-content}
      .dsh-memory-activity-head[data-wide-labels=true]:has(.dm-palette) .dm-color {grid-column:1/-1;grid-row:2}
    }
    @container (max-width:328px) {
      .dsh-memory-activity-head .dm-palette {gap:0}
      .dsh-memory-root .dm-seg.dm-period > button {padding-inline:var(--sp-4)}
      .dsh-memory-root .dm-color-trigger {padding-inline:var(--sp-4)}
    }
    .dsh-memory-root .dsh-memory-activity-line > .dsh-memory-muted {color:var(--memory-muted);font-weight:400}
    .dsh-memory-activity-label {font-size:14px;font-weight:500}
    .dsh-memory-activity-line > :only-child {max-width:none}
    .dm-review-filters {display:grid;gap:var(--sp-8)}
    .dsh-memory-age {margin-bottom:var(--sp-8)}
    .dsh-memory-root .dsh-memory-field:has(> .dm-chips) .dsh-memory-field-label,.dm-filter-label {
      color:var(--memory-caption);font-size:12px;font-weight:500;line-height:24px;min-width:var(--sz-32)
    }
    .dsh-memory-field:has(> .dm-chips) .dsh-memory-field-copy {min-width:var(--sz-32)}
    .dsh-memory-kind-tabs {display:grid;grid-template-columns:var(--sz-32) minmax(0,1fr);align-items:start}
    .dm-filter-label {padding-top:var(--sp-4)}
    .dsh-memory-kind-count {font-size:12px;font-weight:400;color:var(--memory-caption)}
    .dsh-memory-root .dsh-memory-kind-tab,.dsh-memory-root .dm-chips > button {padding-inline:var(--sp-8);gap:var(--sp-4)}
    .dsh-memory-root .dsh-memory-row-foot > .dm-link {padding:var(--sp-4) 0}
    .dm-danger-icon {display:grid;place-items:center;flex:none;width:var(--sz-32);height:var(--sz-32);margin-left:var(--sp-8);
      color:var(--memory-danger);background:color-mix(in srgb,var(--memory-danger) 8%,transparent);border-radius:var(--r-ctl)}
    .dsh-memory-row-danger > :last-child {margin-right:var(--sp-8)}
    .dsh-memory-root .dsh-memory-row-danger > * {margin-block:var(--sp-8)}
    .dsh-memory-age {display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:var(--sp-8)}
    .dsh-memory-age strong {display:block}
    .dsh-memory-latency {border-collapse:collapse;width:100%;font-size:12px;table-layout:fixed}
    .dsh-memory-latency :is(td,th) {border-bottom:1px solid var(--memory-rule);padding:var(--sp-8) 0;text-align:left}
    .dsh-memory-heatmap-stage { position: relative; margin-top: var(--sp-4); min-width: 0; }
    .dsh-memory-heatmap, .dsh-memory-heat-months {
      display: grid; grid-template-columns: repeat(53, minmax(0, 1fr)); gap: var(--sp-4);
    }
    .dsh-memory-heatmap { grid-template-rows: repeat(7, minmax(0, 1fr)); grid-auto-flow: column; }
    .dsh-memory-heat-cell {
      width: 100%; min-width: 0; aspect-ratio: 1; border-radius: 2px;
      background: var(--memory-track);
    }
    .dsh-memory-heat-cell[data-future="true"] { opacity: .35; }
    .dsh-memory-heat-cell[data-level="1"] { background: color-mix(in srgb, var(--dsh-memory-particle-color) 20%, var(--memory-fill)); }
    .dsh-memory-heat-cell[data-level="2"] { background: color-mix(in srgb, var(--dsh-memory-particle-color) 44%, var(--memory-fill)); }
    .dsh-memory-heat-cell[data-level="3"] { background: color-mix(in srgb, var(--dsh-memory-particle-color) 72%, var(--memory-fill)); }
    .dsh-memory-heat-cell[data-level="4"] { background: var(--dsh-memory-particle-color); }
    .dsh-memory-heat-months { color: var(--memory-caption); font-size: 12px; line-height: 16px; }
    .dsh-memory-heat-months > span { white-space: nowrap; justify-self: center; }
    @container (max-width:559px) { .dsh-memory-heat-months > span:nth-child(even) {display:none} }
    .dsh-memory-trend { display: grid; gap: var(--sp-8); min-width: 0; padding-top: var(--sp-12); border-top: 1px solid var(--memory-rule); }
    .dsh-memory-trend-total { color: var(--memory-text); }
    .dsh-memory-trend-chart {
      display: grid; grid-template-columns: repeat(7, minmax(0, 1fr)); gap: var(--sp-8); height: 80px; min-width: 0;
    }
    .dsh-memory-trend-col { display: flex; flex-direction: column; align-items: center; gap: 4px; min-width: 0; }
    .dsh-memory-trend-bars {
      display: flex; flex: 1; align-items: flex-end; justify-content: center; gap: var(--sp-4); width: 100%;
      min-height: 0; border-bottom: 1px solid var(--memory-rule);
    }
    .dsh-memory-trend-bar { flex: 1; max-width: 12px; border-radius: 3px 3px 0 0; background: var(--memory-accent); }
    .dsh-memory-trend-bar[data-kind="extract"], .dsh-memory-trend-legend i[data-kind="extract"] { opacity: .48; }
    .dsh-memory-trend-date { color: var(--memory-muted); font-size: 12px; font-variant-numeric: tabular-nums; white-space: nowrap; }
    .dsh-memory-trend-empty, .dsh-memory-trend-note { margin: 0; color: var(--memory-muted); font-size: 12px; }
    .dsh-memory-trend-legend, .dsh-memory-trend-facts {
      display: flex; flex-wrap: wrap; align-items: center; gap: 4px 16px;
      color: var(--memory-muted); font-size: 12px; font-variant-numeric: tabular-nums;
    }
    .dsh-memory-trend-legend span { display: flex; align-items: center; gap: 4px; }
    .dsh-memory-trend-legend i { width: 8px; height: 8px; border-radius: 2px; background: var(--memory-accent); }
    .dsh-memory-row,.dsh-memory-history-item,.dsh-memory-queries > li,.dsh-memory-profile-item,.dsh-memory-library-open {
      border-bottom:1px solid var(--memory-rule);padding:var(--sp-12) 0
    }
    .dsh-memory-row {display:flex;flex-direction:column;gap:var(--sp-4)}
    .dsh-memory-row-head {align-items:flex-start;line-height:24px}
    .dsh-memory-row-select,.dsh-memory-check {display:flex;align-items:flex-start;gap:var(--sp-8);line-height:24px}
    .dsh-memory-check input,.dsh-memory-select-box {margin:var(--ico-first-label) 0 0;width:var(--sz-16);height:var(--sz-16);accent-color:var(--memory-text)}
    .dsh-memory-status-pill,.dsh-memory-pin,.dsh-memory-tag {display:inline-block;line-height:24px;background:var(--memory-track);border-radius:var(--r-seg-inner);font-size:12px;padding-inline:var(--sp-8)}
    .dsh-memory-content {font-size:14px;line-height:24px}
    .dsh-memory-row-meta {align-items:baseline;gap:var(--sp-4) var(--sp-8);padding-top:var(--sp-4)}
    .dsh-memory-row-danger {margin-top:var(--sp-16)}
    .dsh-memory-row-danger strong {flex:1;font-weight:500}
    .dsh-memory-row-danger > *::before {display:none}
    .dsh-memory-bulk-actions .dsh-memory-danger-actions {border-left:1px solid var(--memory-rule);padding-left:var(--sp-8)}
    .dsh-memory-list-context,.dsh-memory-search-row {min-height:var(--sz-32)}
    .dsh-memory-brief-tools > * {flex:1 1 100%}
    .dsh-memory-root .dsh-memory-library-open {display:flex;justify-content:space-between;width:100%;gap:var(--sp-8);text-align:left;padding-block:var(--sp-12)}
    .dsh-memory-library-edit {flex:none}
    .dsh-memory-diff-del {text-decoration:line-through;display:block}
    .dsh-memory-settings-row,.dsh-memory-field {display:flex;align-items:center;justify-content:space-between;gap:var(--sp-16);min-height:var(--sz-32)}
    .dsh-memory-settings-label,.dsh-memory-field-label {font-weight:500;font-size:14px;line-height:24px}
    .dsh-memory-settings-copy,.dsh-memory-field-copy {display:flex;flex-direction:column;gap:var(--sp-4);flex:1}
    .dsh-memory-settings-control {display:flex;align-items:center;justify-content:flex-end;gap:var(--sp-8);flex-wrap:wrap;max-width:55%}
    .dsh-memory-settings-control:has(input[type=text]:not(.dm-step input)) {width:52%}
    .dsh-memory-settings-control button {flex:none}
    .dsh-memory-root .dsh-memory-switch {flex:none;width:var(--sz-40);height:var(--sz-24);padding:var(--sp-4);border-radius:var(--r-seg-inner);background:var(--dsw-alias-border-l4,var(--memory-muted))}
    .dsh-memory-switch-knob {display:block;width:var(--sz-16);height:var(--sz-16);background:var(--memory-fill);border-radius:var(--r-ctl)}
    .dsh-memory-root .dsh-memory-switch[aria-checked=true] {background:var(--dsw-alias-brand-primary)}
    .dsh-memory-switch[aria-checked=true] .dsh-memory-switch-knob {transform:translateX(var(--sz-16))}
    .dsh-memory-field:not(.dsh-memory-field-wide) > :last-child {max-width:70%;align-self:center}
    .dsh-memory-field:has(> .dm-chips) {justify-content:flex-start;align-items:flex-start;gap:var(--sp-8)}
    .dsh-memory-field:has(> .dm-chips) .dsh-memory-field-copy {flex:none;padding-top:var(--sp-4)}
    .dsh-memory-field:has(> .dm-chips) > .dm-chips {max-width:none;flex:1}
    .dsh-memory-field-wide {flex-direction:column;align-items:stretch;gap:var(--sp-4)}
    .dsh-memory-field .dm-seg {margin-left:auto}
    .dsh-memory-settings-foot,.dsh-memory-modal-actions {justify-content:flex-end;padding-top:var(--sp-16);border-top:1px solid var(--memory-rule)}
    .dsh-memory-settings-foot > :first-child {margin-right:auto;flex:1}
    .dsh-memory-settings-buttons {justify-content:flex-end}
    .dsh-memory-settings-input:not(:focus) {text-overflow:ellipsis}
    .dsh-memory-row-meta,.dsh-memory-queries .dsh-memory-muted,.dsh-memory-inspect {font-size:12px}
    .dsh-memory-inspect {flex:none}
    .dsh-memory-root .dsh-memory-latency {text-align:left}
    .dsh-memory-root .dm-link:hover .dm-chev {color:var(--memory-text)}
    @media (prefers-reduced-motion:no-preference) {
      .dm-palette {animation:dm-palette-reveal .16s ease-out}
      @keyframes dm-palette-reveal {from {clip-path:inset(0 70% 0 0 round var(--r-seg));opacity:.4}}
      .dsh-memory-switch-knob {transition:transform .16s ease}
      .dsh-memory-root button {transition:color .14s ease, background-color .14s ease}
    }
    @container (max-width:439px) {
      .dsh-memory-activity-totals {grid-auto-flow:row;grid-template-columns:repeat(2,minmax(0,1fr))}
      .dsh-memory-activity-totals > div:nth-child(odd) {padding-left:0}
      .dsh-memory-activity-totals > div:nth-child(odd)::before {display:none}
      .dsh-memory-root .dm-seg:not(.dm-palette) > button,.dsh-memory-root :is(.dsh-memory-kind-tab,.dm-chips button,.dsh-memory-button) {padding-inline:var(--sp-8)}
      .dsh-memory-activity-head {column-gap:var(--sp-8)}
      .dsh-memory-settings-control {gap:var(--sp-4)}
      .dsh-memory-settings-foot > :first-child {flex-basis:100%}
      .dm-step {width:136px;max-width:100%}
      .dsh-memory-root :is(.dsh-memory-field,.dsh-memory-settings-row) .dm-seg > button {padding-inline:var(--sp-4)}
      .dsh-memory-field,.dsh-memory-settings-row {gap:var(--sp-8)}
      .dsh-memory-heatmap, .dsh-memory-heat-months {gap:calc(var(--sp-4) / 2)}
      .dsh-memory-latency {font-size:12px}
    }
    `
