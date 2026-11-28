/* Annual budget inputs, exchange rates, and results.
 * Dependencies are injected by web/js/app.js.
 */
(function register(registry) {
  'use strict';
  registry.annual = Object.freeze({
    dependencies: Object.freeze(["http","feedback","locations","network","persistence","shared","state"]),
    create({ http: apiModule, feedback: feedbackModule, locations: locationsModule, network: networkModule, persistence: persistenceModule, shared: sharedModule, state: stateModule }, service = {}) {
      const { state } = stateModule;
      // Older saved results can carry these messages. Translate them only when displayed.
      const STALE_REASON_LABELS = new Map([
        ['年度结果与当前三币种输入不一致，请重新计算', 'The annual result no longer matches the three currency amounts. Recalculate to update.'],
        ['数据已从备份恢复，请重新计算以确认当前行情', 'Restored from backup. Recalculate to confirm current exchange rates.'],
        ['全年金额已修改', 'Annual amounts changed. Recalculate to update.'],
        ['全年收盘汇率已手动刷新', 'Annual closing rates were refreshed manually. Recalculate to update.'],
        ['全年收盘汇率覆盖范围已更新', 'The annual closing rate date range changed. Recalculate to update.'],
      ]);

      /* --------------------------------------------------------------------------
       * Annual budget rates are means of trading-day closes from January 1 through the cutoff.
       * Amounts and compact results share the app-state write queue. Raw quotes stay out of state.
       * ------------------------------------------------------------------------ */
      function annualYearKey() { return String(state.annualYear || new Date().getFullYear()); }

      function annualBudgetAmounts() {
        const year = service.annualYearKey();
        if (!state.annualBudgetsByYear || typeof state.annualBudgetsByYear !== 'object') {
          state.annualBudgetsByYear = {};
        }
        if (!state.annualBudgetsByYear[year] || typeof state.annualBudgetsByYear[year] !== 'object') {
          state.annualBudgetsByYear[year] = {};
        }
        return state.annualBudgetsByYear[year];
      }

      function annualCurrencies() {
        return locationsModule.orderedCurrencies(['CNY', 'HKD', 'USD']);
      }

      function availableAnnualYears() {
        const nowYear = new Date().getFullYear();
        return Array.from({ length: nowYear - 1999 }, (_, index) => nowYear - index);
      }

      function fillAnnualYearSelect() {
        const select = sharedModule.$('#annual-year');
        if (!select) return;
        const years = service.availableAnnualYears();
        if (!years.includes(Number(state.annualYear))) state.annualYear = years[0];
        select.innerHTML = years.map((year) => `<option value="${year}">${year}</option>`).join('');
        select.value = String(state.annualYear);
      }

      function annualRateStat(currency) {
        if (!state.annualRatesData || state.annualRatesYear !== service.annualYearKey()) return null;
        return (state.annualRatesData.stats || {})[currency] || null;
      }

      function annualResultForYear() {
        const result = (state.annualResultsByYear && state.annualResultsByYear[service.annualYearKey()]) || null;
        return result && !result.stale ? result : null;
      }

      function renderAnnualBudget() {
        service.fillAnnualYearSelect();
        const rowsHost = sharedModule.$('#annual-budget-rows');
        if (!rowsHost) return;
        const year = service.annualYearKey();
        const amounts = service.annualBudgetAmounts();
        const storedResult = (state.annualResultsByYear && state.annualResultsByYear[year]) || null;
        const result = service.annualResultForYear();
        const resultRows = new Map(((result && result.details) || []).map((row) => [row.currency, row]));
        const liveRates = state.annualRatesData && state.annualRatesYear === year
          ? state.annualRatesData
          : null;
        // Display rates, sample counts, and dates from the same snapshot as a valid result.
        // Rates loaded in the background are shown for the next calculation after a result is invalidated.
        const rateContext = result || liveRates;
        const errors = (rateContext && rateContext.errors) || {};

        sharedModule.$('#annual-budget-title').textContent = `${year} Annual Budget`;
        const range = sharedModule.$('#annual-budget-range');
        if (rateContext && rateContext.start_date && rateContext.requested_through) {
          const d = rateContext;
          range.textContent = `${d.start_date} to ${d.requested_through} · Latest close ${d.observed_through || 'unavailable'}`;
        } else {
          range.textContent = `Uses trading-day closing rates in ${year}`;
        }

        rowsHost.innerHTML = service.annualCurrencies().map((currency) => {
          const row = resultRows.get(currency);
          const stat = (row && row.average_rate != null ? {
            average: row.average_rate,
            observation_count: row.observation_count || 0,
          } : null) || service.annualRateStat(currency);
          const error = errors[currency];
          const rateText = stat ? Number(stat.average).toFixed(6) : (error ? 'Unavailable' : '—');
          const sampleText = stat ? `${stat.observation_count} ${stat.observation_count === 1 ? 'day' : 'days'}` : '—';
          const cnyText = row ? `¥ ${sharedModule.fmtMoney(row.cny_amount)}` : 'Pending';
          const amount = Number(amounts[currency]);
          return `<tr data-annual-row="${sharedModule.esc(currency)}">
            <td><strong>${sharedModule.esc(locationsModule.currencyName(currency))}</strong> <span class="muted">${sharedModule.esc(currency)}</span></td>
            <td class="num"><input type="number" min="0" step="any" inputmode="decimal"
              data-annual-currency="${sharedModule.esc(currency)}" aria-label="${sharedModule.esc(currency)} annual amount"
              value="${Number.isFinite(amount) ? amount : 0}"></td>
            <td class="num ${error ? 'rate-missing' : ''}" data-annual-rate>${sharedModule.esc(rateText)}</td>
            <td class="num">${sharedModule.esc(sampleText)}</td>
            <td class="num" data-annual-cny>${sharedModule.esc(cnyText)}</td>
          </tr>`;
        }).join('');

        const total = result && result.summary ? Number(result.summary['全年预算合计(人民币)']) : NaN;
        sharedModule.$('#annual-budget-total').textContent = Number.isFinite(total) ? `¥ ${sharedModule.fmtMoney(total)}` : '¥ —';
        const meta = sharedModule.$('#annual-budget-meta');
        const staleReason = storedResult && storedResult.staleReason;
        meta.textContent = result
          ? `Calculated through ${result.observed_through || result.requested_through || 'the latest close'}${result.calculatedAt ? ` · ${result.calculatedAt}` : ''}`
          : (storedResult && storedResult.stale
            ? (STALE_REASON_LABELS.get(staleReason) || staleReason || 'Annual inputs or rates changed. Recalculate to update.')
            : 'Enter the annual amounts, then calculate.');

        const errorCurrencies = Object.keys(errors);
        const note = sharedModule.$('#annual-budget-note');
        if (errorCurrencies.length) {
          note.textContent = `Closing rates are missing for ${errorCurrencies.join(', ')}. Set those amounts to 0 to calculate.`;
          note.classList.add('is-warning');
        } else {
          note.textContent = 'Annual averages use Yahoo Finance closing rates from trading days only.';
          note.classList.remove('is-warning');
        }
        const status = sharedModule.$('#annual-budget-status');
        status.textContent = state.annualLoading
          ? 'Fetching rates…'
          : (result ? 'Calculated' : (storedResult && storedResult.stale ? 'Recalculate' : 'Pending'));
        status.classList.toggle('dirty', !result && !state.annualLoading);
        const calculateButton = sharedModule.$('#btn-calculate-annual');
        if (calculateButton) calculateButton.disabled = !!state.annualLoading;
      }

      function invalidateAnnualResult(reason = 'Annual amounts changed. Recalculate to update.') {
        const year = service.annualYearKey();
        const existing = state.annualResultsByYear && state.annualResultsByYear[year];
        // Annual and monthly maps keep stored values for omitted keys.
        // Mark the result stale so a reload cannot bring back the old total.
        if (existing && typeof existing === 'object') {
          existing.stale = true;
          existing.staleReason = reason;
          existing.staleAt = new Date().toISOString();
        }
        sharedModule.$$('#annual-budget-rows [data-annual-cny]').forEach((cell) => { cell.textContent = 'Pending'; });
        const total = sharedModule.$('#annual-budget-total');
        if (total) total.textContent = '¥ —';
        const meta = sharedModule.$('#annual-budget-meta');
        if (meta) meta.textContent = 'Amounts changed. Recalculate to update.';
        const status = sharedModule.$('#annual-budget-status');
        if (status) { status.textContent = 'Recalculate'; status.classList.add('dirty'); }
      }

      function annualRatesDifferFromResult(rates, result) {
        if (!rates || !result) return false;
        if ((rates.requested_through || null) !== (result.requested_through || null)) return true;
        if ((rates.observed_through || null) !== (result.observed_through || null)) return true;
        const resultRows = new Map((result.details || []).map((row) => [row.currency, row]));
        for (const [currency, row] of resultRows) {
          const stat = (rates.stats || {})[currency];
          if (!Number(row.amount)) continue;
          if (!stat) return true;
          if (Math.abs(Number(stat.average) - Number(row.average_rate)) > 1e-12) return true;
          if (Number(stat.observation_count) !== Number(row.observation_count || 0)) return true;
        }
        return false;
      }

      async function loadAnnualRates(force = false) {
        const year = service.annualYearKey();
        if (state.annualLoading && state.annualLoadingYear === year) return;
        if (!force && state.annualRatesData && state.annualRatesYear === year) {
          service.renderAnnualBudget();
          return;
        }
        const requestId = state.annualRateRequestId + 1;
        state.annualRateRequestId = requestId;
        state.annualLoading = true;
        state.annualLoadingYear = year;
        service.renderAnnualBudget();
        const button = sharedModule.$('#btn-refresh-annual-rates');
        if (button) button.disabled = true;
        try {
          const query = service.annualCurrencies().join(',');
          const refresh = force ? '&refresh=true' : '';
          const data = await apiModule.api(`/api/annual-rates?year=${year}&currencies=${encodeURIComponent(query)}${refresh}`, { timeout: 180000 });
          if (state.annualRateRequestId !== requestId || service.annualYearKey() !== year) return;
          const priorResult = service.annualResultForYear();
          state.annualRatesData = data;
          state.annualRatesYear = year;
          const failedCurrencies = Object.keys((data && data.errors) || {});
          const refreshComplete = !!data && data.complete !== false && failedCurrencies.length === 0;
          const invalidated = !!priorResult && refreshComplete
            && (force || service.annualRatesDifferFromResult(data, priorResult));
          if (invalidated) {
            service.invalidateAnnualResult(force ? 'Annual closing rates were refreshed manually. Recalculate to update.' : 'The annual closing rate date range changed. Recalculate to update.');
            persistenceModule.persist('debounce', 'annual');
          }
          if (force) {
            if (!refreshComplete) {
              feedbackModule.toast(`Rate refresh incomplete (${failedCurrencies.join(', ') || 'unknown currency'}). The previous result is still available.`, 'warn');
            } else {
              feedbackModule.toast(invalidated ? 'Annual closing rates refreshed. Recalculate to update your budget.' : 'Annual closing rates refreshed.', 'success');
            }
          }
        } catch (err) {
          if (state.annualRateRequestId === requestId && service.annualYearKey() === year) {
            state.annualRatesData = null;
            state.annualRatesYear = null;
            feedbackModule.toast(err.message, 'error');
            networkModule.maybeShowNetworkWarning(err.message);
          }
        } finally {
          if (state.annualRateRequestId === requestId) {
            state.annualLoading = false;
            state.annualLoadingYear = null;
            if (button) button.disabled = false;
            service.renderAnnualBudget();
          }
        }
      }

      async function calculateAnnualBudget(options = {}) {
        const automatic = !!(options && options.automatic);
        if (state.busy) return false;
        if (state.annualLoading) {
          if (!automatic) feedbackModule.toast('Annual rates are still refreshing. Try again when they finish.', 'warn');
          return false;
        }
        const year = service.annualYearKey();
        const amounts = {};
        let invalid = false;
        sharedModule.$$('#annual-budget-rows input[data-annual-currency]').forEach((input) => {
          const amount = Number(input.value);
          if (!Number.isFinite(amount) || amount < 0) {
            input.classList.add('invalid');
            invalid = true;
          } else {
            input.classList.remove('invalid');
            amounts[input.dataset.annualCurrency] = amount;
          }
        });
        if (invalid) {
          if (!automatic) feedbackModule.toast('Enter finite amounts of zero or more.', 'warn');
          return false;
        }

        const original = sharedModule.deepClone(state.annualBudgetsByYear[year] || {});
        const rateRequest = state.annualRateRequestId;
        state.busy = true;
        if (!automatic) feedbackModule.setLoading(true, `Updating the ${year} annual budget…`);
        try {
          const result = await apiModule.api('/api/annual-budget', {
            method: 'POST', body: { year: Number(year), amounts }, timeout: 180000,
          });
          if (!persistenceModule.sameValue(state.annualBudgetsByYear[year] || {}, original)
              || (service.annualYearKey() === year && state.annualRateRequestId !== rateRequest)) {
            if (!automatic) feedbackModule.toast('Annual inputs or rates changed. Recalculate to update.', 'warn');
            return false;
          }
          result.calculatedAt = new Date().toLocaleString('zh-CN', { hour12: false });
          state.annualBudgetsByYear[year] = amounts;
          state.annualResultsByYear[year] = persistenceModule.compactAnnualResultsMap({ [year]: result })[year];
          const saved = await persistenceModule.persist('now', 'annual');
          service.renderAnnualBudget();
          if (!automatic || !saved) {
            feedbackModule.toast(saved ? 'Annual budget updated and saved.' : 'Annual budget updated. The server could not save it.', saved ? 'success' : 'warn');
          }
          return true;
        } catch (err) {
          feedbackModule.toast(automatic ? `Automatic annual budget update failed. ${err.message}` : err.message, 'error');
          networkModule.maybeShowNetworkWarning(err.message);
          return false;
        } finally {
          state.busy = false;
          if (!automatic) feedbackModule.setLoading(false);
        }
      }

      Object.assign(service, {
        annualYearKey,
        annualBudgetAmounts,
        annualCurrencies,
        availableAnnualYears,
        fillAnnualYearSelect,
        annualRateStat,
        annualResultForYear,
        renderAnnualBudget,
        invalidateAnnualResult,
        annualRatesDifferFromResult,
        loadAnnualRates,
        calculateAnnualBudget,
      });

      return service;
    },
  });
})(window.BudgetModules || (window.BudgetModules = Object.create(null)));
