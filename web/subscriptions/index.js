/* Monthly subscription snapshots and fixed budget totals.
 * Subscriptions are the sole source of fixed budget amounts. Each saved month has a separate snapshot.
 */
(function register(registry) {
  'use strict';
  registry.subscriptions = Object.freeze({
    dependencies: Object.freeze(["feedback","persistence","shared","standards","standardsView","state"]),
    create({ feedback: feedbackModule, persistence: persistenceModule, shared: sharedModule, standards: standardsModule, standardsView: standardsViewModule, state: stateModule }, service = {}) {
      const { state } = stateModule;
      let fallbackId = 0;

      function monthKey() {
        return `${state.year}-${sharedModule.pad2(state.month)}`;
      }

      function createId() {
        fallbackId += 1;
        const uuid = window.crypto && typeof window.crypto.randomUUID === 'function'
          ? window.crypto.randomUUID() : `${Date.now()}-${fallbackId}`;
        const monthlyIds = Object.values(state.monthsByKey || {})
          .flatMap((entity) => {
            const snapshot = entity && entity.subscriptions;
            if (!snapshot || typeof snapshot !== 'object') return [];
            const itemIds = Array.isArray(snapshot.items)
              ? snapshot.items.map((item) => item.id) : [];
            const retiredIds = Array.isArray(snapshot.retiredIds) ? snapshot.retiredIds : [];
            return [...itemIds, ...retiredIds];
          });
        const defaultIds = [
          ...(((state.meta || {}).default_subscriptions) || []),
          ...(((state.defaultsDraft || {}).subscriptions) || []),
        ].map((item) => item && item.id).filter(Boolean);
        const used = new Set([...monthlyIds, ...defaultIds]);
        let id = `sub-${uuid}`.slice(0, 64);
        while (used.has(id)) {
          fallbackId += 1;
          id = `sub-${String(uuid).slice(0, 52)}-${fallbackId}`.slice(0, 64);
        }
        return id;
      }

      function defaultCatalogConfigured(meta = state.meta || {}) {
        if (Object.prototype.hasOwnProperty.call(meta, 'default_subscriptions_configured')) {
          return meta.default_subscriptions_configured === true;
        }
        // A subscription catalog counts as configured on older servers that omit the explicit flag.
        return Object.prototype.hasOwnProperty.call(meta, 'default_subscriptions');
      }

      function normalizeAppliesTo(item) {
        const raw = item && item.appliesTo;
        if (!raw || typeof raw !== 'object') {
          return { Mainland: true, Overseas: true };
        }
        const normalized = {
          Mainland: raw.Mainland !== false,
          Overseas: raw.Overseas !== false,
        };
        return normalized.Mainland || normalized.Overseas
          ? normalized
          : { Mainland: true, Overseas: true };
      }

      function appliesToRegion(item, region = state.region) {
        return service.normalizeAppliesTo(item)[region] === true;
      }

      function applicabilitySummary(item) {
        const appliesTo = service.normalizeAppliesTo(item);
        if (appliesTo.Mainland && appliesTo.Overseas) return 'Mainland China + Overseas';
        return appliesTo.Mainland ? 'Mainland China only' : 'Overseas only';
      }

      function applicabilityFieldHtml(item, fieldAttribute) {
        const appliesTo = service.normalizeAppliesTo(item);
        const checkbox = (region, label) => `<label>
          <input type="checkbox" ${fieldAttribute}="appliesTo" data-region="${region}"${appliesTo[region] ? ' checked' : ''}>
          <span>${label}</span>
        </label>`;
        return `<div class="field-stack subscription-region-field"><span>Budget Regions</span>
          <details class="subscription-region-picker">
            <summary>${service.applicabilitySummary(item)}</summary>
            <div class="subscription-region-menu">
              ${checkbox('Mainland', 'For Mainland China')}
              ${checkbox('Overseas', 'For Overseas')}
            </div>
          </details>
        </div>`;
      }

      function updateApplicability(item, region, checked, element) {
        if (!['Mainland', 'Overseas'].includes(region)) return false;
        const appliesTo = service.normalizeAppliesTo(item);
        appliesTo[region] = !!checked;
        if (!appliesTo.Mainland && !appliesTo.Overseas) {
          if (element) element.checked = true;
          feedbackModule.toast('Select at least one budget region for the subscription.', 'warning');
          return false;
        }
        item.appliesTo = appliesTo;
        return true;
      }

      function monthItemFromDefault(item) {
        const includeByDefault = !!item.includeByDefault;
        return {
          id: String(item.id),
          name: String(item.name),
          currency: sharedModule.EXTRA_CURRENCIES.includes(item.currency) ? item.currency : 'CNY',
          cycle: item.cycle === 'yearly' ? 'yearly' : 'monthly',
          amount: Math.max(0, Number(item.amount) || 0),
          included: includeByDefault,
          includeByDefault,
          appliesTo: service.normalizeAppliesTo(item),
        };
      }

      // An offline or pre-creation draft contains only edits made in this page. The server applies inheritance when it ensures the month.
      function mergeDraft(inherited, draft) {
        const retired = new Set([...(inherited.retiredIds ?? []), ...(draft.retiredIds ?? [])]);
        const items = new Map(inherited.items.map((item) => [item.id, item]));
        for (const item of draft.items) items.set(item.id, item);
        for (const id of retired) items.delete(id);
        return { items: [...items.values()], retiredIds: [...retired] };
      }

      /** Read the current snapshot. Rendering, totaling, and opening defaults leave month creation to explicit actions. */
      function monthSnapshot(key = service.monthKey()) {
        const entity = state.monthsByKey && state.monthsByKey[key];
        const snapshot = entity && entity.subscriptions;
        return snapshot && Array.isArray(snapshot.items)
          ? snapshot : { items: [], retiredIds: [] };
      }

      function editableSnapshot() {
        return persistenceModule.ensureLocalMonthDraft(service.monthKey()).subscriptions;
      }

      function updateFutureLifecycle(id, sourceKey, activeItem = null) {
        const itemId = String(id);
        const map = state.monthsByKey || {};
        const catalog = Array.isArray((state.meta || {}).default_subscriptions)
          ? state.meta.default_subscriptions : [];
        const catalogItem = catalog.find((item) => String(item.id) === itemId);
        for (const key of Object.keys(map).filter((candidate) => candidate > sourceKey).sort()) {
          const snapshot = map[key] && map[key].subscriptions;
          if (!snapshot || !Array.isArray(snapshot.items)) continue;
          const retired = new Set(Array.isArray(snapshot.retiredIds)
            ? snapshot.retiredIds.map((value) => String(value)) : []);
          if (!activeItem) {
            snapshot.items = snapshot.items.filter((item) => String(item.id) !== itemId);
            retired.add(itemId);
          } else {
            retired.delete(itemId);
            let future = snapshot.items.find((item) => String(item.id) === itemId);
            if (!future) {
              future = catalogItem
                ? service.monthItemFromDefault({ ...catalogItem, includeByDefault: true })
                : service.monthItemFromDefault({ ...activeItem, includeByDefault: true });
              future.appliesTo = service.normalizeAppliesTo(activeItem);
              snapshot.items.push(future);
            } else {
              future.includeByDefault = true;
            }
          }
          snapshot.retiredIds = Array.from(retired);
          persistenceModule.markMonthDirty('subscriptions', key);
        }
      }

      function totals(snapshot = service.monthSnapshot(), region = state.region) {
        const out = { CNY: 0, HKD: 0, USD: 0 };
        for (const item of snapshot.items || []) {
          if (!item.included || !service.appliesToRegion(item, region)
              || !Object.prototype.hasOwnProperty.call(out, item.currency)) continue;
          const amount = Number(item.amount);
          if (Number.isFinite(amount) && amount >= 0) {
            out[item.currency] += item.cycle === 'yearly' ? amount / 12 : amount;
          }
        }
        return out;
      }

      function syncCurrentMonth() {
        const snapshot = service.monthSnapshot();
        state.standards.fixed = {
          Mainland: service.totals(snapshot, 'Mainland'),
          Overseas: service.totals(snapshot, 'Overseas'),
        };
        standardsModule.ensureExtraStandards();
        return sharedModule.deepClone(state.standards.fixed[state.region]);
      }

      function option(value, label, selected) {
        return `<option value="${sharedModule.esc(value)}"${selected ? ' selected' : ''}>${sharedModule.esc(label)}</option>`;
      }

      function itemHtml(item) {
        const cycleLabel = item.cycle === 'yearly' ? 'Annual Amount' : 'Monthly Amount';
        return `<div class="subscription-row" data-subscription-id="${sharedModule.esc(item.id)}">
          <div class="subscription-row-primary">
            <div class="subscription-toggle-group">
              <label class="subscription-toggle" title="Turning this off keeps this and earlier months and removes the subscription from later months.">
                <input type="checkbox" data-subscription-field="includeByDefault"${item.includeByDefault ? ' checked' : ''}>
                <span>Include by default</span>
              </label>
              <label class="subscription-toggle" title="Controls whether this item counts toward the current month's fixed budget.">
                <input type="checkbox" data-subscription-field="included"${item.included ? ' checked' : ''}>
                <span>Include this month</span>
              </label>
            </div>
            <label class="field-stack subscription-name"><span>Name</span>
              <input type="text" maxlength="120" data-subscription-field="name" value="${sharedModule.esc(item.name)}" aria-label="Subscription name">
            </label>
            <button type="button" class="icon-delete" data-action="delete-subscription" title="Delete this month's subscription" aria-label="Delete subscription">✕</button>
          </div>
          <div class="subscription-row-fields">
            <label class="field-stack"><span>Cycle</span>
              <select data-subscription-field="cycle" aria-label="Billing cycle">
                ${service.option('monthly', 'Monthly', item.cycle !== 'yearly')}
                ${service.option('yearly', 'Annual', item.cycle === 'yearly')}
              </select>
            </label>
            <label class="field-stack subscription-amount"><span>${cycleLabel}</span>
              <input type="number" min="0" step="0.01" data-subscription-field="amount" value="${sharedModule.esc(item.amount)}" aria-label="Subscription amount">
            </label>
            ${service.applicabilityFieldHtml(item, 'data-subscription-field')}
          </div>
        </div>`;
      }

      function defaultDraftItems() {
        const meta = state.meta || {};
        const saved = Array.isArray(meta.default_subscriptions) ? meta.default_subscriptions : [];
        if (service.defaultCatalogConfigured(meta)) {
          return saved.map((item) => ({
            ...sharedModule.deepClone(item),
            appliesTo: service.normalizeAppliesTo(item),
          }));
        }
        const current = service.monthSnapshot();
        return (current.items || []).map((item) => ({
          id: String(item.id),
          name: String(item.name),
          currency: sharedModule.EXTRA_CURRENCIES.includes(item.currency) ? item.currency : 'CNY',
          cycle: item.cycle === 'yearly' ? 'yearly' : 'monthly',
          amount: Math.max(0, Number(item.amount) || 0),
          includeByDefault: !!item.includeByDefault,
          appliesTo: service.normalizeAppliesTo(item),
        }));
      }

      function sortDefaultDraftItems(items) {
        const currencyOrder = new Map(
          sharedModule.EXTRA_CURRENCIES.map((currency, index) => [currency, index]),
        );
        return (Array.isArray(items) ? items : []).map((item, index) => ({ item, index }))
          .sort((left, right) => {
            const leftRank = currencyOrder.has(left.item.currency)
              ? currencyOrder.get(left.item.currency) : currencyOrder.size;
            const rightRank = currencyOrder.has(right.item.currency)
              ? currencyOrder.get(right.item.currency) : currencyOrder.size;
            return leftRank - rightRank || left.index - right.index;
          })
          .map(({ item }) => item);
      }

      function visibleDefaultDraftItems() {
        const draft = state.defaultsDraft && Array.isArray(state.defaultsDraft.subscriptions)
          ? state.defaultsDraft.subscriptions : [];
        const latest = Object.entries(state.monthsByKey || {})
          .filter(([, entity]) => entity && entity.subscriptions && Array.isArray(entity.subscriptions.items))
          .sort(([left], [right]) => left.localeCompare(right))
          .at(-1);
        if (!latest) {
          return service.sortDefaultDraftItems(
            draft.filter((item) => item.includeByDefault === true),
          );
        }
        const snapshot = latest[1].subscriptions;
        const currentById = new Map(snapshot.items.map((item) => [String(item.id), item]));
        const retired = new Set(Array.isArray(snapshot.retiredIds)
          ? snapshot.retiredIds.map((id) => String(id)) : []);
        return service.sortDefaultDraftItems(draft.filter((item) => {
          const id = String(item.id);
          if (!item.includeByDefault || retired.has(id)) return false;
          const current = currentById.get(id);
          return !current || current.includeByDefault === true;
        }));
      }

      function defaultDiffCount(left, right) {
        const a = Array.isArray(left) ? left : [];
        const b = Array.isArray(right) ? right : [];
        const byId = (items) => new Map(items.map((item) => [String(item.id), item]));
        const leftById = byId(a);
        const rightById = byId(b);
        let count = 0;
        for (const id of new Set([...leftById.keys(), ...rightById.keys()])) {
          const x = leftById.get(id);
          const y = rightById.get(id);
          if (!x || !y || ['name', 'currency', 'cycle', 'amount', 'includeByDefault']
            .some((field) => field === 'amount'
              ? Number(x[field]) !== Number(y[field])
              : x[field] !== y[field])
            || ['Mainland', 'Overseas'].some((region) => (
              service.normalizeAppliesTo(x)[region] !== service.normalizeAppliesTo(y)[region]
            ))) count += 1;
        }
        return count;
      }

      function defaultItemHtml(item) {
        const cycleLabel = item.cycle === 'yearly' ? 'Annual Amount' : 'Monthly Amount';
        return `<div class="subscription-default-row" data-default-subscription-id="${sharedModule.esc(item.id)}">
          <label class="field-stack subscription-name"><span>Name</span>
            <input type="text" maxlength="120" data-default-subscription-field="name" value="${sharedModule.esc(item.name)}" aria-label="Default subscription name">
          </label>
          <label class="field-stack"><span>Currency</span>
            <select data-default-subscription-field="currency" aria-label="Default subscription currency">
              ${sharedModule.EXTRA_CURRENCIES.map((currency) => service.option(currency, currency, item.currency === currency)).join('')}
            </select>
          </label>
          <label class="field-stack"><span>Cycle</span>
            <select data-default-subscription-field="cycle" aria-label="Default billing cycle">
              ${service.option('monthly', 'Monthly', item.cycle !== 'yearly')}
              ${service.option('yearly', 'Annual', item.cycle === 'yearly')}
            </select>
          </label>
          <label class="field-stack subscription-amount"><span>${cycleLabel}</span>
            <input type="number" min="0" step="0.01" data-default-subscription-field="amount" value="${sharedModule.esc(item.amount)}" aria-label="Default subscription amount">
          </label>
          <label class="subscription-default" title="Turning this off removes the item from the default list. Saved months keep their snapshots.">
            <input type="checkbox" data-default-subscription-field="includeByDefault"${item.includeByDefault ? ' checked' : ''}>
            <span>Include by default</span>
          </label>
          ${service.applicabilityFieldHtml(item, 'data-default-subscription-field')}
          <button type="button" class="icon-delete" data-action="delete-default-subscription" title="Remove from defaults" aria-label="Delete default subscription">✕</button>
        </div>`;
      }

      function defaultsSectionHtml() {
        const items = service.visibleDefaultDraftItems();
        const rows = items.length
          ? items.map(service.defaultItemHtml).join('')
          : '<div class="subscription-empty"><strong>No default subscriptions yet</strong><span>Items added here will appear in newly created months.</span></div>';
        return `<section class="defaults-section defaults-subscriptions-section">
          <div class="defaults-section-head">
            <div><span class="eyebrow">02 · SUBSCRIPTIONS</span><h2>Manage Subscriptions</h2></div>
            <button type="button" class="text-btn" data-action="add-default-subscription">＋ Add Default Subscription</button>
          </div>
          <div class="subscription-default-column-hint" aria-hidden="true">
            <span>Item</span><span>Currency</span><span>Cycle</span><span>Amount</span><span>Include by default</span><span>Budget Regions</span>
          </div>
          <div id="subscription-defaults-list" class="subscription-list">${rows}</div>
        </section>`;
      }

      function addDefaultItem() {
        if (!state.defaultsDraft || !Array.isArray(state.defaultsDraft.subscriptions)) return null;
        const item = {
          id: service.createId(), name: 'New subscription', currency: 'CNY', cycle: 'monthly', amount: 0,
          includeByDefault: true, appliesTo: { Mainland: true, Overseas: true },
        };
        state.defaultsDraft.subscriptions.push(item);
        standardsViewModule.renderDefaultsPanel();
        const input = sharedModule.$(`[data-default-subscription-id="${item.id}"] input[data-default-subscription-field="name"]`);
        if (input) {
          input.focus();
          if (typeof input.setSelectionRange === 'function') input.setSelectionRange(0, input.value.length);
        }
        return item;
      }

      function deleteDefaultItem(id) {
        if (!state.defaultsDraft || !Array.isArray(state.defaultsDraft.subscriptions)) return false;
        const index = state.defaultsDraft.subscriptions.findIndex((item) => item.id === id);
        if (index < 0) return false;
        state.defaultsDraft.subscriptions.splice(index, 1);
        standardsViewModule.renderDefaultsPanel();
        return true;
      }

      function updateDefaultField(element) {
        const row = element && element.closest('.subscription-default-row');
        const field = element && element.dataset.defaultSubscriptionField;
        if (!row || !field || !state.defaultsDraft || !Array.isArray(state.defaultsDraft.subscriptions)) return false;
        const item = state.defaultsDraft.subscriptions.find((candidate) => candidate.id === row.dataset.defaultSubscriptionId);
        if (!item) return false;
        if (field === 'includeByDefault') {
          item.includeByDefault = !!element.checked;
          standardsViewModule.renderDefaultsPanel();
        } else if (field === 'appliesTo') {
          if (!service.updateApplicability(item, element.dataset.region, element.checked, element)) return false;
          standardsViewModule.renderDefaultsPanel();
        } else if (field === 'amount') {
          const amount = Number(element.value);
          if (!Number.isFinite(amount) || amount < 0) { element.classList.add('invalid'); return false; }
          element.classList.remove('invalid');
          item.amount = amount;
        } else if (field === 'name') {
          const name = String(element.value || '').trim();
          if (!name || name.length > 120) { element.classList.add('invalid'); return false; }
          element.classList.remove('invalid');
          item.name = name;
        } else if (field === 'currency' && sharedModule.EXTRA_CURRENCIES.includes(element.value)) {
          item.currency = element.value;
          standardsViewModule.renderDefaultsPanel();
          const rerenderedRow = sharedModule.$$('[data-default-subscription-id]')
            .find((candidate) => candidate.dataset.defaultSubscriptionId === String(item.id));
          const rerenderedField = rerenderedRow
            && rerenderedRow.querySelector('[data-default-subscription-field="currency"]');
          if (rerenderedField) rerenderedField.focus();
        } else if (field === 'cycle' && ['monthly', 'yearly'].includes(element.value)) {
          item.cycle = element.value;
          standardsViewModule.renderDefaultsPanel();
        } else {
          return false;
        }
        return true;
      }

      function renderSummary(snapshot, total) {
        const visibleItems = snapshot.items.filter((item) => service.appliesToRegion(item));
        const totalBox = sharedModule.$('#subscription-totals');
        if (totalBox) {
          totalBox.innerHTML = sharedModule.EXTRA_CURRENCIES.map((currency) => `
            <div><span>${currency}</span><strong>${sharedModule.fmtMoney(total[currency])}</strong></div>`).join('');
        }
        const count = sharedModule.$('#subscription-count');
        if (count) {
          const selected = visibleItems.filter((item) => item.included).length;
          count.textContent = `${selected} / ${visibleItems.length} included this month`;
        }
        for (const currency of sharedModule.EXTRA_CURRENCIES) {
          const meta = sharedModule.$(
            `[data-subscription-currency="${currency}"] > header span`,
          );
          if (meta) {
            const itemCount = visibleItems.filter((item) => item.currency === currency).length;
            meta.textContent = `Items: ${itemCount} · Monthly average ${sharedModule.fmtMoney(total[currency])}`;
          }
        }
        const monthLabel = sharedModule.$('#subscriptions-month-label');
        if (monthLabel) monthLabel.textContent = `${state.year}-${sharedModule.pad2(state.month)}`;
      }

      function render() {
        const snapshot = service.monthSnapshot();
        const total = service.syncCurrentMonth();
        service.renderSummary(snapshot, total);
        const list = sharedModule.$('#subscription-list');
        if (list) {
          list.innerHTML = sharedModule.EXTRA_CURRENCIES.map((currency) => {
            const items = snapshot.items.filter((item) => (
              item.currency === currency && service.appliesToRegion(item)
            ));
            const rows = items.length
              ? items.map(service.itemHtml).join('')
              : `<div class="subscription-currency-empty">No ${currency} subscriptions</div>`;
            return `<section class="subscription-currency-card" data-subscription-currency="${currency}">
              <header>
                <div class="subscription-currency-title"><strong>${currency} Subscriptions</strong><span>Items: ${items.length} · Monthly average ${sharedModule.fmtMoney(total[currency])}</span></div>
                <button type="button" class="text-btn subscription-add-button" data-action="add-subscription" data-currency="${currency}" aria-label="Add ${currency} subscription">＋ Add</button>
              </header>
              <div class="subscription-currency-list">${rows}</div>
            </section>`;
          }).join('');
        }
        return total;
      }

      function commit(message, options = {}) {
        const total = service.syncCurrentMonth();
        persistenceModule.saveState(['subscriptions']);
        standardsViewModule.renderStandards();
        if (options.renderList === false) service.renderSummary(service.monthSnapshot(), total);
        else service.render();
        if (message) feedbackModule.toast(message, 'info');
      }

      function addItem(rawCurrency = 'CNY') {
        const currency = sharedModule.EXTRA_CURRENCIES.includes(rawCurrency) ? rawCurrency : 'CNY';
        const snapshot = service.editableSnapshot();
        const item = {
          id: service.createId(),
          name: 'New subscription',
          currency,
          cycle: 'monthly',
          amount: 0,
          included: true,
          includeByDefault: !service.defaultCatalogConfigured(),
          appliesTo: { Mainland: true, Overseas: true },
        };
        snapshot.items.push(item);
        service.commit();
        const input = sharedModule.$(`[data-subscription-id="${item.id}"] input[data-subscription-field="name"]`);
        if (input) {
          input.focus();
          if (typeof input.setSelectionRange === 'function') input.setSelectionRange(0, input.value.length);
        }
      }

      function deleteItem(id) {
        const snapshot = service.editableSnapshot();
        const index = snapshot.items.findIndex((item) => item.id === id);
        if (index < 0) return false;
        if (!window.confirm(`Delete the ${service.monthKey()} subscription “${snapshot.items[index].name}”?`)) return false;
        snapshot.items.splice(index, 1);
        service.commit('Deleted the subscription for this month only.');
        return true;
      }

      function updateField(element, options = {}) {
        const row = element && element.closest('.subscription-row');
        const field = element && element.dataset.subscriptionField;
        if (!row || !field) return false;
        const snapshot = service.editableSnapshot();
        const item = snapshot.items.find((candidate) => candidate.id === row.dataset.subscriptionId);
        if (!item) return false;
        let message = null;
        if (field === 'included') {
          item.included = !!element.checked;
        } else if (field === 'includeByDefault') {
          const enabled = !!element.checked;
          if (!enabled && item.includeByDefault && !window.confirm(
            `Stop including “${item.name}” by default? It will stay in ${service.monthKey()} and earlier months and be removed from all later months.`,
          )) {
            element.checked = true;
            return false;
          }
          item.includeByDefault = enabled;
          service.updateFutureLifecycle(item.id, service.monthKey(), enabled ? item : null);
          message = enabled
            ? 'Restored the default subscription and updated later saved months.'
            : 'Removed the default subscription from later months. This month and earlier months keep their records.';
        } else if (field === 'appliesTo') {
          if (!service.updateApplicability(item, element.dataset.region, element.checked, element)) return false;
        } else if (field === 'amount') {
          const amount = Number(element.value);
          if (!Number.isFinite(amount) || amount < 0) {
            element.classList.add('invalid');
            return false;
          }
          element.classList.remove('invalid');
          item.amount = amount;
        } else if (field === 'name') {
          const name = String(element.value || '').trim();
          if (!name || name.length > 120) {
            element.classList.add('invalid');
            return false;
          }
          element.classList.remove('invalid');
          item.name = name;
        } else if (field === 'cycle' && ['monthly', 'yearly'].includes(element.value)) {
          item.cycle = element.value;
        } else {
          return false;
        }
        service.commit(message, options);
        return true;
      }

      Object.assign(service, {
        monthKey,
        createId,
        defaultCatalogConfigured,
        normalizeAppliesTo,
        appliesToRegion,
        applicabilitySummary,
        applicabilityFieldHtml,
        updateApplicability,
        monthItemFromDefault,
        mergeDraft,
        monthSnapshot,
        editableSnapshot,
        totals,
        syncCurrentMonth,
        option,
        itemHtml,
        defaultDraftItems,
        visibleDefaultDraftItems,
        sortDefaultDraftItems,
        defaultDiffCount,
        defaultItemHtml,
        defaultsSectionHtml,
        addDefaultItem,
        deleteDefaultItem,
        updateDefaultField,
        updateFutureLifecycle,
        renderSummary,
        render,
        commit,
        addItem,
        deleteItem,
        updateField,
      });
      return service;
    },
  });
})(window.BudgetModules || (window.BudgetModules = Object.create(null)));
