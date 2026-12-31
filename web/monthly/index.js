/* 月份选项、切换及月度计算请求。 */
(function register(registry) {
  'use strict';
  registry.monthly = Object.freeze({
    dependencies: Object.freeze(["analysis","http","calendar","feedback","itinerary","locations","navigation","network","persistence","results","shared","standards","standardsEditor","standardsView","state","subscriptions","travel"]),
    create({ analysis, http, calendar, feedback, itinerary, locations, navigation, network, persistence, results, shared, standards, standardsEditor, standardsView, state: stateModule, subscriptions, travel }, service = {}) {
      const { state } = stateModule;
      const monthKey = () => `${state.year}-${shared.pad2(state.month)}`;
      const defaultMonthOptions = () => ({ region: 'Mainland', includeTravel: false, travelSelected: null });
      function snapshotMonthOptions(markSaved) {
        const o = { region: state.region === 'Overseas' ? 'Overseas' : 'Mainland', includeTravel: !!state.includeTravel, travelSelected: state.travelSelected === null ? null : Array.from(state.travelSelected) };
        const prev = state.monthsByKey[monthKey()]?.options;
        if (markSaved) o.savedAt = new Date().toISOString();
        else if (prev?.savedAt) o.savedAt = prev.savedAt;
        return o;
      }
      function saveMonthOptions(markSaved) {
        if (!state.year || !state.month) return;
        persistence.ensureLocalMonthDraft(monthKey()).options = snapshotMonthOptions(markSaved);
      }
      function applyMonthOptions(key) {
        const saved = state.monthsByKey[key]?.options;
        const opt = saved && typeof saved === 'object' ? saved : defaultMonthOptions();
        state.region = opt.region === 'Overseas' ? 'Overseas' : 'Mainland';
        state.includeTravel = !!opt.includeTravel;
        state.travelSelected = Array.isArray(opt.travelSelected) ? new Set(opt.travelSelected) : null;
      }
      function updateTravelUiVisibility() {
        const on = !!state.includeTravel, chk = shared.$('#chk-include-travel'), picker = shared.$('#travel-picker-wrap');
        if (chk) chk.checked = on;
        if (picker) picker.hidden = !on;
        if (!on) { const m = shared.$('#travel-picker-menu'); if (m) m.hidden = true; shared.setHtml('#tp-list', ''); }
        feedback.setElVisible(shared.$('#loc-group-travel'), on);
        if (!on && state.activeLocation && locations.locationCategory(state.activeLocation) === 'travel') {
          const first = locations.allLocations().find((l) => l.category !== 'travel');
          if (first) state.activeLocation = first.key;
        }
        standardsView.renderTravelStandardsBlock();
      }
      function syncOptionsUI() {
        shared.$$('#region-seg .seg-btn').forEach((b) => b.classList.toggle('active', b.dataset.region === state.region));
        const chk = shared.$('#chk-include-travel'); if (chk) chk.checked = !!state.includeTravel;
        updateTravelUiVisibility();
      }
      const hasMonthData = (key) => !!state.monthsByKey?.[key];
      const confirmMonthCreation = (y, m) => window.confirm(`是否要新增${y}年${shared.pad2(m)}月的预算数据？`);
      async function calculate(options = {}) {
        const auto = !!options?.automatic;
        if (state.busy) return false;
        const reqKey = monthKey(), entity = state.monthsByKey[reqKey];
        if (!entity || !Object.values(entity.itinerary || {}).some((r) => r.length)) {
          if (!auto) { feedback.toast('请先在「行程安排」中添加行程', 'warn'); navigation.openBudgetTab('itinerary'); }
          return false;
        }
        state.busy = true;
        if (!auto) feedback.setLoading(true, '正在更新预算（需获取当月汇率，首次拉取可能需要数秒）…');
        try {
          if (!(await persistence.persist('now'))) throw new Error('月份输入尚未可靠保存，请检查冲突提示后重试');
          const res = await http.api(`/api/months/${encodeURIComponent(reqKey)}/calculate`, { method: 'POST', body: { base_revision: state.monthsByKey[reqKey].revision }, timeout: 180000 });
          if (!state.monthsByKey[reqKey] || !persistence.acceptSavedMonth(res.month, {}, reqKey)) return false;
          const result = state.monthsByKey[reqKey].result;
          if (monthKey() === reqKey) { state.calcResult = result; results.renderResult(); if (!auto) navigation.openBudgetTab('result'); }
          if (result?.stale) { feedback.toast('计算期间月份输入已修改，请重新计算', 'warn'); return false; }
          if (!auto) feedback.toast('预算已按当前月份修订计算并保存', 'success');
          return true;
        } catch (err) {
          const msg = err.code === 'STATE_CONFLICT' ? '计算期间月份输入发生变化，旧结果未保存；请重新计算' : err.message;
          feedback.toast(auto ? `自动更新月度预算失败：${msg}` : msg, 'error');
          network.maybeShowNetworkWarning(err.message);
          return false;
        } finally { state.busy = false; if (!auto) feedback.setLoading(false); }
      }
      function renderMonthContext({ resetManualDates = true } = {}) {
        shared.setText('#month-label', `${state.year}年${shared.pad2(state.month)}月`);
        subscriptions.render(); syncOptionsUI();
        shared.setText('#itinerary-month', `${state.year}年${state.month}月`);
        calendar.renderCalendar(); itinerary.renderItinerary();
        if (resetManualDates) calendar.updateManualDefaults();
        navigation.refreshDashboard();
      }
      function switchMonthData(options) {
        applyMonthOptions(monthKey());
        standards.resetStandardsToDefault(); state.customLocations = []; state.customCurrencies = {};
        standards.loadOverrides(); subscriptions.syncCurrentMonth();
        state.calcResult = results.loadResultForMonth(monthKey());
        standardsView.renderStandards(); calendar.renderLocChips(); travel.renderTravelPicker();
        if (state.calcResult) results.renderResult(); else results.clearResult();
        renderMonthContext(options);
      }
      function renderSubscriptionChange(key) {
        if (key === monthKey()) {
          subscriptions.render(); standardsView.renderFixedStandardsBlock();
          state.calcResult = results.loadResultForMonth(key);
          if (state.calcResult) results.renderResult(); else results.clearResult();
        }
        if (state.activeSection === 'dashboard' && state.activeDashboardTab === 'analysis') analysis.renderAnalysis();
      }
      function onDefaultsMetaRefreshed() {
        subscriptions.refreshDefaultControls();
        standardsEditor.updateDefaultsHint();
      }
      async function navigateToMonth(year, month) {
        if (year < 2000 || year > 2100) { feedback.toast('超出支持年份范围（2000-2100）', 'warn'); return false; }
        if (year === state.year && month === state.month) return true;
        const targetKey = `${year}-${shared.pad2(month)}`, creates = !hasMonthData(targetKey);
        if (creates && standardsEditor.runtime.defaultsSaveInFlight) {
          feedback.toast('正在保存默认配置，请稍后再新建月份', 'warn');
          return false;
        }
        if (creates && !service.confirmMonthCreation(year, month)) return false;
        if (hasMonthData(monthKey()) && !(await persistence.persist('now'))) return false;
        if (creates) {
          try { persistence.acceptSavedMonth(await persistence.requestMonthCreation(targetKey)); }
          catch (err) { feedback.toast(`新增月份失败：${err.message}`, 'error'); return false; }
        }
        state.year = year; state.month = month; state.calSel = { start: null, end: null };
        service.switchMonthData(); persistence.saveSelection(targetKey);
        return true;
      }
      function changeMonth(delta) {
        let m = state.month + delta, y = state.year;
        if (m < 1) { m = 12; y -= 1; } else if (m > 12) { m = 1; y += 1; }
        return service.navigateToMonth(y, m);
      }
      const goThisMonth = () => { const n = new Date(); return service.navigateToMonth(n.getFullYear(), n.getMonth() + 1); };
      return Object.assign(service, {
        monthKey, defaultMonthOptions, snapshotMonthOptions, saveMonthOptions, applyMonthOptions,
        syncOptionsUI, hasMonthData, confirmMonthCreation, updateTravelUiVisibility, calculate,
        switchMonthData, renderMonthContext, renderSubscriptionChange, onDefaultsMetaRefreshed, navigateToMonth, changeMonth, goThisMonth,
      });
    },
  });
})(window.BudgetModules || (window.BudgetModules = Object.create(null)));
