/* 独立年度输入、汇率请求和年度结果展示。 */
(function register(registry) {
  'use strict';
  registry.annual = Object.freeze({
    dependencies: Object.freeze(["http","feedback","locations","network","persistence","shared","state"]),
    create({ http, feedback, locations, network, persistence, shared, state: stateModule }, service = {}) {
      const { state } = stateModule;
      let annualBusy = false;
      const annualYearKey = () => String(state.annualYear || new Date().getFullYear());
      function annualBudgetAmounts() {
        const y = annualYearKey();
        if (!state.annualBudgetsByYear || typeof state.annualBudgetsByYear !== 'object') state.annualBudgetsByYear = {};
        if (!state.annualBudgetsByYear[y] || typeof state.annualBudgetsByYear[y] !== 'object') state.annualBudgetsByYear[y] = {};
        return state.annualBudgetsByYear[y];
      }
      const annualCurrencies = () => locations.orderedCurrencies(['CNY', 'HKD', 'USD']);
      const availableAnnualYears = () => { const now = new Date().getFullYear(); return Array.from({ length: now - 1999 }, (_, i) => now - i); };
      function fillAnnualYearSelect() {
        const sel = shared.$('#annual-year');
        if (!sel) return;
        const years = availableAnnualYears();
        if (!years.includes(Number(state.annualYear))) state.annualYear = years[0];
        sel.innerHTML = years.map((y) => `<option value="${y}">${y}年</option>`).join('');
        sel.value = String(state.annualYear);
      }
      const annualRateStat = (curr) => (state.annualRatesData && state.annualRatesYear === annualYearKey() ? state.annualRatesData.stats?.[curr] || null : null);
      const annualResultForYear = () => { const r = state.annualResultsByYear?.[annualYearKey()] || null; return r && !r.stale ? r : null; };
      function renderAnnualBudget() {
        fillAnnualYearSelect();
        const rowsHost = shared.$('#annual-budget-rows');
        if (!rowsHost) return;
        const year = annualYearKey(), amounts = service.annualBudgetAmounts();
        const stored = state.annualResultsByYear?.[year] || null, result = annualResultForYear();
        const resultRows = new Map((result?.details || []).map((r) => [r.currency, r]));
        const rateCtx = result || (state.annualRatesData && state.annualRatesYear === year ? state.annualRatesData : null);
        const errors = rateCtx?.errors || {};
        shared.setText('#annual-budget-title', `${year}年 全年预算计算`);
        shared.setText('#annual-budget-range', rateCtx?.start_date && rateCtx?.requested_through
          ? `${rateCtx.start_date} 至 ${rateCtx.requested_through}；最新可用收盘日 ${rateCtx.observed_through || '暂无'}`
          : `将读取 ${year} 年实际交易日收盘汇率`);
        rowsHost.innerHTML = service.annualCurrencies().map((curr) => {
          const row = resultRows.get(curr);
          const stat = (row?.average_rate != null ? { average: row.average_rate, observation_count: row.observation_count || 0 } : null) || annualRateStat(curr);
          const err = errors[curr], amt = Number(amounts[curr]);
          return `<tr data-annual-row="${shared.esc(curr)}"><td><strong>${shared.esc(locations.currencyName(curr))}</strong> <span class="muted">${shared.esc(curr)}</span></td>`
            + `<td class="num"><input type="number" min="0" step="any" inputmode="decimal" data-annual-currency="${shared.esc(curr)}" aria-label="${shared.esc(curr)} 全年当地金额" value="${Number.isFinite(amt) ? amt : 0}"></td>`
            + `<td class="num ${err ? 'rate-missing' : ''}" data-annual-rate>${shared.esc(stat ? Number(stat.average).toFixed(6) : (err ? '获取失败' : '—'))}</td>`
            + `<td class="num">${shared.esc(stat ? `${stat.observation_count} 日` : '—')}</td>`
            + `<td class="num" data-annual-cny>${shared.esc(row ? `¥ ${shared.fmtMoney(row.cny_amount)}` : '待计算')}</td></tr>`;
        }).join('');
        const total = result?.summary ? Number(result.summary['全年预算合计(人民币)']) : NaN;
        shared.setText('#annual-budget-total', Number.isFinite(total) ? `¥ ${shared.fmtMoney(total)}` : '¥ —');
        shared.setText('#annual-budget-meta', result
          ? `已计算至 ${result.observed_through || result.requested_through || '最新收盘日'}${result.calculatedAt ? ` · ${result.calculatedAt}` : ''}`
          : (stored?.stale ? `${stored.staleReason || '全年输入或汇率已变化'}，请重新计算` : '输入各币种全年金额后计算'));
        const errCurrs = Object.keys(errors), note = shared.$('#annual-budget-note');
        if (note) {
          note.textContent = errCurrs.length ? `以下币种暂时缺少收盘汇率：${errCurrs.join(', ')}。其金额为 0 时不影响总额；非 0 时将拒绝计算。` : '非交易日不填充；年平均按 Yahoo Finance 实际 Close 观测直接求算术平均。';
          note.classList.toggle('is-warning', !!errCurrs.length);
        }
        const status = shared.$('#annual-budget-status');
        if (status) { status.textContent = state.annualLoading ? '正在获取汇率…' : (result ? '已计算' : (stored?.stale ? '待重新计算' : '待计算')); status.classList.toggle('dirty', !result && !state.annualLoading); }
        const btn = shared.$('#btn-calculate-annual'); if (btn) btn.disabled = !!state.annualLoading;
      }
      function invalidateAnnualResult(reason = '全年金额已修改') {
        const existing = state.annualResultsByYear?.[annualYearKey()];
        if (existing && typeof existing === 'object') Object.assign(existing, { stale: true, staleReason: reason, staleAt: new Date().toISOString() });
        shared.$$('#annual-budget-rows [data-annual-cny]').forEach((c) => { c.textContent = '待计算'; });
        shared.setText('#annual-budget-total', '¥ —'); shared.setText('#annual-budget-meta', '金额已修改，请重新计算');
        const st = shared.$('#annual-budget-status'); if (st) { st.textContent = '待重新计算'; st.classList.add('dirty'); }
      }
      function annualRatesDifferFromResult(rates, result) {
        if (!rates || !result) return false;
        if ((rates.requested_through || null) !== (result.requested_through || null) || (rates.observed_through || null) !== (result.observed_through || null)) return true;
        for (const row of result.details || []) {
          if (!Number(row.amount)) continue;
          const st = rates.stats?.[row.currency];
          if (!st || Math.abs(Number(st.average) - Number(row.average_rate)) > 1e-12 || Number(st.observation_count) !== Number(row.observation_count || 0)) return true;
        }
        return false;
      }
      async function loadAnnualRates(force = false) {
        const year = annualYearKey();
        if (state.annualLoading && state.annualLoadingYear === year) return;
        if (!force && state.annualRatesData && state.annualRatesYear === year) { service.renderAnnualBudget(); return; }
        const reqId = ++state.annualRateRequestId;
        state.annualLoading = true; state.annualLoadingYear = year; service.renderAnnualBudget();
        try {
          const data = await http.api(`/api/annual-rates?year=${year}&currencies=${encodeURIComponent(service.annualCurrencies().join(','))}${force ? '&refresh=true' : ''}`, { timeout: 180000 });
          if (state.annualRateRequestId !== reqId || annualYearKey() !== year) return;
          const prior = annualResultForYear();
          state.annualRatesData = data; state.annualRatesYear = year;
          const failed = Object.keys(data?.errors || {}), complete = !!data && data.complete !== false && !failed.length;
          const invalidated = !!prior && complete && (force || annualRatesDifferFromResult(data, prior));
          if (invalidated) { service.invalidateAnnualResult(force ? '全年收盘汇率已手动刷新' : '全年收盘汇率覆盖范围已更新'); persistence.persist('debounce', 'annual'); }
          if (force) feedback.toast(!complete ? `全年收盘汇率刷新不完整（${failed.join(', ') || '未知币种'}），已保留原计算结果` : (invalidated ? '已刷新全年收盘汇率，请重新计算全年预算' : '已刷新全年收盘汇率'), !complete ? 'warn' : 'success');
        } catch (err) {
          if (state.annualRateRequestId === reqId && annualYearKey() === year) {
            state.annualRatesData = state.annualRatesYear = null;
            feedback.toast(err.message, 'error'); network.maybeShowNetworkWarning(err.message);
          }
        } finally {
          if (state.annualRateRequestId === reqId) { state.annualLoading = false; state.annualLoadingYear = null; service.renderAnnualBudget(); }
        }
      }
      async function calculateAnnualBudget(options = {}) {
        const auto = !!options?.automatic;
        if (annualBusy) return false;
        if (state.annualLoading) { if (!auto) feedback.toast('全年收盘汇率仍在刷新，请完成后再计算', 'warn'); return false; }
        const year = annualYearKey(), amounts = {};
        let invalid = false;
        shared.$$('#annual-budget-rows input[data-annual-currency]').forEach((inp) => {
          const v = Number(inp.value);
          if (!Number.isFinite(v) || v < 0) { inp.classList.add('invalid'); invalid = true; }
          else { inp.classList.remove('invalid'); amounts[inp.dataset.annualCurrency] = v; }
        });
        if (invalid) { if (!auto) feedback.toast('全年金额必须是非负有限数', 'warn'); return false; }
        const original = shared.deepClone(state.annualBudgetsByYear[year] || {}), rateReq = state.annualRateRequestId;
        annualBusy = true; if (!auto) feedback.setLoading(true, `正在更新 ${year} 年全年预算…`);
        try {
          const res = await http.api('/api/annual-budget', { method: 'POST', body: { year: Number(year), amounts }, timeout: 180000 });
          if (!persistence.sameValue(state.annualBudgetsByYear[year] || {}, original) || (annualYearKey() === year && state.annualRateRequestId !== rateReq)) {
            if (!auto) feedback.toast('全年预算输入或行情已变更，请重新计算', 'warn'); return false;
          }
          res.calculatedAt = new Date().toLocaleString('zh-CN', { hour12: false });
          state.annualBudgetsByYear[year] = amounts;
          state.annualResultsByYear[year] = persistence.compactAnnualResultsMap({ [year]: res })[year];
          const saved = await persistence.persist('now', 'annual');
          service.renderAnnualBudget();
          if (!auto || !saved) feedback.toast(saved ? '全年预算已更新并保存' : '全年预算已更新，但保存到服务器失败', saved ? 'success' : 'warn');
          return true;
        } catch (err) {
          feedback.toast(auto ? `自动更新全年预算失败：${err.message}` : err.message, 'error');
          network.maybeShowNetworkWarning(err.message); return false;
        } finally { annualBusy = false; if (!auto) feedback.setLoading(false); }
      }
      return Object.assign(service, {
        annualYearKey, annualBudgetAmounts, annualCurrencies, renderAnnualBudget,
        invalidateAnnualResult, loadAnnualRates, calculateAnnualBudget,
      });
    },
  });
})(window.BudgetModules || (window.BudgetModules = Object.create(null)));
