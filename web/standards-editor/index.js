/* 默认标准草稿、输入、新建删除及显式保存。 */
(function register(registry) {
  'use strict';
  registry.standardsEditor = Object.freeze({
    dependencies: Object.freeze(["http","calendar","feedback","locations","persistence","shared","standards","standardsView","state","subscriptions","travel"]),
    create({ http: apiModule, calendar: calendarModule, feedback: feedbackModule, locations: locationsModule, persistence: persistenceModule, shared: sharedModule, standards: standardsModule, standardsView: standardsViewModule, state: stateModule, subscriptions: subscriptionsModule, travel: travelModule }, service = {}) {
      const { state } = stateModule;
      const { esc, deepClone } = sharedModule;
      const runtime = { defaultsSaveInFlight: false, addStdCategory: 'variable', addStdToDefaults: false };
      const refreshPanels = () => { standardsViewModule.renderStandards(); calendarModule.renderLocChips(); travelModule.renderTravelPicker(); };

      function beginDefaultsDraft() {
        const m = state.meta || {}, draft = deepClone(m.default_standards || { variable: {}, fixed: {}, travel: {}, extra: {} });
        for (const k of ['variable', 'fixed', 'travel', 'extra']) draft[k] ||= {};
        state.defaultsDraft = {
          standards: draft, locations: deepClone(m.locations || []),
          locationNames: { ...(m.location_names || {}) }, currencyNames: { ...(m.currency_names || {}) },
          subscriptions: subscriptionsModule.defaultDraftItems(),
        };
      }

      function reconstructDefaultsDraft() {
        service.beginDefaultsDraft();
      }

      const defaultsDraftDirty = () => !!(state.editingDefaults && state.defaultsDraft && service.countDefaultsDiffs() > 0);
      const countDefaultsDiffs = () => (!state.defaultsDraft ? 0
        : service.countStandardsDiffs(state.defaultsDraft.standards, state.meta.default_standards)
          + subscriptionsModule.defaultDiffCount(state.defaultsDraft.subscriptions, state.meta?.default_subscriptions || []));

      function countStandardsDiffs(a = {}, b = {}) {
        let diffs = 0;
        const same = (x, y) => Number(x) === Number(y);
        for (const loc of new Set([...Object.keys(a.variable || {}), ...Object.keys(b.variable || {})])) {
          const av = a.variable?.[loc] || {}, bv = b.variable?.[loc] || {};
          for (const c of new Set([...Object.keys(av), ...Object.keys(bv)])) if (!same(av[c], bv[c])) diffs += 1;
        }
        for (const g of new Set([...Object.keys(a.fixed || {}), ...Object.keys(b.fixed || {})])) {
          for (const c of new Set([...Object.keys(a.fixed?.[g] || {}), ...Object.keys(b.fixed?.[g] || {})])) if (!same(a.fixed?.[g]?.[c], b.fixed?.[g]?.[c])) diffs += 1;
        }
        for (const c of new Set([...Object.keys(a.extra || {}), ...Object.keys(b.extra || {})])) {
          if (!same(a.extra?.[c], b.extra?.[c])) diffs += 1;
        }
        for (const loc of new Set([...Object.keys(a.travel || {}), ...Object.keys(b.travel || {})])) {
          const as = a.travel?.[loc] || {}, bs = b.travel?.[loc] || {};
          for (const c of new Set([...Object.keys(as), ...Object.keys(bs)])) {
            if (!same(as[c]?.daily, bs[c]?.daily)) diffs += 1;
            if (!same(as[c]?.once, bs[c]?.once)) diffs += 1;
          }
        }
        return diffs;
      }

      const defaultSubscriptionsHtml = () => subscriptionsModule.defaultsSectionHtml();

      function diffChipHtml(cat, loc, curr, field, left, right, dir) {
        const fld = field || '', a = left && right ? (fld ? left[curr]?.[fld] : left[curr]) : null, b = left && right ? (fld ? right[curr]?.[fld] : right[curr]) : null;
        if (a == null || b == null || Number(a) === Number(b)) return '';
        const toDef = dir === 'to-defaults';
        const btn = toDef ? `<button type="button" class="chip-diff-btn" data-action="revert-row" title="把该项恢复为已保存的默认值 ${Number(b)}">还原</button>` : '';
        return `<span class="chip-diff" data-action="chip" data-cat="${esc(cat)}" data-loc="${esc(loc)}" data-curr="${esc(curr)}" data-field="${esc(fld)}"><span class="chip-diff-text">${toDef ? '与已保存默认值不同' : '与默认值不同'} · 默认 ${Number(b)}</span>${btn}</span>`;
      }

      function lookupDiffChip(cat, loc, curr, field, source, target, dir, requireTargetCurr) {
        if (cat === 'extra') return service.diffChipHtml(cat, loc, curr, field, source.extra, target.extra, dir);
        const sg = source[cat]?.[loc], tg = target[cat]?.[loc];
        if (!sg || (requireTargetCurr && (!tg || tg[curr] == null))) return '';
        return service.diffChipHtml(cat, loc, curr, field, sg, tg || {}, dir);
      }

      const monthDiffChip = (cat, loc, curr, field) => (state.monthStandardsSnapshot ? '' : lookupDiffChip(cat, loc, curr, field, state.standards, state.meta.default_standards, 'to-month', true));
      const defaultsDiffChip = (cat, loc, curr, field) => (!state.defaultsDraft ? '' : lookupDiffChip(cat, loc, curr, field, state.defaultsDraft.standards, state.meta.default_standards, 'to-defaults', false));

      function setStdValue(target, cat, loc, curr, field, value) {
        if (cat === 'extra') { (target.extra ||= {})[curr] = value; return; }
        const g = (target[cat][loc] ||= {});
        if (field) (g[curr] ||= { daily: 0, once: 0 })[field] = value; else g[curr] = value;
      }

      function applyMonthInput(cat, loc, curr, field, value) {
        if (cat === 'extra') standardsModule.ensureExtraStandards();
        setStdValue(state.standards, cat, loc, curr, field, value);
        persistenceModule.saveState(['standards']);
        travelModule.renderTravelPicker();
      }

      function applyDefaultsInput(cat, loc, curr, field, value) {
        if (!state.defaultsDraft) return;
        setStdValue(state.defaultsDraft.standards, cat, loc, curr, field, value);
        service.updateDefaultsHint();
      }

      function refreshRowChip(cat, loc, curr, field, el) {
        const fld = field || '', input = el || document.querySelector(`input[data-cat="${cat}"][data-loc="${loc}"][data-curr="${curr}"][data-field="${fld}"]`);
        const row = input?.closest?.('.budget-row');
        if (!row) return;
        service.updateRowChip(row, (input.closest('.defaults-editor') ? service.defaultsDiffChip : service.monthDiffChip)(cat, loc, curr, fld), fld);
      }

      function updateRowChip(row, html, field = '') {
        const fld = field || '';
        const existing = typeof row.querySelectorAll === 'function'
          ? Array.from(row.querySelectorAll('.chip-diff')).find((n) => n.dataset?.action === 'chip' && (n.dataset.field || '') === fld)
          : row.querySelector('.chip-diff[data-action="chip"]');
        if (!html) { if (existing) existing.remove(); return; }
        if (existing) { existing.outerHTML = html; return; }
        (row.querySelector('.budget-row-title') || row.querySelector('.budget-row-text'))?.insertAdjacentHTML('beforeend', html);
      }

      function restoreDefaultEntry(cat, loc, curr, field) {
        if (runtime.defaultsSaveInFlight) return;
        const draft = state.defaultsDraft, saved = state.meta.default_standards;
        if (!draft) return;
        if (cat === 'extra') draft.standards.extra[curr] = Number(saved.extra?.[curr] ?? 0);
        else if (field) setStdValue(draft.standards, 'travel', loc, curr, field, Number(saved.travel?.[loc]?.[curr]?.[field] ?? 0));
        else if (saved[cat]?.[loc]?.[curr] == null) {
          if (draft.standards[cat]?.[loc]) { delete draft.standards[cat][loc][curr]; if (!Object.keys(draft.standards[cat][loc]).length) delete draft.standards[cat][loc]; }
        } else setStdValue(draft.standards, cat, loc, curr, '', Number(saved[cat][loc][curr]));
        standardsViewModule.renderStandards();
        feedbackModule.toast('已还原为已保存的默认值（尚未保存）', 'info');
      }

      function openDefaultsModal() {
        if (runtime.defaultsSaveInFlight) return;
        state.editingDefaults = true;
        if (!state.defaultsDraft) service.beginDefaultsDraft();
        refreshPanels();
        sharedModule.$('#defaults-modal')?.querySelector?.('.defaults-editor input[data-cat]')?.focus?.({ preventScroll: true });
      }

      function closeDefaultsModal() {
        if (runtime.defaultsSaveInFlight) return;
        state.editingDefaults = false; state.defaultsDraft = null; refreshPanels();
      }
      function requestCloseDefaultsModal() {
        if (runtime.defaultsSaveInFlight) return;
        const hasInvalid = sharedModule.$$('.defaults-editor .invalid').length > 0;
        if ((service.defaultsDraftDirty() || hasInvalid) && !confirm('默认标准有未保存的修改，关闭将丢弃这些修改。是否继续？')) return;
        service.closeDefaultsModal();
      }

      function syncStandardsModeUI() {
        const open = !!state.editingDefaults, busy = !!runtime.defaultsSaveInFlight;
        feedbackModule.setElVisible(sharedModule.$('#defaults-modal'), open);
        feedbackModule.setElVisible(sharedModule.$('#btn-discard-defaults'), open);
        const chk = sharedModule.$('#chk-defaults-show-all'); if (chk) { chk.checked = !!state.defaultsShowAll; chk.disabled = busy; }
        standardsViewModule.updateDefaultsScopeHint();
        const btn = sharedModule.$('#btn-save-defaults');
        if (btn) { btn.disabled = !open || busy; btn.title = '把默认预算与订阅配置写入服务器 data/defaults.json（不影响当前与历史月份）'; }
        const openButton = sharedModule.$('#btn-defaults-modal');
        if (openButton) openButton.disabled = busy;
        const discardBtn = sharedModule.$('#btn-discard-defaults');
        if (discardBtn) discardBtn.disabled = !open || busy;
        const closeBtn = sharedModule.$('#btn-defaults-close');
        if (closeBtn) closeBtn.disabled = busy;
        const factoryBtn = sharedModule.$('#btn-reset-factory');
        if (factoryBtn) factoryBtn.disabled = busy;
        const monthResetBtn = sharedModule.$('#btn-reset-standards');
        if (monthResetBtn) monthResetBtn.disabled = busy;
        const editor = sharedModule.$('.defaults-editor');
        if (editor) editor.inert = busy;
        subscriptionsModule.refreshDefaultControls();
        service.updateDefaultsHint();
      }

      function updateDefaultsHint() {
        const hint = sharedModule.$('#defaults-hint');
        if (!hint) return;
        if (state.editingDefaults) {
          const diffs = service.defaultsDraftDirty() ? service.countDefaultsDiffs() : 0;
          hint.textContent = diffs > 0 ? `默认标准已修改 ${diffs} 处（尚未保存）` : '默认标准与已保存值一致';
          hint.classList.toggle('dirty', diffs > 0);
          return;
        }
        hint.textContent = state.meta?.defaults_customized ? '默认标准读取自 data/defaults.json' : '默认标准读取自内置出厂值';
        hint.classList.remove('dirty');
      }

      function openAddStandard(category) {
        if (category !== 'variable' && category !== 'travel') { feedbackModule.toast('固定预算由订阅项目月均汇总生成，请在订阅管理中新增项目', 'info'); return false; }
        if (state.editingDefaults && runtime.defaultsSaveInFlight) return false;
        runtime.addStdCategory = category;
        runtime.addStdToDefaults = !!(state.editingDefaults && state.defaultsDraft);
        const isVar = category === 'variable', toDef = runtime.addStdToDefaults;
        sharedModule.setText('#add-std-title', isVar ? (toDef ? '新建默认标准 · 定居地点' : '新建定居地点（可变预算）') : (toDef ? '新建默认标准 · 旅居地点' : '新建旅居地点（旅游预算）'));
        sharedModule.setText('#add-std-note', `${isVar ? '新增一个定居地点及其每日预算（按日汇率折算人民币）' : '新增一个旅居地点：每日预算 × 旅游天数 + 单次预算（每月一次）'}${toDef ? '（将加入服务器默认配置，点「保存默认配置」后生效，不影响当月）' : '（仅当月生效）'}。`);
        const form = sharedModule.$('#add-std-form');
        form.innerHTML = `<div class="af-row"><label>地点名称</label><input type="text" id="af-name" placeholder="如：${isVar ? '东京' : '巴黎'}" maxlength="20"></div>
          <div class="af-row"><label>币种代码</label><input type="text" id="af-currency" placeholder="如：${isVar ? 'JPY' : 'EUR'}" maxlength="6" style="text-transform:uppercase"></div>
          <div class="af-row"><label>每日预算</label><input type="number" id="af-daily" min="0" step="0.01" placeholder="当地货币金额"></div>
          ${isVar ? '' : '<div class="af-row"><label>单次预算</label><input type="number" id="af-once" min="0" step="0.01" placeholder="每月一次的费用"></div>'}
          <p class="af-hint">提示：币种为 2-6 位字母代码（如 ${isVar ? 'JPY、EUR' : 'EUR'}）；汇率将从 Yahoo Finance 按 币种CNY=X 获取。</p>`;
        feedbackModule.setElVisible(sharedModule.$('#add-std-modal'), true);
        form.querySelector('input')?.focus();
        return true;
      }

      const closeAddStandard = () => feedbackModule.setElVisible(sharedModule.$('#add-std-modal'), false);

      function uniqueLocationKey(prefix) {
        const taken = new Set([
          ...locationsModule.allLocations().map((l) => l.key),
          ...(state.meta?.locations || []).map((l) => l.key),
          ...(state.defaultsDraft?.locations || []).map((l) => l.key),
          ...Object.keys(state.defaultsDraft?.standards?.variable || {}),
          ...Object.keys(state.defaultsDraft?.standards?.travel || {}),
        ]);
        const base = `${prefix}_${Date.now().toString(36)}`;
        let key = base, i = 1;
        while (taken.has(key)) key = `${base}_${i++}`;
        return key;
      }

      function addLocationEntry(toDefaults, { name, currency, daily, once }) {
        const cat = runtime.addStdCategory;
        if (cat === 'travel' && (!Number.isFinite(once) || once < 0)) return feedbackModule.toast('请填写有效的单次预算', 'warn');
        const key = service.uniqueLocationKey(cat === 'variable' ? 'var' : 'trv'), val = cat === 'variable' ? daily : { daily, once };
        if (toDefaults) {
          const d = state.defaultsDraft;
          d.locations.push({ key, name, category: cat, currency }); d.standards[cat][key] = { [currency]: val }; d.locationNames[key] = name;
        } else {
          state.customLocations.push({ key, name, category: cat, currency }); (state.standards[cat][key] ||= {})[currency] = val;
          if (cat === 'travel' && state.travelSelected instanceof Set) state.travelSelected.add(key);
          persistenceModule.saveState(cat === 'travel' ? ['standards', 'options'] : ['standards']);
        }
        refreshPanels(); service.closeAddStandard();
        feedbackModule.toast(toDefaults ? '已加入默认配置（尚未保存，点「保存默认配置」生效）' : '已新建预算标准（仅当月生效）', 'success');
      }

      function confirmAddStandard() {
        if (runtime.addStdToDefaults && runtime.defaultsSaveInFlight) return;
        const val = (id) => String(sharedModule.$(id)?.value ?? '').trim();
        const name = val('#af-name'), currency = val('#af-currency').toUpperCase(), rawDaily = val('#af-daily'), rawOnce = val('#af-once');
        const daily = rawDaily === '' ? Number.NaN : Number(rawDaily), once = rawOnce === '' ? 0 : Number(rawOnce);
        if (!name) return feedbackModule.toast('请填写地点名称', 'warn');
        if (!/^[A-Z]{2,6}$/.test(currency)) return feedbackModule.toast('币种代码应为 2-6 位字母（如 EUR）', 'warn');
        if (!Number.isFinite(daily) || daily < 0) return feedbackModule.toast('请填写有效的非负金额', 'warn');
        if (runtime.addStdToDefaults && state.defaultsDraft) return service.confirmAddDefaultStandard({ name, currency, daily, once });
        addLocationEntry(false, { name, currency, daily, once });
      }

      const confirmAddDefaultStandard = (entry) => addLocationEntry(true, entry);

      function deleteCustomDefaultStandard(key) {
        if (runtime.defaultsSaveInFlight) return;
        const d = state.defaultsDraft;
        if (!d) return;
        const idx = d.locations.findIndex((c) => c.key === key);
        const category = idx >= 0 ? d.locations[idx].category
          : (Object.hasOwn(d.standards.variable || {}, key) ? 'variable'
            : (Object.hasOwn(d.standards.travel || {}, key) ? 'travel' : null));
        if (!category) return;
        if (category === 'variable' && Object.keys(d.standards.variable || {}).length <= 1) {
          feedbackModule.toast('默认标准至少需要保留一个定居地点', 'warn');
          return;
        }
        if (idx >= 0) d.locations.splice(idx, 1);
        delete d.standards[category][key]; delete d.locationNames[key];
        standardsViewModule.renderStandards(); feedbackModule.toast('已从默认标准草稿中删除（尚未保存）', 'info');
      }

      function deleteCustomStandard(key) {
        if (state.editingDefaults && state.defaultsDraft) return service.deleteCustomDefaultStandard(key);
        const idx = state.customLocations.findIndex((c) => c.key === key);
        if (idx < 0) return;
        const currentMonthKey = state.year && state.month ? `${state.year}-${sharedModule.pad2(state.month)}` : '';
        if (state.monthsByKey?.[currentMonthKey]?.itinerary?.[key]?.length) {
          feedbackModule.toast('当前月份行程已包含该地点，请先删除对应行程后再删除该标准', 'warn');
          return;
        }
        const [removed] = state.customLocations.splice(idx, 1);
        delete state.standards[removed.category][removed.key];
        if (state.monthLocations) state.monthLocations = state.monthLocations.filter((l) => l.key !== removed.key);
        if (state.monthLocationNames) delete state.monthLocationNames[removed.key];
        if (state.activeLocation === removed.key) {
          const fallback = locationsModule.allLocations().find((l) => l.category !== 'travel');
          state.activeLocation = fallback ? fallback.key : null;
        }
        const changed = ['standards'];
        if (state.travelSelected instanceof Set && state.travelSelected.delete(removed.key)) changed.push('options');
        persistenceModule.saveState(changed); refreshPanels();
        feedbackModule.toast('已删除该新建标准（仅当月）', 'info');
      }

      function snapshotLocationNames() {
        const names = { Extra: '额外预算', ...(state.monthLocationNames || state.meta?.location_names || {}) };
        for (const cat of ['variable', 'travel']) for (const loc of Object.keys(state.standards[cat] || {})) names[loc] = locationsModule.locName(loc);
        for (const c of state.customLocations || []) names[c.key] = c.name;
        return names;
      }

      const snapshotCurrencyNames = () => ({ ...(state.monthCurrencyNames || state.meta?.currency_names || {}), ...(state.customCurrencies || {}) });
      const snapshotDraftLocationNames = () => ({ Extra: '额外预算', ...state.defaultsDraft.locationNames });
      const snapshotDraftCurrencyNames = () => ({ ...state.defaultsDraft.currencyNames });

      function refreshDefaultsAfterServerChange(meta) {
        state.meta = meta;
        const wasOpen = !!state.editingDefaults;
        state.defaultsDraft = null; state.editingDefaults = false;
        if (wasOpen) { service.beginDefaultsDraft(); state.editingDefaults = true; }
        refreshPanels();
      }

      async function syncDefaultSubscription(item, enabled) {
        if (!state.meta?.default_standards) return false;
        if (runtime.defaultsSaveInFlight) {
          feedbackModule.toast('正在保存默认配置，请稍后再试', 'warn');
          return false;
        }
        const id = String(item.id);
        const buildPayload = (meta) => {
          if (subscriptionsModule.isInDefaultCatalog(id, meta) === enabled) return null;
          const defs = meta.default_standards || {};
          const existing = Array.isArray(meta.default_subscriptions) ? deepClone(meta.default_subscriptions) : [];
          const idx = existing.findIndex((entry) => String(entry.id) === id);
          if (enabled) {
            const entry = {
              id, name: String(item.name || '').trim() || '新订阅',
              currency: item.currency, cycle: item.cycle === 'yearly' ? 'yearly' : 'monthly',
              amount: Math.max(0, Number(item.amount) || 0), includeByDefault: true,
              appliesTo: subscriptionsModule.normalizeAppliesTo(item),
            };
            if (idx >= 0) existing[idx] = entry; else existing.push(entry);
          } else {
            if (idx < 0) return null;
            existing[idx] = { ...existing[idx], includeByDefault: false, appliesTo: subscriptionsModule.normalizeAppliesTo(existing[idx]) };
          }
          return deepClone({
            base_revision: meta.defaults_revision,
            variable: defs.variable || {}, fixed: defs.fixed || {},
            travel: defs.travel || {}, extra: defs.extra || {},
            subscriptions: existing,
            location_names: { Extra: '额外预算', ...(meta.location_names || {}) },
            currency_names: { ...(meta.currency_names || {}) },
          });
        };
        runtime.defaultsSaveInFlight = true;
        try {
          service.syncStandardsModeUI();
          for (let attempt = 0; attempt < 2; attempt += 1) {
            const payload = buildPayload(state.meta);
            if (!payload) return true;
            try {
              service.refreshDefaultsAfterServerChange(await apiModule.api('/api/defaults', { method: 'POST', body: payload }));
              return true;
            } catch (err) {
              const previousMeta = state.meta;
              let latest;
              try {
                const fetched = await apiModule.api('/api/meta', { timeout: 15000 });
                latest = state.meta === previousMeta ? fetched : state.meta;
              }
              catch (_) { throw err; }
              state.meta = latest;
              if (subscriptionsModule.isInDefaultCatalog(id, latest) === enabled) {
                service.refreshDefaultsAfterServerChange(latest);
                return true;
              }
              if (err.code !== 'DEFAULTS_CONFLICT' || attempt > 0) throw err;
            }
          }
          return false;
        } catch (err) {
          feedbackModule.toast(`同步默认订阅失败：${err.message}`, 'error');
          return false;
        } finally {
          runtime.defaultsSaveInFlight = false;
          service.syncStandardsModeUI();
        }
      }

      async function saveDefaultStandardsToServer() {
        if (runtime.defaultsSaveInFlight) return;
        if (!state.editingDefaults || !state.defaultsDraft) return feedbackModule.toast('请先打开「默认标准」弹窗', 'warn');
        const invalidEl = sharedModule.$$('.defaults-editor .invalid')[0];
        if (invalidEl) {
          invalidEl.focus?.();
          return feedbackModule.toast('默认配置中存在无效输入，请先修正后再保存', 'warn');
        }
        const draft = state.defaultsDraft.standards;
        if (!Object.keys(draft.variable || {}).length) return feedbackModule.toast('默认标准至少需要一个定居地点', 'warn');
        const diffs = service.countDefaultsDiffs();
        const needsInitialCatalogSave = state.meta?.default_subscriptions_configured === false;
        if (!diffs && !needsInitialCatalogSave) return feedbackModule.toast('默认标准没有改动', 'info');
        const confirmMsg = diffs > 0
          ? `将把默认预算与订阅配置写入服务器 data/defaults.json（共 ${diffs} 处改动）。之后的新月份会使用这套默认值；既有月份已各自持有完整快照，不会被改动。是否继续？`
          : '将把当前默认预算与订阅目录写入服务器 data/defaults.json。之后的新月份会使用这套默认值；既有月份已各自持有完整快照，不会被改动。是否继续？';
        if (!confirm(confirmMsg)) return;
        const payload = deepClone({
          base_revision: state.meta.defaults_revision, variable: draft.variable, fixed: draft.fixed,
          travel: draft.travel, extra: draft.extra, subscriptions: state.defaultsDraft.subscriptions || [],
          location_names: service.snapshotDraftLocationNames(), currency_names: service.snapshotDraftCurrencyNames(),
        });
        runtime.defaultsSaveInFlight = true; service.syncStandardsModeUI(); feedbackModule.setLoading(true, '正在保存默认配置…');
        try {
          service.refreshDefaultsAfterServerChange(await apiModule.api('/api/defaults', { method: 'POST', body: payload }));
          feedbackModule.toast('已保存默认预算与订阅配置（当月预算保持不变）', 'success');
        } catch (err) {
          let latest = null;
          try { latest = await apiModule.api('/api/meta', { timeout: 15000 }); } catch (_) {}
          if (latest && latest.defaults_revision !== payload.base_revision) {
            const matches = service.countStandardsDiffs(payload, latest.default_standards) === 0
              && subscriptionsModule.defaultDiffCount(payload.subscriptions, latest.default_subscriptions || []) === 0
              && latest.default_subscriptions_configured !== false;
            if (matches) { service.refreshDefaultsAfterServerChange(latest); feedbackModule.toast('服务器已保存默认配置；已核对最新版本', 'success'); }
            else { state.meta = latest; standardsViewModule.renderStandards(); feedbackModule.toast('默认配置已被另一标签页修改；已刷新版本基线，本页草稿仍保留，请核对后再次保存', 'warn'); }
          } else feedbackModule.toast(err.message, 'error');
        } finally { runtime.defaultsSaveInFlight = false; feedbackModule.setLoading(false); service.syncStandardsModeUI(); }
      }

      async function restoreFactoryDefaults() {
        if (runtime.defaultsSaveInFlight || !confirm('将删除 data/defaults.json，把服务器默认标准恢复为内置出厂值。当前月份的预算数值不会被改动（如需按出厂值重算，请点「恢复默认」）。是否继续？')) return;
        const sentRevision = state.meta.defaults_revision;
        runtime.defaultsSaveInFlight = true;
        service.syncStandardsModeUI();
        feedbackModule.setLoading(true, '正在恢复出厂默认…');
        try {
          service.refreshDefaultsAfterServerChange(await apiModule.api('/api/defaults/reset', { method: 'POST', body: { base_revision: sentRevision } }));
          feedbackModule.toast('已恢复出厂默认预算标准（当月预算保持不变）', 'info');
        } catch (err) {
          let latest = null;
          try { latest = await apiModule.api('/api/meta', { timeout: 15000 }); } catch (_) {}
          if (latest && latest.defaults_revision !== sentRevision) {
            if (!latest.defaults_customized && !latest.warnings?.length) {
              service.refreshDefaultsAfterServerChange(latest);
              feedbackModule.toast('服务器已恢复出厂默认预算标准；已核对最新版本', 'info');
            } else {
              state.meta = latest;
              refreshPanels();
              feedbackModule.toast(err.message, 'error');
            }
          } else feedbackModule.toast(err.message, 'error');
        } finally {
          runtime.defaultsSaveInFlight = false;
          feedbackModule.setLoading(false);
          service.syncStandardsModeUI();
        }
      }

      function resetMonthToDefaults() {
        if (runtime.defaultsSaveInFlight) return;
        const currentMonthKey = state.year && state.month ? `${state.year}-${sharedModule.pad2(state.month)}` : '';
        const itinerary = state.monthsByKey?.[currentMonthKey]?.itinerary || {};
        const allowed = new Set([
          ...Object.keys(state.meta?.default_standards?.variable || {}),
          ...Object.keys(state.meta?.default_standards?.travel || {}),
        ]);
        const missing = Object.keys(itinerary).filter((loc) => Array.isArray(itinerary[loc]) && itinerary[loc].length && !allowed.has(loc));
        if (missing.length) {
          feedbackModule.toast('本月行程包含已不在默认标准中的地点，请先清理对应行程后再恢复默认标准', 'warn');
          return;
        }
        standardsModule.resetStandardsToDefault(); subscriptionsModule.syncCurrentMonth();
        state.customLocations = []; state.customCurrencies = {};
        const changed = ['standards'];
        if (state.travelSelected instanceof Set) {
          const validTravel = new Set(Object.keys(state.standards.travel || {}));
          let pruned = false;
          for (const key of Array.from(state.travelSelected)) {
            if (!validTravel.has(key)) { state.travelSelected.delete(key); pruned = true; }
          }
          if (pruned) changed.push('options');
        }
        if (state.activeLocation && !allowed.has(state.activeLocation)) {
          const first = locationsModule.allLocations().find((l) => l.category !== 'travel');
          state.activeLocation = first ? first.key : null;
        }
        persistenceModule.saveState(changed); refreshPanels();
        feedbackModule.toast('本月预算已改回当前默认标准（含清除本月新建项）', 'info');
      }

      return Object.assign(service, {
        runtime, beginDefaultsDraft, reconstructDefaultsDraft, defaultsDraftDirty, countDefaultsDiffs,
        countStandardsDiffs, defaultSubscriptionsHtml, diffChipHtml, monthDiffChip, defaultsDiffChip,
        applyMonthInput, applyDefaultsInput, refreshRowChip, updateRowChip, restoreDefaultEntry,
        openDefaultsModal, closeDefaultsModal, requestCloseDefaultsModal, syncStandardsModeUI,
        updateDefaultsHint, openAddStandard, closeAddStandard, confirmAddStandard, uniqueLocationKey,
        confirmAddDefaultStandard, deleteCustomDefaultStandard, deleteCustomStandard, snapshotLocationNames,
        snapshotCurrencyNames, refreshDefaultsAfterServerChange, syncDefaultSubscription, saveDefaultStandardsToServer,
        snapshotDraftLocationNames, snapshotDraftCurrencyNames, restoreFactoryDefaults, resetMonthToDefaults,
      });
    },
  });
})(window.BudgetModules || (window.BudgetModules = Object.create(null)));
