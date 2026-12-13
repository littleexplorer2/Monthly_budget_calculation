/* 月度结果快照、过期状态和明细表格。 */
(function register(registry) {
  'use strict';
  registry.results = Object.freeze({
    dependencies: Object.freeze(["locations","monthly","shared","state"]),
    create({ locations, monthly, shared, state: stateModule }, service = {}) {
      const { state } = stateModule;
      const BUDGET_MODEL = 'subscription-fixed-monthly-equivalent-v2';
      const DAILY_DETAIL_HEADERS = ['地点', '类型', '币种', '每日预算(当地)', '天数', '当地金额', '折合人民币'];
      const FIXED_DETAIL_HEADERS = ['区域/地点', '类型', '币种', '当地月额', '平均汇率', '折合人民币'];
      const isResultStale = (r) => !!(r && (r.stale || r.budgetModel !== BUDGET_MODEL));
      const loadResultsMap = () => Object.fromEntries(Object.entries(state.monthsByKey || {}).filter(([, e]) => e?.result).map(([k, e]) => [k, e.result]));
      function markCurrentResultStale(reason = '预算标准、行程或计算选项已更改') {
        const res = state.monthsByKey[monthly.monthKey()]?.result;
        if (!res || typeof res !== 'object' || !res.summary || res.stale) return false;
        Object.assign(res, { stale: true, staleReason: reason, staleAt: new Date().toISOString() });
        if (state.calcResult) {
          state.calcResult = res;
          renderResultStatus(res);
        }
        return true;
      }
      function loadResultForMonth(key) {
        const res = service.loadResultsMap()[key] || null;
        if (res && res.budgetModel !== BUDGET_MODEL) Object.assign(res, { stale: true, staleReason: '固定预算来源已改为订阅月均汇总' });
        return res;
      }
      function buildTable(container, headers, rows, numCols = [], opts = {}) {
        if (!container) return;
        if (!rows.length) { container.innerHTML = `<p class="empty">${shared.esc(opts.empty || '无数据')}</p>`; return; }
        const th = headers.map((h, i) => `<th class="${numCols.includes(i) ? 'num' : ''}">${shared.esc(h)}</th>`).join('');
        const trs = rows.map((row) => `<tr>${row.map((c, i) => `<td class="${numCols.includes(i) ? 'num' : ''}">${shared.esc(c)}</td>`).join('')}</tr>`).join('');
        container.innerHTML = `<table class="detail-table"><thead><tr>${th}</tr></thead><tbody>${trs}</tbody></table>`;
      }
      const detailPlaceName = (k) => (k === 'Mainland' || k === 'Overseas') ? locations.regionName(k) : locations.locName(k);
      const dailyDetailRow = (d) => [service.detailPlaceName(d.location), d.type, d.currency, shared.fmtMoney(d.daily_standard_local), d.day_count, shared.fmtMoney(d.variable_cost_local), `¥ ${shared.fmtMoney(d.variable_cost_rmb)}`];
      const fixedDetailRow = (d) => [service.detailPlaceName(d.location), d.type, d.currency, shared.fmtMoney(d.local_cost), d.avg_rate == null ? '-' : Number(d.avg_rate).toFixed(4), `¥ ${shared.fmtMoney(d.rmb_cost)}`];
      const isExtraDetail = (d) => !!(d && (d.type === '额外预算' || d.location === 'Extra'));
      function splitFixedExtraDetails(r) {
        const all = Array.isArray(r?.fixed_details) ? r.fixed_details : [];
        const decl = Array.isArray(r?.extra_details) ? r.extra_details : [];
        return { fixed: all.filter((d) => !service.isExtraDetail(d)), extra: decl.length ? decl : all.filter((d) => service.isExtraDetail(d)) };
      }
      const setDetailTotal = (sel, amt) => shared.setText(sel, `¥ ${shared.fmtMoney(amt)}`);
      function renderResultStatus(r) {
        const warns = r.stale ? [`旧结果：${r.staleReason || '预算输入已更改'}，请重新计算后再用于月度比较。`, ...(r.warnings || [])] : (r.warnings || []);
        shared.setHtml('#result-warnings', warns.map((w) => `<div class="warn-item">${shared.esc(w)}</div>`).join(''));
        shared.setText('#result-meta', r.stale ? `输入已变更，当前展示为此前保存的旧结果${r.savedAt ? `（${r.savedAt}）` : ''}` : `已保存至本地数据${r.savedAt ? `（${r.savedAt}）` : ''}`);
      }
      function renderResult() {
        const r = state.calcResult;
        if (!r) return;
        const s = r.summary, total = Number(s['总预算(人民币)']), split = service.splitFixedExtraDetails(r);
        const sumRmb = (rows) => rows.reduce((a, d) => a + (Number(d.rmb_cost) || 0), 0);
        const numOrNull = (v) => (Number.isFinite(Number(v)) ? Number(v) : null);
        const onceRmb = numOrNull(s['固定费用合计(人民币)']), declExtra = numOrNull(s['额外预算合计(人民币)']);
        const extraRmb = split.extra.length ? (declExtra === null ? sumRmb(split.extra) : declExtra) : 0;
        const fixedRmb = onceRmb === null ? sumRmb(split.fixed) : Math.round((onceRmb - extraRmb) * 100) / 100;
        const varRmb = numOrNull(s['可变费用合计(人民币)']) ?? sumRmb(r.daily_details || []);
        shared.setText('#result-title', `计算结果 · ${s['计算月份'] || ''}`);
        shared.setHtml('#result-summary', `<div class="hero"><div class="hero-label">本月总预算</div><div class="hero-amount">¥ ${shared.fmtMoney(total)}</div><div class="hero-pills"><span>可变 ¥ ${shared.fmtMoney(varRmb)}</span><span>固定 ¥ ${shared.fmtMoney(fixedRmb)}</span>${extraRmb > 0 ? `<span>旧额外 ¥ ${shared.fmtMoney(extraRmb)}</span>` : ''}<span>${shared.esc(locations.regionName(s['居住区域']))} · ${shared.esc(s['计算月份'] || '')}</span></div></div>`);
        renderResultStatus(r);
        service.buildTable(shared.$('#daily-details-table'), DAILY_DETAIL_HEADERS, (Array.isArray(r.daily_details) ? r.daily_details : []).map(service.dailyDetailRow), [3, 4, 5, 6], { empty: '本月还没有行程明细，请先在「行程安排」里添加行程' });
        service.buildTable(shared.$('#fixed-details-table'), FIXED_DETAIL_HEADERS, split.fixed.map(service.fixedDetailRow), [3, 4, 5], { empty: '本月没有固定预算明细' });
        service.setDetailTotal('#daily-details-total', varRmb);
        service.setDetailTotal('#fixed-details-total', fixedRmb);
      }
      function clearResult() {
        state.calcResult = null;
        shared.setText('#result-title', '计算结果'); shared.setText('#result-meta', '');
        shared.setHtml('#result-summary', '<div class="empty-card"><div class="empty-title">还没有计算结果</div><p>请先添加行程；系统会自动更新预算，也可使用上方「更新预算」按钮手动刷新。</p></div>');
        for (const sel of ['#result-warnings', '#daily-details-table', '#fixed-details-table']) shared.setHtml(sel, '');
        for (const sel of ['#daily-details-total', '#fixed-details-total']) shared.setText(sel, '');
      }
      return Object.assign(service, {
        BUDGET_MODEL, DAILY_DETAIL_HEADERS, FIXED_DETAIL_HEADERS, isResultStale,
        loadResultsMap, markCurrentResultStale, loadResultForMonth, buildTable, detailPlaceName,
        dailyDetailRow, fixedDetailRow, isExtraDetail, splitFixedExtraDetails, renderResult, setDetailTotal, clearResult,
      });
    },
  });
})(window.BudgetModules || (window.BudgetModules = Object.create(null)));
