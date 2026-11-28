/* Monthly result snapshots, stale status, and detail tables.
 * Cross-module calls are injected by web/js/app.js. Each module exports its own interface.
 */
(function register(registry) {
  'use strict';
  registry.results = Object.freeze({
    dependencies: Object.freeze(["locations","monthly","shared","state"]),
    create({ locations: locationsModule, monthly: monthlyModule, shared: sharedModule, state: stateModule }, service = {}) {
      const { state } = stateModule;
      const BUDGET_MODEL = 'subscription-fixed-monthly-equivalent-v2';

      /** Build a read-only results index for the dashboard from v2 month entities. */
      function loadResultsMap() {
        return Object.fromEntries(Object.entries(state.monthsByKey || {})
          .filter(([, entity]) => entity && entity.result)
          .map(([key, entity]) => [key, entity.result]));
      }

      /** Keep the old result for reference after input changes and mark it stale so the dashboard excludes it. */
      function markCurrentResultStale(reason = 'Budget standards, itinerary, or calculation options changed.') {
        const entity = state.monthsByKey[monthlyModule.monthKey()];
        const result = entity && entity.result;
        if (!result || typeof result !== 'object' || !result.summary) return false;
        if (result.stale) return false;
        result.stale = true;
        result.staleReason = reason;
        result.staleAt = new Date().toISOString();
        if (state.calcResult) state.calcResult = result;
        return true;
      }

      function loadResultForMonth(key) {
        const result = service.loadResultsMap()[key] || null;
        if (result && result.budgetModel !== BUDGET_MODEL) {
          result.stale = true;
          // Saved legacy results keep the canonical reason. The warning is translated when rendered.
          result.staleReason = '固定预算来源已改为订阅月均汇总';
        }
        return result;
      }

      /* --------------------------------------------------------------------------
       * Calculation results
       * ------------------------------------------------------------------------ */
      const DAILY_DETAIL_HEADERS = ['Location', 'Type', 'Currency', 'Daily Budget', 'Days', 'Local Amount', 'CNY Equivalent'];

      const FIXED_DETAIL_HEADERS = ['Region / Location', 'Type', 'Currency', 'Local Monthly Amount', 'Avg. Rate', 'CNY Equivalent'];
      // Saved results retain the original type values. Translate them in the detail tables.
      const DETAIL_TYPE_LABELS = new Map([
        ['可变预算', 'Variable Budget'],
        ['旅居每日预算', 'Daily Travel Budget'],
        ['固定预算', 'Fixed Budget'],
        ['旅居一次性费用', 'One-Time Travel Cost'],
      ]);
      const STALE_REASON_LABELS = new Map([
        ['预算标准、行程或计算选项已更改', 'Budget standards, itinerary, or calculation options changed.'],
        ['固定预算来源已改为订阅月均汇总', 'Fixed budgets now use monthly subscription averages.'],
        ['月份输入已更新，请重新计算', 'Monthly inputs changed.'],
        ['数据已从备份恢复，请重新计算以确认当前行情', 'The data was restored from a backup.'],
      ]);
      const SAVED_WARNING_LABELS = [
        [/^旅居选择仅包含 (\d+) 个地点，已排除 (\d+) 天未选中的旅居行程$/,
          'Travel is limited to $1 selected locations. Excluded $2 days at unselected locations.'],
        [/^未勾选「包含旅居」，已排除 (\d+) 天旅居行程及其单次费用$/,
          'Include travel is off. Excluded $1 travel days and their one-time costs.'],
        [/^已自动合并 (\d+) 天重复行程（同地点重叠日期只计一次）$/,
          'Combined $1 duplicate itinerary days. Overlapping dates at the same location count once.'],
        [/^(\d{4}-\d{2}) 月首日暂无可用行情，已使用 (\d{4}-\d{2}) 月平均汇率计算$/,
          'No exchange rates were available on the first day of $1. This calculation uses the average rates for $2.'],
      ];

      function displayWarning(warning) {
        return SAVED_WARNING_LABELS.reduce(
          (text, [pattern, label]) => text.replace(pattern, label), String(warning ?? '')
        );
      }

      function buildTable(container, headers, rows, numericCols = [], options = {}) {
        if (!container) return;
        if (!rows.length) {
          container.innerHTML = `<p class="empty">${sharedModule.esc(options.empty || 'No data')}</p>`;
          return;
        }
        const th = headers.map((h, i) =>
          `<th class="${numericCols.includes(i) ? 'num' : ''}">${sharedModule.esc(h)}</th>`).join('');
        const trs = rows.map((row) => `<tr>${row.map((cell, i) =>
          `<td class="${numericCols.includes(i) ? 'num' : ''}">${sharedModule.esc(cell)}</td>`).join('')}</tr>`).join('');
        container.innerHTML = `<table class="detail-table"><thead><tr>${th}</tr></thead><tbody>${trs}</tbody></table>`;
      }

      /** Use the residence region label for region keys and the location label for other keys. */
      function detailPlaceName(key) {
        return (key === 'Mainland' || key === 'Overseas') ? locationsModule.regionName(key) : locationsModule.displayLocationName(key);
      }

      /** Convert a daily budget row for residence or travel to table cells. Each day uses its own rate.
       *  The Currency column provides the unit for the amounts. */
      function dailyDetailRow(d) {
        return [
          service.detailPlaceName(d.location), DETAIL_TYPE_LABELS.get(d.type) ?? d.type, d.currency,
          sharedModule.fmtMoney(d.daily_standard_local),
          d.day_count,
          sharedModule.fmtMoney(d.variable_cost_local),
          `¥ ${sharedModule.fmtMoney(d.variable_cost_rmb)}`,
        ];
      }

      /** Convert a fixed budget or one-time travel row to table cells. */
      function fixedDetailRow(d) {
        return [
          service.detailPlaceName(d.location), DETAIL_TYPE_LABELS.get(d.type) ?? d.type, d.currency,
          sharedModule.fmtMoney(d.local_cost),
          (d.avg_rate == null ? '-' : Number(d.avg_rate).toFixed(4)),
          `¥ ${sharedModule.fmtMoney(d.rmb_cost)}`,
        ];
      }

      /** Identify extra budget rows in legacy results that only have fixed_details. */
      function isExtraDetail(d) {
        return !!d && (d.type === '额外预算' || d.location === 'Extra');
      }

      /** Split fixed and extra budget details. Use row types for old results without extra_details. */
      function splitFixedExtraDetails(r) {
        const all = Array.isArray(r && r.fixed_details) ? r.fixed_details : [];
        const declared = Array.isArray(r && r.extra_details) ? r.extra_details : [];
        return {
          fixed: all.filter((d) => !service.isExtraDetail(d)),
          extra: declared.length ? declared : all.filter((d) => service.isExtraDetail(d)),
        };
      }

      function renderResult() {
        const r = state.calcResult;
        if (!r) return;
        const s = r.summary;
        const total = Number(s['总预算(人民币)']);
        const resultMonth = String(s['计算月份'] || '').replace(/^(\d{4})年(\d{1,2})月$/,
          (_, year, month) => `${year}-${sharedModule.pad2(month)}`);

        // Current budgets have variable and fixed amounts. Any extra amount from an old result is shown for reference.
        const split = service.splitFixedExtraDetails(r);
        const sumRmb = (rows) => rows.reduce((acc, d) => acc + (Number(d.rmb_cost) || 0), 0);
        const numOrNull = (v) => (Number.isFinite(Number(v)) ? Number(v) : null);
        const round2 = (v) => Math.round(Number(v) * 100) / 100;

        const onceRmb = numOrNull(s['固定费用合计(人民币)']);       // Fixed, extra, and one-time travel costs.
        const declaredExtraRmb = numOrNull(s['额外预算合计(人民币)']);
        const extraRmb = split.extra.length
          ? (declaredExtraRmb === null ? sumRmb(split.extra) : declaredExtraRmb)
          : 0;
        // Fixed and extra amounts sum to the fixed cost total. Add the variable amount to get the overall total.
        const fixedRmb = onceRmb === null ? sumRmb(split.fixed) : round2(onceRmb - extraRmb);
        const variableRmb = (() => {
          const fromSummary = numOrNull(s['可变费用合计(人民币)']);
          return fromSummary === null ? sumRmb(r.daily_details || []) : fromSummary;
        })();

        sharedModule.$('#result-title').textContent = `Results · ${sharedModule.esc(resultMonth)}`;
        sharedModule.$('#result-summary').innerHTML = `
          <div class="hero">
            <div class="hero-label">Monthly Budget Total</div>
            <div class="hero-amount">¥ ${sharedModule.fmtMoney(total)}</div>
            <div class="hero-pills">
              <span>Variable ¥ ${sharedModule.fmtMoney(variableRmb)}</span>
              <span>Fixed ¥ ${sharedModule.fmtMoney(fixedRmb)}</span>
              ${extraRmb > 0 ? `<span>Legacy extra ¥ ${sharedModule.fmtMoney(extraRmb)}</span>` : ''}
              <span>${sharedModule.esc(locationsModule.regionName(s['居住区域']))} · ${sharedModule.esc(resultMonth)}</span>
            </div>
          </div>`;

        const warns = sharedModule.$('#result-warnings');
        const staleReason = STALE_REASON_LABELS.get(r.staleReason) || r.staleReason || 'Budget inputs changed.';
        const resultWarnings = r.stale
          ? [`Saved result needs recalculation before it can be used for monthly comparison. ${staleReason}`, ...(r.warnings || [])]
          : (r.warnings || []);
        warns.innerHTML = resultWarnings.map((w) =>
          `<div class="warn-item">⚠ ${sharedModule.esc(displayWarning(w))}</div>`).join('');

        // Keep stale results visible for reference with their status.
        const meta = sharedModule.$('#result-meta');
        if (meta) {
          if (r.stale) {
            meta.textContent = `⚠ This result was saved before the inputs changed${r.savedAt ? ` (${r.savedAt})` : ''}`;
          } else {
            meta.textContent = r.savedAt
              ? `✓ Monthly result saved to project data (${r.savedAt})`
              : '✓ Monthly result saved to project data';
          }
        }

        // Show daily budgets and fixed budgets, including monthly subscription averages and one-time travel costs.
        service.buildTable(
          sharedModule.$('#daily-details-table'),
          DAILY_DETAIL_HEADERS,
          (Array.isArray(r.daily_details) ? r.daily_details : []).map(service.dailyDetailRow),
          [3, 4, 5, 6],
          { empty: 'No itinerary details this month. Add dates in Itinerary first.' }
        );

        service.buildTable(
          sharedModule.$('#fixed-details-table'),
          FIXED_DETAIL_HEADERS,
          split.fixed.map(service.fixedDetailRow),
          [3, 4, 5],
          { empty: 'No fixed budget details for this month.' }
        );

        service.setDetailTotal('#daily-details-total', variableRmb);
        service.setDetailTotal('#fixed-details-total', fixedRmb);
      }

      /** Show the detail total beside the card heading. */
      function setDetailTotal(selector, amount) {
        const el = sharedModule.$(selector);
        if (el) el.textContent = `¥ ${sharedModule.fmtMoney(amount)}`;
      }

      /** Clear the results and show the empty state. */
      function clearResult() {
        state.calcResult = null;
        const title = sharedModule.$('#result-title');
        if (title) title.textContent = 'Results';
        const meta = sharedModule.$('#result-meta');
        if (meta) meta.textContent = '';
        const summary = sharedModule.$('#result-summary');
        if (summary) summary.innerHTML = `<div class="empty-card">
          <div class="empty-title">No results yet</div>
          <p>Add an itinerary to update the budget automatically, or use Update Budget to refresh it.</p>
        </div>`;
        const warns = sharedModule.$('#result-warnings');
        if (warns) warns.innerHTML = '';
        const d = sharedModule.$('#daily-details-table');
        if (d) d.innerHTML = '';
        const f = sharedModule.$('#fixed-details-table');
        if (f) f.innerHTML = '';
        ['#daily-details-total', '#fixed-details-total'].forEach((sel) => {
          const el = sharedModule.$(sel);
          if (el) el.textContent = '';
        });
      }

      Object.assign(service, {
        BUDGET_MODEL,
        DAILY_DETAIL_HEADERS,
        FIXED_DETAIL_HEADERS,
        loadResultsMap,
        markCurrentResultStale,
        loadResultForMonth,
        buildTable,
        detailPlaceName,
        dailyDetailRow,
        fixedDetailRow,
        isExtraDetail,
        splitFixedExtraDetails,
        renderResult,
        setDetailTotal,
        clearResult,
      });

      return service;
    },
  });
})(window.BudgetModules || (window.BudgetModules = Object.create(null)));
