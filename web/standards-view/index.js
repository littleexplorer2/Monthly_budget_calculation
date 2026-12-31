/* 预算标准表格和确认状态展示。 */
(function register(registry) {
  'use strict';
  registry.standardsView = Object.freeze({
    dependencies: Object.freeze(["locations","monthly","shared","standards","standardsEditor","state","travel"]),
    create({ locations: locationsModule, monthly: monthlyModule, shared: sharedModule, standards: standardsModule, standardsEditor: standardsEditorModule, state: stateModule, travel: travelModule }, service = {}) {
      const { state } = stateModule;
      const { esc, budgetRowHtml, catLetter } = sharedModule;

      const rowInputHtml = (cat, loc, curr, field, value) => `<input type="number" min="0" step="0.01" inputmode="decimal"
        data-cat="${esc(cat)}" data-loc="${esc(loc)}" data-curr="${esc(curr)}" data-field="${esc(field || '')}" value="${Number(value)}">`;

      const delCustomBtnHtml = (loc) => `<button type="button" class="link danger" data-action="del-custom" data-loc="${esc(loc)}">删除</button>`;

      function findStdCurrency(holder, loc, isDefaults = false) {
        const keys = Object.keys(holder || {});
        const cur = isDefaults ? locationsModule.defaultLocationCurrency(loc) : locationsModule.locationCurrency(loc);
        return !keys.length ? cur : (holder[cur] != null ? cur : keys[0]);
      }

      function varRowsHtml(values, locs, chipFor, customs = [], opts = {}) {
        const isDefaults = !!opts.isDefaults;
        const nameFor = (loc) => (isDefaults ? locationsModule.defaultLocName(loc) : locationsModule.locName(loc));
        const colorFor = (loc) => (isDefaults ? locationsModule.defaultLocColor(loc) : locationsModule.locColor(loc));
        let html = '';
        for (const loc of locs) {
          if (!values.variable?.[loc]) continue;
          const curr = service.findStdCurrency(values.variable[loc], loc, isDefaults), name = nameFor(loc);
          const isNew = !!opts.isNew?.(loc), canDelete = !!opts.deletable?.(loc);
          html += budgetRowHtml({
            color: colorFor(loc), letter: catLetter(name), title: isNew ? `${esc(name)} <span class="muted">新建</span>` : esc(name),
            sub: `${esc(curr)} · 每日`, chip: chipFor('variable', loc, curr, ''),
            inputs: service.rowInputHtml('variable', loc, curr, '', values.variable[loc][curr]) + (canDelete ? service.delCustomBtnHtml(loc) : ''),
          });
        }
        for (const c of customs) {
          const val = values.variable?.[c.key]?.[c.currency];
          if (val == null) continue;
          html += budgetRowHtml({
            color: colorFor(c.key), letter: catLetter(c.name), title: `${esc(c.name)} <span class="muted">新建</span>`,
            sub: `${esc(c.currency)} · 每日`, inputs: service.rowInputHtml('variable', c.key, c.currency, '', val) + service.delCustomBtnHtml(c.key),
          });
        }
        return html || '<p class="empty">暂无定居地点</p>';
      }

      function renderTravelStandardsBlocks({ values, chipFor, customs, locs, emptyText, ruleText, showRule = true, isDefaults = false, deletable = null, isNew = null }) {
        const customTravel = (customs || []).filter((x) => x.category === 'travel');
        const customKeys = new Set(customTravel.map((x) => x.key));
        const all = Object.keys(values.travel || {}).filter((k) => !customKeys.has(k)), explicit = Array.isArray(locs);
        const include = (k) => (explicit ? locs.includes(k) : travelModule.isTravelLocationSelected(k));
        const nameFor = (loc) => (isDefaults ? locationsModule.defaultLocName(loc) : locationsModule.locName(loc));
        const colorFor = (loc) => (isDefaults ? locationsModule.defaultLocColor(loc) : locationsModule.locColor(loc));
        let rows = '';
        for (const loc of (explicit ? locs.filter((l) => all.includes(l)) : all.filter(travelModule.isTravelLocationSelected))) {
          if (!values.travel?.[loc]) continue;
          const curr = service.findStdCurrency(values.travel[loc], loc, isDefaults), sub = values.travel[loc][curr] || { daily: 0, once: 0 }, name = nameFor(loc);
          const showNew = !!isNew?.(loc), canDelete = !!deletable?.(loc);
          rows += budgetRowHtml({
            color: colorFor(loc), letter: catLetter(name), title: showNew ? `${esc(name)} <span class="muted">新建</span>` : esc(name), sub: `${esc(curr)} · 每日 / 单次`,
            chip: chipFor('travel', loc, curr, 'daily') + chipFor('travel', loc, curr, 'once'),
            inputs: `<label class="amt-lab">每日${service.rowInputHtml('travel', loc, curr, 'daily', sub.daily)}</label>
              <label class="amt-lab">单次${service.rowInputHtml('travel', loc, curr, 'once', sub.once)}</label>${canDelete ? service.delCustomBtnHtml(loc) : ''}`,
          });
        }
        for (const c of customTravel.filter((x) => include(x.key))) {
          const sub = values.travel?.[c.key]?.[c.currency];
          if (!sub) continue;
          rows += budgetRowHtml({
            color: colorFor(c.key), letter: catLetter(c.name), title: `${esc(c.name)} <span class="muted">新建</span>`,
            sub: `${esc(c.currency)} · 每日 / 单次`,
            inputs: `<label class="amt-lab">每日${service.rowInputHtml('travel', c.key, c.currency, 'daily', sub.daily)}</label>
              <label class="amt-lab">单次${service.rowInputHtml('travel', c.key, c.currency, 'once', sub.once)}</label>${service.delCustomBtnHtml(c.key)}`,
          });
        }
        rows ||= `<p class="empty">${esc(emptyText || '请先在上方勾选本次包含的旅居地点')}</p>`;
        return `<div class="sheet-head"><h2>旅居预算</h2><button type="button" class="text-btn" data-action="add-std" data-cat="travel">＋ 新建旅居地点</button></div>
          ${showRule ? `<p class="sheet-rule">${esc(ruleText || '每日预算 × 旅游天数 + 单次预算 × 月均汇率。仅显示已勾选地点。')}</p>` : ''}
          <div class="row-list" data-table="travel">${rows}</div>`;
      }

      function renderMonthStandardsPanel() {
        const values = state.standards;
        standardsModule.ensureExtraStandards();
        const customs = locationsModule.activeCustomLocations().filter((c) => c.category === 'variable' && values.variable?.[c.key]?.[c.currency] != null);
        const customKeys = new Set(customs.map((c) => c.key));
        const locs = Object.keys(values.variable || {}).filter((k) => !customKeys.has(k));
        sharedModule.setHtml('#variable-standards-table', varRowsHtml(values, locs, standardsEditorModule.monthDiffChip, customs));
        service.renderFixedStandardsBlock();
        service.renderTravelStandardsBlock();
      }

      function renderFixedStandardsBlock() {
        const colors = { CNY: '#00805f', USD: '#265fce', HKD: '#b45309' };
        const fixed = state.standards.fixed?.[state.region === 'Overseas' ? 'Overseas' : 'Mainland'] || {};
        sharedModule.setHtml('#fixed-standards-table', sharedModule.EXTRA_CURRENCIES.map((c) => budgetRowHtml({
          color: colors[c] || '#6d28d9', letter: c[0], title: `${esc(c)}（${esc(locationsModule.currencyName(c))}）`,
          sub: '本月已勾选订阅的月均合计', chip: '<span class="chip-diff chip-linked">订阅汇总</span>',
          inputs: `<strong class="linked-fixed-amount">${sharedModule.fmtMoney(fixed[c] || 0)} ${esc(c)}</strong>`,
        })).join(''));
      }

      function renderTravelStandardsBlock() {
        const host = sharedModule.$('#travel-standards-host');
        if (!host) return;
        if (!state.includeTravel || !state.meta) { host.innerHTML = ''; return; }
        host.innerHTML = `<article class="sheet" id="card-travel-standards">${service.renderTravelStandardsBlocks({
          values: state.standards, chipFor: standardsEditorModule.monthDiffChip,
          customs: locationsModule.activeCustomLocations(),
        })}</article>`;
      }

      function renderDefaultsPanel() {
        const host = sharedModule.$('.defaults-editor');
        if (!host) return;
        if (!state.editingDefaults || !state.defaultsDraft) { host.innerHTML = ''; return; }
        const values = state.defaultsDraft.standards, scope = service.defaultsScope();
        const savedVar = state.meta?.default_standards?.variable || {};
        const savedTrv = state.meta?.default_standards?.travel || {};
        const varLocs = Object.keys(values.variable || {});
        const varBlock = `<div class="row-list" data-table="variable">${varRowsHtml(values, varLocs, standardsEditorModule.defaultsDiffChip, [], {
          isDefaults: true,
          isNew: (loc) => !Object.hasOwn(savedVar, loc),
          deletable: () => varLocs.length > 1,
        })}</div>`;
        const trvBlock = `<div class="defaults-travel-block">${service.renderTravelStandardsBlocks({
          values, chipFor: standardsEditorModule.defaultsDiffChip, customs: [], locs: scope.travelLocs, showRule: false,
          isDefaults: true, isNew: (loc) => !Object.hasOwn(savedTrv, loc), deletable: () => true,
          emptyText: state.defaultsShowAll ? '暂无旅居地点' : '本月行程里还没有旅居地点；勾选上方「显示全部旅居预算」可查看全部。',
        })}</div>`;
        host.innerHTML = `<section class="defaults-section defaults-budget-section">
          <div class="defaults-section-head"><div><h2>每日与旅居预算标准</h2></div>
            <button type="button" class="text-btn" data-action="add-std" data-cat="variable">＋ 新建定居地点</button></div>
          <div class="defaults-section-body">${varBlock}${trvBlock}</div></section>${standardsEditorModule.defaultSubscriptionsHtml()}`;
      }

      function monthItineraryTravelLocations(values) {
        const map = state.monthsByKey?.[monthlyModule.monthKey()]?.itinerary || {};
        const known = new Set(Object.keys(values?.travel || {}));
        return Object.keys(map).filter((k) => known.has(k) && Array.isArray(map[k]) && map[k].length);
      }

      function defaultsScope() {
        const values = state.defaultsDraft?.standards || {}, travel = values.travel || {};
        const saved = Object.keys(state.meta?.default_standards?.travel || {});
        const custom = Object.keys(travel).filter((k) => !saved.includes(k));
        if (state.defaultsShowAll) return { travelLocs: [...new Set([...Object.keys(travel), ...custom])] };
        return { travelLocs: [...new Set([...service.monthItineraryTravelLocations(values), ...custom])] };
      }

      function updateDefaultsScopeHint() {
        const hint = sharedModule.$('#defaults-scope-hint');
        if (!hint) return;
        if (!state.editingDefaults || !state.defaultsDraft) { hint.textContent = ''; return; }
        if (state.defaultsShowAll) { hint.textContent = '正在显示全部每日预算与旅居地点。'; return; }
        const n = service.defaultsScope().travelLocs.length;
        hint.textContent = n ? `正在显示全部每日预算及本月行程中的 ${n} 个旅居地点。` : '正在显示全部每日预算；本月行程里暂无旅居地点。';
      }

      function renderStandards() {
        service.renderMonthStandardsPanel();
        service.renderDefaultsPanel();
        sharedModule.setText('#fixed-region-label', '· 订阅月均汇总');
        sharedModule.setText('#standards-month-label', `${state.year}年${state.month}月`);
        standardsEditorModule.syncStandardsModeUI();
      }

      return Object.assign(service, {
        rowInputHtml, delCustomBtnHtml, renderTravelStandardsBlocks, renderMonthStandardsPanel,
        renderFixedStandardsBlock, renderTravelStandardsBlock, renderDefaultsPanel,
        monthItineraryTravelLocations, defaultsScope, updateDefaultsScopeHint, renderStandards, findStdCurrency,
      });
    },
  });
})(window.BudgetModules || (window.BudgetModules = Object.create(null)));
