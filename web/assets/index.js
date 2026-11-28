/* Assets, trailing one-year average exchange rates, and portfolio totals.
 * The frontend fetches exchange rates through the application API.
 */
(function register(registry) {
  'use strict';
  registry.assets = Object.freeze({
    dependencies: Object.freeze(["feedback","http","persistence","shared","state"]),
    create({ feedback: feedbackModule, http: apiModule, persistence: persistenceModule, shared: sharedModule, state: stateModule }, service = {}) {
      const { state } = stateModule;
      let fallbackId = 0;
      const KIND_LABELS = Object.freeze({ cash: 'cash deposits', term: 'time deposits', investment: 'investments' });
      const PURPOSE_LABELS = Object.freeze({ spending: 'Spending', reserve: 'Reserve', other: 'Other' });
      const ASSET_RATE_CURRENCIES = Object.freeze(['HKD', 'USD']);
      const rateState = {
        status: 'idle',
        rates: { CNY: 1, HKD: null, USD: null },
        payload: null,
        error: null,
        promise: null,
      };

      function defaultPortfolio() {
        return {
          calculationBase: { CNY: 20000, HKD: 0, USD: 0 },
          rates: { CNY: 1, HKD: null, USD: null },
          items: [],
        };
      }

      function portfolio(create = false) {
        if (!state.assetPortfoliosById || typeof state.assetPortfoliosById !== 'object') {
          state.assetPortfoliosById = {};
        }
        const current = state.assetPortfoliosById.current;
        if (current && typeof current === 'object' && Array.isArray(current.items)) return current;
        if (!create) return service.defaultPortfolio();
        state.assetPortfoliosById.current = service.defaultPortfolio();
        return state.assetPortfoliosById.current;
      }

      function createId() {
        fallbackId += 1;
        const uuid = window.crypto && typeof window.crypto.randomUUID === 'function'
          ? window.crypto.randomUUID() : `${Date.now()}-${fallbackId}`;
        const used = new Set((service.portfolio().items || []).map((item) => item.id));
        let id = `asset-${uuid}`.slice(0, 64);
        while (used.has(id)) {
          fallbackId += 1;
          id = `asset-${String(uuid).slice(0, 50)}-${fallbackId}`.slice(0, 64);
        }
        return id;
      }

      function option(value, label, selected) {
        return `<option value="${sharedModule.esc(value)}"${selected ? ' selected' : ''}>${sharedModule.esc(label)}</option>`;
      }

      function currentRates() {
        return rateState.rates;
      }

      function baseAmounts(input = service.portfolio()) {
        const raw = input && input.calculationBase;
        if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
          return Object.fromEntries(sharedModule.EXTRA_CURRENCIES.map((currency) => {
            const value = Number(raw[currency]);
            return [currency, Number.isFinite(value) && value >= 0 ? value : 0];
          }));
        }
        const legacyCny = Number(raw);
        return {
          CNY: Number.isFinite(legacyCny) && legacyCny > 0 ? legacyCny : 20000,
          HKD: 0,
          USD: 0,
        };
      }

      function compute(input = service.portfolio(), rates = service.currentRates()) {
        const summary = {
          total: 0,
          cash: 0,
          term: 0,
          investment: 0,
          marketInvestment: 0,
          deposit: 0,
          byCurrency: { CNY: 0, HKD: 0, USD: 0 },
          missingRates: new Set(),
          baseByCurrency: service.baseAmounts(input),
          baseTotal: 0,
          baseMissingRates: new Set(),
          baseComplete: true,
          complete: true,
        };
        for (const currency of sharedModule.EXTRA_CURRENCIES) {
          const amount = summary.baseByCurrency[currency];
          const rate = currency === 'CNY' ? 1 : Number(rates && rates[currency]);
          if (!Number.isFinite(rate) || rate <= 0) {
            if (amount > 0) summary.baseMissingRates.add(currency);
            continue;
          }
          summary.baseTotal += amount * rate;
        }
        summary.baseComplete = summary.baseMissingRates.size === 0 && summary.baseTotal > 0;
        for (const item of input.items || []) {
          const amount = Number(item.amount);
          if (!Number.isFinite(amount) || amount < 0) continue;
          const rate = item.currency === 'CNY' ? 1 : Number(rates && rates[item.currency]);
          if (!Number.isFinite(rate) || rate <= 0) {
            if (amount > 0) summary.missingRates.add(item.currency);
            continue;
          }
          const converted = amount * rate;
          summary.total += converted;
          summary.byCurrency[item.currency] += converted;
          if (item.kind === 'cash') summary.cash += converted;
          else if (item.kind === 'term') {
            summary.term += converted;
            summary.investment += converted;
          } else {
            summary.marketInvestment += converted;
            summary.investment += converted;
          }
        }
        summary.deposit = summary.cash + summary.term;
        summary.complete = summary.missingRates.size === 0;
        return summary;
      }

      function percent(value, total) {
        return total > 0 ? `${(value / total * 100).toFixed(2)}%` : '0.00%';
      }

      function cny(value, approximate = false) {
        return `${approximate ? '≈ ' : ''}¥ ${sharedModule.fmtMoney(value)}`;
      }

      function itemHtml(item) {
        return `<div class="asset-row" data-asset-id="${sharedModule.esc(item.id)}">
          <label class="field-stack asset-project"><span>Item</span><input type="text" maxlength="120" data-asset-field="name" value="${sharedModule.esc(item.name)}" aria-label="Asset name"></label>
          <label class="field-stack asset-amount"><span>Amount</span><input type="number" min="0" step="0.01" data-asset-field="amount" value="${sharedModule.esc(item.amount)}"></label>
          <label class="field-stack asset-currency"><span>Currency</span><select data-asset-field="currency" aria-label="Asset currency">
            ${sharedModule.EXTRA_CURRENCIES.map((currency) => service.option(currency, currency, item.currency === currency)).join('')}
          </select></label>
          <button type="button" class="icon-delete" data-action="delete-asset" title="Delete asset" aria-label="Delete asset">✕</button>
        </div>`;
      }

      function renderGroup(kind, input, summary) {
        const holder = sharedModule.$(`#asset-${kind}-list`);
        if (!holder) return;
        const items = input.items.filter((item) => item.kind === kind);
        holder.innerHTML = items.length
          ? items.map(service.itemHtml).join('')
          : `<div class="asset-empty">No ${sharedModule.esc(KIND_LABELS[kind])}</div>`;
        const total = kind === 'cash' ? summary.cash : input.items
          .filter((item) => item.kind === kind)
          .reduce((sum, item) => {
            const rate = item.currency === 'CNY' ? 1 : Number(service.currentRates()[item.currency]);
            return Number.isFinite(rate) && rate > 0 ? sum + Number(item.amount || 0) * rate : sum;
          }, 0);
        const summaryNode = sharedModule.$(`#asset-${kind}-summary`);
        if (summaryNode) {
          summaryNode.textContent = `${service.cny(total, true)} · ${summary.complete ? service.percent(total, summary.total) : 'Share unavailable'}`;
        }
      }

      function renderRateState() {
        for (const currency of ASSET_RATE_CURRENCIES) {
          const output = sharedModule.$(`[data-asset-rate-output="${currency}"]`);
          const note = sharedModule.$(`[data-asset-rate-note="${currency}"]`);
          const stat = rateState.payload && rateState.payload.stats && rateState.payload.stats[currency];
          const value = Number(rateState.rates[currency]);
          if (output) {
            output.textContent = Number.isFinite(value) && value > 0
              ? value.toFixed(6)
              : rateState.status === 'loading' ? 'Loading…' : 'Unavailable';
          }
          if (note) {
            const error = rateState.payload && rateState.payload.errors && rateState.payload.errors[currency];
            note.textContent = stat
              ? `${stat.observation_count} trading ${stat.observation_count === 1 ? 'day' : 'days'} · Through ${stat.last_date}`
              : error ? 'Rate unavailable' : '365-day average';
          }
        }
        const source = sharedModule.$('#asset-rate-source-note');
        if (source) {
          if (rateState.status === 'loading' || rateState.status === 'idle') {
            source.textContent = 'CNY is fixed at 1. Loading the average of trading-day closes over the last 365 days.';
          } else if (rateState.payload) {
            const observed = rateState.payload.observed_through || 'unavailable';
            const observations = ASSET_RATE_CURRENCIES.map((currency) => {
              const stat = rateState.payload.stats && rateState.payload.stats[currency];
              return stat ? `${currency}: ${stat.observation_count}` : `${currency}: no trading days`;
            }).join(', ');
            source.textContent = `${rateState.payload.start_date} to ${rateState.payload.requested_through}. `
              + `Close observations by currency (${observations}). Common cutoff: ${observed}. Historical manual rates are excluded.`;
          } else {
            source.textContent = `Could not load the 365-day average rates. ${rateState.error || 'Unknown error'}. The total excludes foreign-currency assets.`;
          }
        }
        const refresh = sharedModule.$('#btn-refresh-asset-rates');
        if (refresh) refresh.disabled = rateState.status === 'loading';
      }

      function loadRates(refresh = false) {
        if (rateState.promise) return rateState.promise;
        if (!refresh && ['ready', 'partial', 'error'].includes(rateState.status)) {
          return Promise.resolve(rateState.payload);
        }
        rateState.status = 'loading';
        rateState.error = null;
        service.renderRateState();
        const suffix = refresh ? '&refresh=true' : '';
        const pending = apiModule.api(`/api/asset-rates?currencies=HKD%2CUSD${suffix}`, { timeout: 180000 })
          .then((payload) => {
            rateState.payload = payload;
            rateState.rates = { CNY: 1, HKD: null, USD: null };
            for (const currency of ASSET_RATE_CURRENCIES) {
              const stat = payload && payload.stats && payload.stats[currency];
              const value = Number(stat && stat.average);
              if (Number.isFinite(value) && value > 0) rateState.rates[currency] = value;
            }
            rateState.status = ASSET_RATE_CURRENCIES.every((currency) => rateState.rates[currency] != null)
              ? 'ready' : 'partial';
            service.render();
            return payload;
          })
          .catch((error) => {
            rateState.status = 'error';
            rateState.payload = null;
            rateState.rates = { CNY: 1, HKD: null, USD: null };
            rateState.error = error && error.message ? error.message : String(error);
            service.render();
            if (refresh) feedbackModule.toast(`Asset rate update failed. ${rateState.error}`, 'error');
            return null;
          })
          .finally(() => { rateState.promise = null; });
        rateState.promise = pending;
        return pending;
      }

      function render() {
        if (rateState.status === 'idle') void service.loadRates();
        const input = service.portfolio();
        const summary = service.compute(input);
        sharedModule.$$('[data-asset-base-currency]').forEach((baseInput) => {
          baseInput.value = summary.baseByCurrency[baseInput.dataset.assetBaseCurrency];
        });
        const baseTotal = sharedModule.$('#asset-base-total');
        if (baseTotal) {
          baseTotal.textContent = summary.baseComplete
            ? service.cny(summary.baseTotal, true)
            : summary.baseMissingRates.size
              ? `Missing ${Array.from(summary.baseMissingRates).join(', ')} rates`
              : 'Set baseline';
        }
        const total = sharedModule.$('#asset-current-total');
        if (total) total.textContent = service.cny(summary.total, true);
        const totalNote = sharedModule.$('#asset-total-note');
        if (totalNote) {
          totalNote.textContent = summary.complete
            ? `Converted ${input.items.length} ${input.items.length === 1 ? 'asset' : 'assets'}`
            : `Partial total. Missing 365-day averages for ${Array.from(summary.missingRates).join(', ')}.`;
        }
        const completion = sharedModule.$('#asset-base-progress');
        const completionNote = sharedModule.$('#asset-base-note');
        if (completion) {
          completion.textContent = summary.complete && summary.baseComplete
            ? service.percent(summary.total, summary.baseTotal)
            : summary.baseMissingRates.size || !summary.complete ? 'Missing rates' : 'Set baseline';
        }
        if (completionNote) {
          completionNote.textContent = summary.baseComplete
            ? `Current total ÷ ${service.cny(summary.baseTotal, true)}`
            : summary.baseMissingRates.size
              ? `The baseline needs ${Array.from(summary.baseMissingRates).join(', ')} rates.`
              : 'Enter a baseline amount in at least one currency.';
        }
        const cashRate = sharedModule.$('#asset-cash-rate');
        if (cashRate) cashRate.textContent = summary.complete ? service.percent(summary.cash, summary.total) : 'Missing rates';
        const investmentRate = sharedModule.$('#asset-investment-rate');
        if (investmentRate) investmentRate.textContent = summary.complete ? service.percent(summary.investment, summary.total) : 'Missing rates';
        const depositRate = sharedModule.$('#asset-deposit-rate');
        if (depositRate) depositRate.textContent = summary.complete ? service.percent(summary.deposit, summary.total) : 'Missing rates';

        const allocation = sharedModule.$('#asset-currency-allocation');
        if (allocation) {
          const entries = sharedModule.EXTRA_CURRENCIES.map((currency) => {
            const value = summary.byCurrency[currency];
            const share = summary.complete ? service.percent(value, summary.total) : '—';
            const width = summary.complete && summary.total > 0 ? Math.min(100, value / summary.total * 100) : 0;
            return { currency, value, share, width };
          });
          const segments = entries.map(({ currency, width }) => (
            `<div class="allocation-segment" data-allocation-currency="${currency}" style="width:${width.toFixed(4)}%">
              <span>${currency}</span>
            </div>`
          )).join('');
          const stackLabel = entries.map(({ currency, share }) => `${currency} ${share}`).join(', ');
          const emptyLabel = summary.complete && summary.total <= 0
            ? '<span class="allocation-empty-label">CNY | HKD | USD · No assets yet</span>'
            : !summary.complete
              ? '<span class="allocation-empty-label">CNY | HKD | USD · Missing exchange rates</span>'
              : '';
          const legend = entries.map(({ currency, value, share }) => (
            `<div class="allocation-legend-item" data-allocation-legend="${currency}">
              <span><i aria-hidden="true"></i>${currency}</span>
              <strong>${share}</strong>
              <small>${service.cny(value, true)}</small>
            </div>`
          )).join('');
          allocation.innerHTML = `<div class="allocation-stack" role="img" aria-label="Share by currency: ${stackLabel}">
            ${segments}${emptyLabel}
          </div><div class="allocation-legend">${legend}</div>`;
        }
        for (const kind of Object.keys(KIND_LABELS)) service.renderGroup(kind, input, summary);
        service.renderRateState();
      }

      function persistAndRender(message) {
        persistenceModule.persist('debounce', 'assets');
        service.render();
        if (message) feedbackModule.toast(message, 'info');
      }

      function addItem(kind) {
        if (!Object.prototype.hasOwnProperty.call(KIND_LABELS, kind)) return false;
        const input = service.portfolio(true);
        const defaults = kind === 'cash'
          ? { location: '深圳', name: 'Spending account', purpose: 'spending' }
          : kind === 'term'
            ? { location: '香港', name: 'Time deposit', purpose: 'other' }
            : { location: '投资账户', name: 'Investment', purpose: 'other' };
        const item = {
          id: service.createId(), kind, ...defaults, currency: 'CNY', amount: 0,
        };
        input.items.push(item);
        service.persistAndRender();
        const nameInput = sharedModule.$(`[data-asset-id="${item.id}"] input[data-asset-field="name"]`);
        if (nameInput) nameInput.focus();
        return true;
      }

      function deleteItem(id) {
        const input = service.portfolio(true);
        const index = input.items.findIndex((item) => item.id === id);
        if (index < 0) return false;
        if (!window.confirm(`Delete “${input.items[index].name}”?`)) return false;
        input.items.splice(index, 1);
        service.persistAndRender('Asset deleted.');
        return true;
      }

      function updateSetting(element) {
        const input = service.portfolio(true);
        const currency = element && element.dataset.assetBaseCurrency;
        if (sharedModule.EXTRA_CURRENCIES.includes(currency)) {
          const value = Number(element.value);
          if (!Number.isFinite(value) || value < 0) {
            element.classList.add('invalid');
            return false;
          }
          const base = service.baseAmounts(input);
          base[currency] = value;
          if (!Object.values(base).some((amount) => amount > 0)) {
            element.classList.add('invalid');
            return false;
          }
          element.classList.remove('invalid');
          input.calculationBase = base;
        } else {
          return false;
        }
        service.persistAndRender();
        return true;
      }

      function updateField(element) {
        const row = element && element.closest('.asset-row');
        const field = element && element.dataset.assetField;
        if (!row || !field) return false;
        const input = service.portfolio(true);
        const item = input.items.find((candidate) => candidate.id === row.dataset.assetId);
        if (!item) return false;
        if (field === 'amount') {
          const value = Number(element.value);
          if (!Number.isFinite(value) || value < 0) {
            element.classList.add('invalid');
            return false;
          }
          element.classList.remove('invalid');
          item.amount = value;
        } else if (field === 'location' || field === 'name') {
          const value = String(element.value || '').trim();
          if (!value || value.length > 120) {
            element.classList.add('invalid');
            return false;
          }
          element.classList.remove('invalid');
          item[field] = value;
        } else if (field === 'kind' && Object.prototype.hasOwnProperty.call(KIND_LABELS, element.value)) {
          item.kind = element.value;
          if (item.kind !== 'cash') item.purpose = 'other';
        } else if (field === 'purpose' && Object.prototype.hasOwnProperty.call(PURPOSE_LABELS, element.value)) {
          item.purpose = element.value;
        } else if (field === 'currency' && sharedModule.EXTRA_CURRENCIES.includes(element.value)) {
          item.currency = element.value;
        } else {
          return false;
        }
        service.persistAndRender();
        return true;
      }

      Object.assign(service, {
        KIND_LABELS,
        PURPOSE_LABELS,
        defaultPortfolio,
        portfolio,
        rateState,
        currentRates,
        baseAmounts,
        createId,
        option,
        compute,
        percent,
        cny,
        itemHtml,
        renderGroup,
        renderRateState,
        loadRates,
        render,
        persistAndRender,
        addItem,
        deleteItem,
        updateSetting,
        updateField,
      });
      return service;
    },
  });
})(window.BudgetModules || (window.BudgetModules = Object.create(null)));
