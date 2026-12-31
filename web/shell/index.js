/* 界面组装、事件绑定及初始化流程。 */
(function register(registry) {
  'use strict';
  registry.shell = Object.freeze({
    dependencies: Object.freeze(["analysis","annual","assets","http","calendar","data","feedback","itinerary","locations","monthly","navigation","network","persistence","results","shared","standards","standardsEditor","standardsView","state","subscriptions","travel"]),
    create({ analysis: analysisModule, annual: annualModule, assets: assetsModule, http: apiModule, calendar: calendarModule, data: dataModule, feedback: feedbackModule, itinerary: itineraryModule, locations: locationsModule, monthly: monthlyModule, navigation: navigationModule, network: networkModule, persistence: persistenceModule, results: resultsModule, shared: sharedModule, standards: standardsModule, standardsEditor: standardsEditorModule, standardsView: standardsViewModule, state: stateModule, subscriptions: subscriptionsModule, travel: travelModule }, service = {}) {
      const { state } = stateModule;
      const { $, $$ } = sharedModule;
      const on = (sel, ev, fn) => $(sel)?.addEventListener(ev, fn);
      const switchTab = (name) => navigationModule.switchTab(name);
      const renderAll = () => monthlyModule.renderMonthContext();

      function handleStdInput(el, applyFn) {
        const raw = String(el.value ?? '').trim();
        const { cat, loc, curr, field } = el.dataset, v = raw === '' ? Number.NaN : Number(raw);
        if (!Number.isFinite(v) || v < 0) { el.classList.add('invalid'); return; }
        el.classList.remove('invalid');
        applyFn(cat, loc, curr, field, v);
        standardsEditorModule.refreshRowChip(cat, loc, curr, field, el);
      }

      function handleStdCommonClick(ev) {
        const addBtn = ev.target.closest('[data-action="add-std"]');
        if (addBtn) { standardsEditorModule.openAddStandard(addBtn.dataset.cat, addBtn.dataset.region); return true; }
        const rowBtn = ev.target.closest('button[data-action="revert-row"]');
        if (rowBtn) {
          const ds = rowBtn.closest('.chip-diff')?.dataset || rowBtn.dataset;
          standardsEditorModule.restoreDefaultEntry(ds.cat, ds.loc, ds.curr, ds.field || null);
          return true;
        }
        const delBtn = ev.target.closest('button[data-action="del-custom"]');
        if (delBtn?.dataset.loc) { standardsEditorModule.deleteCustomStandard(delBtn.dataset.loc); return true; }
        return false;
      }

      function bindEvents() {
        for (const [sel, attr, fn] of [
          ['.primary-nav-item', 'section', navigationModule.openSection],
          ['.section-nav-item', 'tab', navigationModule.openBudgetTab],
          ['.dashboard-nav-item', 'dashboardTab', navigationModule.openDashboardTab],
        ]) $$(sel).forEach((b) => b.addEventListener('click', () => fn(b.dataset[attr])));

        for (const [sel, fn] of [
          ['#btn-prev-month', () => monthlyModule.changeMonth(-1)],
          ['#btn-next-month', () => monthlyModule.changeMonth(1)],
          ['#btn-this-month', monthlyModule.goThisMonth],
          ['#btn-calculate', monthlyModule.calculate], ['#btn-recalc', monthlyModule.calculate],
          ['#btn-reset-subscriptions', subscriptionsModule.resetToDefaults],
          ['#btn-defaults-modal', standardsEditorModule.openDefaultsModal],
          ['#btn-defaults-close', standardsEditorModule.requestCloseDefaultsModal],
          ['#btn-save-defaults', standardsEditorModule.saveDefaultStandardsToServer],
          ['#btn-add-ok', standardsEditorModule.confirmAddStandard],
          ['#btn-add-cancel', standardsEditorModule.closeAddStandard], ['#btn-add-close', standardsEditorModule.closeAddStandard],
          ['#btn-reset-standards', standardsEditorModule.resetMonthToDefaults],
          ['#btn-reset-factory', standardsEditorModule.restoreFactoryDefaults],
          ['#tp-all', () => travelModule.selectAllTravel(true)], ['#tp-none', () => travelModule.selectAllTravel(false)],
          ['#btn-network-retry', () => networkModule.runNetworkCheck(true)],
          ['#btn-calculate-annual', annualModule.calculateAnnualBudget],
          ['#btn-data-manager', dataModule.openDataManager],
          ['#btn-data-close', dataModule.closeDataManager], ['#btn-data-close2', dataModule.closeDataManager],
          ['#btn-data-clear-all', dataModule.clearAllData], ['#btn-data-upload', dataModule.uploadAllData],
        ]) on(sel, 'click', fn);

        on('#region-seg', 'click', (ev) => {
          const btn = ev.target.closest('.seg-btn[data-region]');
          if (!btn || btn.dataset.region === state.region) return;
          state.region = btn.dataset.region;
          persistenceModule.saveState(['options'], true);
          $$('#region-seg .seg-btn').forEach((b) => b.classList.toggle('active', b.dataset.region === state.region));
          subscriptionsModule.render(); standardsViewModule.renderStandards();
        });

        on('#tab-standards', 'input', (ev) => { if (ev.target.matches('input[data-cat]')) handleStdInput(ev.target, standardsEditorModule.applyMonthInput); });
        on('#tab-standards', 'click', (ev) => {
          if (handleStdCommonClick(ev)) return;
          if (ev.target.closest('#btn-add-variable')) standardsEditorModule.openAddStandard('variable');
          else if (ev.target.closest('#btn-add-travel')) standardsEditorModule.openAddStandard('travel');
        });

        const subTextSel = 'input[data-subscription-field="name"], input[data-subscription-field="amount"]';
        on('#subscription-list', 'input', (ev) => { const f = ev.target.closest(subTextSel); if (f) subscriptionsModule.updateField(f, { renderList: false }); });
        on('#subscription-list', 'change', (ev) => { const f = ev.target.closest('[data-subscription-field]'); if (f && !f.matches(subTextSel)) subscriptionsModule.updateField(f); });
        on('#subscription-list', 'click', (ev) => {
          const add = ev.target.closest('button[data-action="add-subscription"]');
          if (add) { subscriptionsModule.addItem(add.dataset.currency); return; }
          const row = ev.target.closest('button[data-action="delete-subscription"]')?.closest('.subscription-row');
          if (row) subscriptionsModule.deleteItem(row.dataset.subscriptionId);
        });

        const defTextSel = 'input[data-default-subscription-field="name"], input[data-default-subscription-field="amount"]';
        on('#defaults-modal', 'input', (ev) => {
          if (ev.target.matches('input[data-cat]')) { handleStdInput(ev.target, standardsEditorModule.applyDefaultsInput); return; }
          const sf = ev.target.closest(defTextSel);
          if (sf && subscriptionsModule.updateDefaultField(sf)) standardsEditorModule.updateDefaultsHint();
        });
        on('#defaults-modal', 'change', (ev) => {
          const f = ev.target.closest('[data-default-subscription-field]');
          if (f && !f.matches(defTextSel) && subscriptionsModule.updateDefaultField(f)) standardsEditorModule.updateDefaultsHint();
        });
        on('#defaults-modal', 'click', (ev) => {
          if (ev.target === ev.currentTarget) { standardsEditorModule.requestCloseDefaultsModal(); return; }
          if (ev.target.closest('[data-action="add-default-subscription"]')) { subscriptionsModule.addDefaultItem(); standardsEditorModule.updateDefaultsHint(); return; }
          const delSub = ev.target.closest('[data-action="delete-default-subscription"]')?.closest('.subscription-default-row');
          if (delSub) { if (subscriptionsModule.deleteDefaultItem(delSub.dataset.defaultSubscriptionId)) standardsEditorModule.updateDefaultsHint(); return; }
          handleStdCommonClick(ev);
        });
        on('#chk-defaults-show-all', 'change', (ev) => { state.defaultsShowAll = !!ev.target.checked; standardsViewModule.renderDefaultsPanel(); standardsViewModule.updateDefaultsScopeHint(); });
        on('#btn-discard-defaults', 'click', () => {
          if (standardsEditorModule.runtime.defaultsSaveInFlight) return;
          const hasInvalid = $$('.defaults-editor .invalid').length > 0;
          if (!standardsEditorModule.defaultsDraftDirty() && !hasInvalid) return feedbackModule.toast('默认标准没有未保存的改动', 'info');
          if (!confirm('放弃对默认标准的未保存修改，恢复为服务器上已保存的默认值？')) return;
          standardsEditorModule.reconstructDefaultsDraft();
          standardsViewModule.renderStandards(); calendarModule.renderLocChips(); travelModule.renderTravelPicker();
          feedbackModule.toast('已放弃未保存的默认标准修改', 'info');
        });

        on('#add-std-modal', 'click', (ev) => { if (ev.target === ev.currentTarget) standardsEditorModule.closeAddStandard(); });
        on('#add-std-form', 'keydown', (ev) => { if (ev.key === 'Enter') standardsEditorModule.confirmAddStandard(); });
        on('#data-modal', 'click', (ev) => { if (ev.target === ev.currentTarget) dataModule.closeDataManager(); });
        on('#data-modal-list', 'click', (ev) => {
          const del = ev.target.closest('button[data-action="del-month"]');
          if (del?.dataset.month) { dataModule.deleteMonthData(del.dataset.month); return; }
          const res = ev.target.closest('button[data-action="restore-backup"]');
          if (res?.dataset.backupId) dataModule.restoreBackup(res.dataset.backupId);
        });

        on('#chk-include-travel', 'change', (ev) => {
          state.includeTravel = !!ev.target.checked; persistenceModule.saveState(['options'], true);
          monthlyModule.updateTravelUiVisibility(); travelModule.renderTravelPicker(); calendarModule.renderLocChips();
        });
        on('#travel-picker-btn', 'click', (ev) => { ev.stopPropagation(); travelModule.toggleTravelPicker(!!$('#travel-picker-menu')?.hidden); });
        on('#tp-list', 'change', (ev) => { const chk = ev.target.closest('input[data-tp-loc]'); if (chk) travelModule.toggleTravelLocation(chk.dataset.tpLoc, chk.checked); });
        document.addEventListener('click', (ev) => { if (!$('#travel-picker-wrap')?.contains(ev.target)) travelModule.toggleTravelPicker(false); });

        on('#tab-itinerary', 'click', (ev) => { const chip = ev.target.closest('.chip'); if (chip) calendarModule.selectLocation(chip.dataset.location); });
        on('#cal-grid', 'click', (ev) => {
          const cell = ev.target.closest('.cal-cell:not(.empty)');
          if (!cell) return;
          if (!state.activeLocation) return feedbackModule.toast('请先选择地点', 'warn');
          const ds = cell.dataset.date;
          if (!state.calSel.start || state.calSel.end) state.calSel = { start: ds, end: null };
          else { const [a, b] = state.calSel.start <= ds ? [state.calSel.start, ds] : [ds, state.calSel.start]; itineraryModule.addRange(state.activeLocation, a, b); state.calSel = { start: null, end: null }; }
          calendarModule.renderCalendar();
        });
        on('#cal-grid', 'mouseover', (ev) => {
          const cell = ev.target.closest('.cal-cell:not(.empty)');
          if (!cell || !state.calSel.start || state.calSel.end) return;
          const [a, b] = state.calSel.start <= cell.dataset.date ? [state.calSel.start, cell.dataset.date] : [cell.dataset.date, state.calSel.start];
          $$('#cal-grid .cal-cell').forEach((c) => c.classList.toggle('preview', !!(c.dataset.date && c.dataset.date >= a && c.dataset.date <= b)));
        });
        on('#cal-grid', 'mouseleave', () => $$('#cal-grid .cal-cell.preview').forEach((c) => c.classList.remove('preview')));

        on('#btn-add-range', 'click', () => {
          if (!state.activeLocation) return feedbackModule.toast('请先选择地点', 'warn');
          const s = $('#cal-manual-start').value, e = $('#cal-manual-end').value;
          if (!s || !e) return feedbackModule.toast('请填写开始与结束日期', 'warn');
          if (s > e) return feedbackModule.toast('开始日期不能晚于结束日期', 'warn');
          if (!s.startsWith(monthlyModule.monthKey()) || !e.startsWith(monthlyModule.monthKey())) return feedbackModule.toast(`日期必须属于当前计算月份（${state.year}年${state.month}月）`, 'warn');
          itineraryModule.addRange(state.activeLocation, s, e);
        });
        on('#itinerary-list', 'click', (ev) => {
          const btn = ev.target.closest('button[data-action]');
          if (!btn) return;
          const { action, loc, idx } = btn.dataset, itin = itineraryModule.currentItinerary();
          if (action === 'del-range' && Array.isArray(itin[loc])) { itin[loc].splice(Number(idx), 1); if (!itin[loc].length) delete itin[loc]; feedbackModule.toast('已删除时间段', 'info'); }
          else if (action === 'clear-loc') { delete itin[loc]; feedbackModule.toast(`已清空 ${locationsModule.locName(loc)} 的行程`, 'info'); }
          persistenceModule.saveState(['itinerary']); calendarModule.renderCalendar(); itineraryModule.renderItinerary();
        });
        on('#btn-clear-all', 'click', () => {
          const count = Object.values(itineraryModule.currentItinerary()).reduce((a, r) => a + r.length, 0);
          if (!count) return feedbackModule.toast('本月暂无行程', 'warn');
          if (!window.confirm(`确定清空 ${state.year}年${state.month}月 的全部 ${count} 条时间段吗？`)) return;
          persistenceModule.ensureLocalMonthDraft(monthlyModule.monthKey()).itinerary = {};
          persistenceModule.saveState(['itinerary']); calendarModule.renderCalendar(); itineraryModule.renderItinerary();
          feedbackModule.toast('已清空本月行程', 'success');
        });

        window.addEventListener('resize', () => analysisModule.resizeAnalysisChart());
        on('#annual-year', 'change', async (ev) => {
          state.annualYear = Number(ev.target.value); state.annualRatesData = state.annualRatesYear = null; annualModule.renderAnnualBudget();
          const y = state.annualYear; await annualModule.loadAnnualRates();
          if (state.annualYear === y) await annualModule.calculateAnnualBudget({ automatic: true });
        });
        on('#annual-budget-rows', 'input', (ev) => {
          const inp = ev.target.closest('input[data-annual-currency]');
          if (!inp) return;
          const amount = Number(inp.value);
          if (!Number.isFinite(amount) || amount < 0) { inp.classList.add('invalid'); return; }
          inp.classList.remove('invalid');
          annualModule.annualBudgetAmounts()[inp.dataset.annualCurrency] = amount;
          annualModule.invalidateAnnualResult(); persistenceModule.persist('debounce', 'annual');
        });

        on('.analysis-toolbar', 'change', (ev) => { if (ev.target.closest('.tag-check')) analysisModule.renderAnalysis(); });
        on('.analysis-toolbar', 'click', (ev) => { const o = ev.target.closest('[data-action="select-analysis-range"]'); if (o) analysisModule.selectAnalysisRange(o.dataset.rangeKind, o.dataset.month); });
        on('.analysis-toolbar', 'keydown', (ev) => analysisModule.handleAnalysisRangeKeydown(ev));
        $$('details[data-analysis-range]').forEach((d) => d.addEventListener('toggle', () => analysisModule.handleAnalysisRangeToggle(d)));

        const assetTextSel = 'input[data-asset-field="name"], input[data-asset-field="amount"]';
        on('#tab-assets', 'click', (ev) => {
          if (ev.target.closest('#btn-refresh-asset-rates')) { void assetsModule.loadRates(true); return; }
          const add = ev.target.closest('button[data-action="add-asset"]'); if (add) { assetsModule.addItem(add.dataset.assetKind); return; }
          const row = ev.target.closest('button[data-action="delete-asset"]')?.closest('.asset-row'); if (row) assetsModule.deleteItem(row.dataset.assetId);
        });
        on('#tab-assets', 'input', (ev) => {
          const s = ev.target.closest('input[data-asset-base-currency]'); if (s) { assetsModule.updateSetting(s, { renderList: false }); return; }
          const f = ev.target.closest(assetTextSel); if (f) assetsModule.updateField(f, { renderList: false });
        });
        on('#tab-assets', 'change', (ev) => {
          const s = ev.target.closest('[data-asset-base-currency]'); if (s) { assetsModule.updateSetting(s, { renderList: false }); return; }
          const f = ev.target.closest('[data-asset-field]'); if (f) assetsModule.updateField(f, { renderList: !f.matches(assetTextSel) });
        });
      }

      async function init(options = {}) {
        feedbackModule.setLoading(false);
        for (const id of ['#data-modal', '#add-std-modal', '#defaults-modal']) feedbackModule.setElVisible($(id), false);
        service.bindEvents(); networkModule.runNetworkCheck();
        try { state.meta = await apiModule.api('/api/meta', { timeout: 30000 }); }
        catch (err) { feedbackModule.toast(`无法连接后端服务：${err.message}`, 'error'); sharedModule.setText('#month-label', '连接失败'); return; }

        standardsModule.resetStandardsToDefault();
        state.customLocations = []; state.customCurrencies = {}; state.editingDefaults = false; state.defaultsDraft = null;
        standardsEditorModule.syncStandardsModeUI();
        const now = new Date(); state.year = now.getFullYear(); state.month = now.getMonth() + 1;

        let monthBundle = null, globalDoc = null;
        try { [monthBundle, globalDoc] = await Promise.all([apiModule.api('/api/months', { timeout: 15000 }), apiModule.api('/api/global', { timeout: 15000 })]); }
        catch (err) {
          persistenceModule.runtime.serverStateReady = false;
          console.warn('读取服务器 v2 实体失败，回退到本机缓存', err);
          feedbackModule.toast(`读取项目状态失败：${err.message}。已回退到浏览器缓存；服务器恢复前无法安全保存。`, 'error');
        }
        let selectedMonth = null;
        if (monthBundle && globalDoc) {
          selectedMonth = persistenceModule.applyServerData(monthBundle, globalDoc);
          const damaged = Object.keys(monthBundle.errors || {});
          if (damaged.length) feedbackModule.toast(`${damaged.length} 个月份文件损坏，已从页面隔离；请在 backups/ 中核对可恢复快照。`, 'error');
          for (const draft of await persistenceModule.recoveryDrafts()) {
            const time = draft.bundle.updatedAt ? new Date(draft.bundle.updatedAt).toLocaleString() : '';
            if (!window.confirm(`检测到尚未同步的草稿 ${time}\n${persistenceModule.recoveryDescription(draft.bundle)}\n是否将这些修改恢复到服务器？取消会保留草稿并使用服务器版本。`)) continue;
            if (persistenceModule.applyLocalRecovery(draft.bundle) && !(await persistenceModule.persist('now'))) break;
            await persistenceModule.retireRecoveryDraft(draft);
          }
          persistenceModule.writeLocalCache(persistenceModule.snapshotBundle());
        } else {
          persistenceModule.runtime.serverStateReady = false;
          selectedMonth = persistenceModule.applyOfflineBundle(persistenceModule.readLocalBundle());
        }
        if (selectedMonth && /^\d{4}-\d{2}$/.test(selectedMonth)) {
          const [sy, sm] = selectedMonth.split('-').map(Number);
          if (sy >= 2000 && sy <= 2100 && sm >= 1 && sm <= 12) { state.year = sy; state.month = sm; }
        }
        state.annualYear = new Date().getFullYear();
        monthlyModule.applyMonthOptions(monthlyModule.monthKey()); monthlyModule.syncOptionsUI();
        const restoredOverrides = standardsModule.loadOverrides();
        subscriptionsModule.syncCurrentMonth(); state.calcResult = resultsModule.loadResultForMonth(monthlyModule.monthKey());
        standardsViewModule.renderStandards(); subscriptionsModule.render(); assetsModule.render();
        calendarModule.renderLocChips(); travelModule.renderTravelPicker(); navigationModule.renderNavigation();
        service.renderAll();
        if (state.calcResult) resultsModule.renderResult(); else resultsModule.clearResult();
        const firstLoc = locationsModule.allLocations()[0]; if (firstLoc) calendarModule.selectLocation(firstLoc.key);
        if (restoredOverrides || Object.values(itineraryModule.currentItinerary()).some((r) => r.length > 0) || state.calcResult) {
          feedbackModule.toast(`已恢复${state.year}年${state.month}月数据（行程/标准修改/计算选项/结果）`, 'info');
        }
        if (state.meta.warnings?.length) feedbackModule.toast(state.meta.warnings[0], 'error');
        if (!options.skipAutomaticUpdates) {
          annualModule.renderAnnualBudget(); await annualModule.loadAnnualRates();
          await annualModule.calculateAnnualBudget({ automatic: true }); await monthlyModule.calculate({ automatic: true });
        }
      }

      return Object.assign(service, { switchTab, renderAll, bindEvents, init });
    },
  });
})(window.BudgetModules || (window.BudgetModules = Object.create(null)));
