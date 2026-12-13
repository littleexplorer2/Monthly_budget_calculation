/* 资产管理：最近一年平均汇率、持仓编辑与结构化汇总。 */
(function register(registry) {
  'use strict';
  registry.assets = Object.freeze({
    dependencies: Object.freeze(["feedback","http","persistence","shared","state"]),
    create({ feedback, http, persistence, shared, state: stateModule }, service = {}) {
      const { state } = stateModule;
      const KIND_LABELS = Object.freeze({ cash: '活期存款', term: '定期存款', investment: '投资' });
      const PURPOSE_LABELS = Object.freeze({ spending: '消费', reserve: '储备', other: '其它' });
      const ASSET_RATE_CURRENCIES = Object.freeze(['HKD', 'USD']);
      const rateState = { status: 'idle', rates: { CNY: 1, HKD: null, USD: null }, payload: null, error: null, promise: null };
      const defaultPortfolio = () => ({ calculationBase: { CNY: 20000, HKD: 0, USD: 0 }, rates: { CNY: 1, HKD: null, USD: null }, items: [] });
      function portfolio(create = false) {
        if (!state.assetPortfoliosById || typeof state.assetPortfoliosById !== 'object') state.assetPortfoliosById = {};
        const cur = state.assetPortfoliosById.current;
        if (cur && typeof cur === 'object' && Array.isArray(cur.items)) return cur;
        if (!create) return defaultPortfolio();
        return (state.assetPortfoliosById.current = defaultPortfolio());
      }
      const createId = () => shared.makeId('asset', new Set((portfolio().items || []).map((i) => i.id)));
      const percent = (v, t) => (t > 0 ? `${(v / t * 100).toFixed(2)}%` : '0.00%');
      const cny = (v, approx = false) => `${approx ? '约 ' : ''}¥ ${shared.fmtMoney(v)}`;
      function baseAmounts(input = portfolio()) {
        const raw = input?.calculationBase;
        if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
          return Object.fromEntries(shared.EXTRA_CURRENCIES.map((c) => { const v = Number(raw[c]); return [c, Number.isFinite(v) && v >= 0 ? v : 0]; }));
        }
        const leg = Number(raw);
        return { CNY: Number.isFinite(leg) && leg > 0 ? leg : 20000, HKD: 0, USD: 0 };
      }
      function compute(input = portfolio(), rates = rateState.rates) {
        const s = {
          total: 0, cash: 0, term: 0, investment: 0, marketInvestment: 0, deposit: 0,
          byCurrency: { CNY: 0, HKD: 0, USD: 0 }, missingRates: new Set(),
          baseByCurrency: baseAmounts(input), baseTotal: 0, baseMissingRates: new Set(), baseComplete: true, complete: true,
        };
        for (const c of shared.EXTRA_CURRENCIES) {
          const amt = s.baseByCurrency[c], rate = c === 'CNY' ? 1 : Number(rates?.[c]);
          if (!Number.isFinite(rate) || rate <= 0) { if (amt > 0) s.baseMissingRates.add(c); continue; }
          s.baseTotal += amt * rate;
        }
        s.baseComplete = s.baseMissingRates.size === 0 && s.baseTotal > 0;
        for (const item of input.items || []) {
          const amt = Number(item.amount);
          if (!Number.isFinite(amt) || amt < 0) continue;
          const rate = item.currency === 'CNY' ? 1 : Number(rates?.[item.currency]);
          if (!Number.isFinite(rate) || rate <= 0) { if (amt > 0) s.missingRates.add(item.currency); continue; }
          const conv = amt * rate;
          s.total += conv; s.byCurrency[item.currency] += conv;
          if (item.kind === 'cash') s.cash += conv;
          else if (item.kind === 'term') { s.term += conv; s.investment += conv; }
          else { s.marketInvestment += conv; s.investment += conv; }
        }
        s.deposit = s.cash + s.term; s.complete = s.missingRates.size === 0;
        return s;
      }
      const itemHtml = (item) => `<div class="asset-row" data-asset-id="${shared.esc(item.id)}">`
        + `<label class="field-stack asset-project"><span>项目</span><input type="text" maxlength="120" data-asset-field="name" value="${shared.esc(item.name)}" aria-label="资产项目"></label>`
        + `<label class="field-stack asset-amount"><span>金额</span><input type="number" min="0" step="0.01" data-asset-field="amount" value="${shared.esc(item.amount)}"></label>`
        + `<label class="field-stack asset-currency"><span>币种</span><select data-asset-field="currency" aria-label="资产币种">${shared.EXTRA_CURRENCIES.map((c) => shared.opt(c, c, item.currency === c)).join('')}</select></label>`
        + '<button type="button" class="icon-delete" data-action="delete-asset" title="删除资产条目" aria-label="删除资产条目">✕</button></div>';
      function renderRateState() {
        for (const curr of ASSET_RATE_CURRENCIES) {
          const v = Number(rateState.rates[curr]);
          shared.setText(`[data-asset-rate-output="${curr}"]`, Number.isFinite(v) && v > 0 ? v.toFixed(6) : (rateState.status === 'loading' ? '获取中…' : '不可用'));
        }
        if (rateState.status === 'loading' || rateState.status === 'idle') shared.setText('#asset-rate-source-note', 'CNY 汇率固定为 1；正在获取最近 365 天实际交易日 Close 均值。');
        else if (rateState.payload) {
          const p = rateState.payload, obs = ASSET_RATE_CURRENCIES.map((c) => (p.stats?.[c] ? `${c} ${p.stats[c].observation_count} 个交易日` : `${c} 无可用交易日`)).join('，');
          shared.setText('#asset-rate-source-note', `${p.start_date} 至 ${p.requested_through}；实际交易日 Close（${obs}），保守观测截至 ${p.observed_through || '暂无共同观测日'}。获取失败的币种不会使用旧手填值替代。`);
        } else shared.setText('#asset-rate-source-note', `最近一年汇率获取失败：${rateState.error || '未知错误'}。外币资产暂不计入完整总额。`);
        const btn = shared.$('#btn-refresh-asset-rates'); if (btn) btn.disabled = rateState.status === 'loading';
      }
      function loadRates(refresh = false) {
        if (rateState.promise) return rateState.promise;
        if (!refresh && ['ready', 'partial', 'error'].includes(rateState.status)) return Promise.resolve(rateState.payload);
        rateState.status = 'loading'; rateState.error = null; renderRateState();
        return (rateState.promise = http.api(`/api/asset-rates?currencies=HKD%2CUSD${refresh ? '&refresh=true' : ''}`, { timeout: 180000 }).then((p) => {
          rateState.payload = p; rateState.rates = { CNY: 1, HKD: null, USD: null };
          for (const c of ASSET_RATE_CURRENCIES) { const v = Number(p?.stats?.[c]?.average); if (Number.isFinite(v) && v > 0) rateState.rates[c] = v; }
          rateState.status = ASSET_RATE_CURRENCIES.every((c) => rateState.rates[c] != null) ? 'ready' : 'partial';
          service.render(); return p;
        }).catch((err) => {
          rateState.status = 'error'; rateState.payload = null; rateState.rates = { CNY: 1, HKD: null, USD: null };
          rateState.error = err?.message || String(err); service.render();
          if (refresh) feedback.toast(`资产汇率更新失败：${rateState.error}`, 'error'); return null;
        }).finally(() => { rateState.promise = null; }));
      }
      function renderSummary(input = portfolio(), { syncBaseInputs = true } = {}) {
        const s = service.compute(input);
        if (syncBaseInputs) shared.$$('[data-asset-base-currency]').forEach((el) => { el.value = s.baseByCurrency[el.dataset.assetBaseCurrency]; });
        shared.setText('#asset-base-total', s.baseComplete ? cny(s.baseTotal, true) : (s.baseMissingRates.size ? `待补 ${Array.from(s.baseMissingRates).join('、')} 汇率` : '待补计算基数'));
        shared.setText('#asset-current-total', cny(s.total, true));
        shared.setText('#asset-total-note', s.complete ? `${input.items.length} 个资产条目已纳入换算` : `尚缺 ${Array.from(s.missingRates).join('、')} 最近一年均值，当前仅为已知部分`);
        shared.setText('#asset-base-progress', s.complete && s.baseComplete ? percent(s.total, s.baseTotal) : (s.baseMissingRates.size || !s.complete ? '待补汇率' : '待补基数'));
        shared.setText('#asset-base-note', s.baseComplete ? `当前总额 ÷ ${cny(s.baseTotal, true)}` : (s.baseMissingRates.size ? `基数尚缺 ${Array.from(s.baseMissingRates).join('、')} 汇率` : '请填写至少一种计算基数'));
        shared.setText('#asset-cash-rate', s.complete ? percent(s.cash, s.total) : '待补汇率');
        shared.setText('#asset-investment-rate', s.complete ? percent(s.investment, s.total) : '待补汇率');
        shared.setText('#asset-deposit-rate', s.complete ? percent(s.deposit, s.total) : '待补汇率');
        const alloc = shared.$('#asset-currency-allocation');
        if (alloc) {
          const entries = shared.EXTRA_CURRENCIES.map((c) => {
            const v = s.byCurrency[c], share = s.complete ? percent(v, s.total) : '—', w = s.complete && s.total > 0 ? Math.min(100, v / s.total * 100) : 0;
            return { c, v, share, w };
          });
          const empty = s.complete && s.total <= 0 ? '<span class="allocation-empty-label">CNY | HKD | USD · 暂无资产数据</span>'
            : (!s.complete ? '<span class="allocation-empty-label">CNY | HKD | USD · 汇率数据不完整</span>' : '');
          alloc.innerHTML = `<div class="allocation-stack" role="img" aria-label="币种占比：${entries.map((e) => `${e.c} ${e.share}`).join('，')}">${entries.map((e) => `<div class="allocation-segment" data-allocation-currency="${e.c}" style="width:${e.w.toFixed(4)}%"><span>${e.c}</span></div>`).join('')}${empty}</div>`
            + `<div class="allocation-legend">${entries.map((e) => `<div class="allocation-legend-item" data-allocation-legend="${e.c}"><span><i aria-hidden="true"></i>${e.c}</span><strong>${e.share}</strong><small>${cny(e.v, true)}</small></div>`).join('')}</div>`;
        }
        const kindTotals = { cash: s.cash, term: s.term, investment: s.marketInvestment };
        for (const kind of Object.keys(KIND_LABELS)) {
          shared.setText(`#asset-${kind}-summary`, `${cny(kindTotals[kind], true)} · ${s.complete ? percent(kindTotals[kind], s.total) : '占比待补汇率'}`);
        }
        return s;
      }
      function render() {
        if (rateState.status === 'idle') void service.loadRates();
        const input = portfolio();
        renderSummary(input, { syncBaseInputs: true });
        for (const kind of Object.keys(KIND_LABELS)) {
          const holder = shared.$(`#asset-${kind}-list`);
          if (!holder) continue;
          const items = input.items.filter((i) => i.kind === kind);
          holder.innerHTML = items.length ? items.map(itemHtml).join('') : `<div class="asset-empty">暂无${shared.esc(KIND_LABELS[kind])}条目</div>`;
        }
        renderRateState();
      }
      function persistAndRender(msg, { renderList = true, syncBaseInputs = true } = {}) {
        persistence.persist('debounce', 'assets');
        if (renderList) service.render();
        else renderSummary(portfolio(), { syncBaseInputs });
        if (msg) feedback.toast(msg, 'info');
      }
      function addItem(kind) {
        if (!Object.hasOwn(KIND_LABELS, kind)) return false;
        const input = portfolio(true);
        const def = kind === 'cash' ? { location: '深圳', name: '消费账户', purpose: 'spending' }
          : kind === 'term' ? { location: '香港', name: '定期存款', purpose: 'other' } : { location: '投资账户', name: '投资项目', purpose: 'other' };
        const item = { id: createId(), kind, ...def, currency: 'CNY', amount: 0 };
        input.items.push(item); persistAndRender();
        shared.$(`[data-asset-id="${item.id}"] input[data-asset-field="name"]`)?.focus();
        return true;
      }
      function deleteItem(id) {
        const input = portfolio(true), idx = input.items.findIndex((i) => i.id === id);
        if (idx < 0 || !window.confirm(`删除资产条目“${input.items[idx].name}”？`)) return false;
        input.items.splice(idx, 1); persistAndRender('已删除资产条目'); return true;
      }
      function updateSetting(el, options = {}) {
        const input = portfolio(true), curr = el?.dataset.assetBaseCurrency;
        if (!shared.EXTRA_CURRENCIES.includes(curr)) return false;
        const v = Number(el.value), base = baseAmounts(input);
        base[curr] = v;
        if (!Number.isFinite(v) || v < 0 || !Object.values(base).some((a) => a > 0)) { el.classList.add('invalid'); return false; }
        el.classList.remove('invalid'); input.calculationBase = base;
        persistAndRender(null, { renderList: options.renderList !== false, syncBaseInputs: options.renderList !== false });
        return true;
      }
      function updateField(el, options = {}) {
        const row = el?.closest('.asset-row'), field = el?.dataset.assetField;
        if (!row || !field) return false;
        const item = portfolio(true).items.find((c) => c.id === row.dataset.assetId);
        if (!item) return false;
        if (field === 'amount') {
          const v = Number(el.value);
          if (!Number.isFinite(v) || v < 0) { el.classList.add('invalid'); return false; }
          el.classList.remove('invalid'); item.amount = v;
        } else if (field === 'location' || field === 'name') {
          const v = String(el.value || '').trim();
          if (!v || v.length > 120) { el.classList.add('invalid'); return false; }
          el.classList.remove('invalid'); item[field] = v;
        } else if (field === 'kind' && Object.hasOwn(KIND_LABELS, el.value)) {
          item.kind = el.value; if (item.kind !== 'cash') item.purpose = 'other';
        } else if (field === 'purpose' && Object.hasOwn(PURPOSE_LABELS, el.value)) item.purpose = el.value;
        else if (field === 'currency' && shared.EXTRA_CURRENCIES.includes(el.value)) item.currency = el.value;
        else return false;
        persistAndRender(null, { renderList: options.renderList !== false }); return true;
      }
      return Object.assign(service, {
        KIND_LABELS, PURPOSE_LABELS, defaultPortfolio, portfolio, rateState, baseAmounts,
        compute, loadRates, render, addItem, deleteItem, updateSetting, updateField,
      });
    },
  });
})(window.BudgetModules || (window.BudgetModules = Object.create(null)));
