/* 订阅项目逐月快照与固定预算月均汇总。 */
(function register(registry) {
  'use strict';
  registry.subscriptions = Object.freeze({
    dependencies: Object.freeze(["feedback","persistence","shared","standards","standardsView","state"]),
    create({ feedback: feedbackModule, persistence: persistenceModule, shared: sharedModule, standards: standardsModule, standardsView: standardsViewModule, state: stateModule }, service = {}) {
      const { state } = stateModule;
      const { esc, opt, fmtMoney, EXTRA_CURRENCIES } = sharedModule;
      let resetting = false;

      const monthKey = () => `${state.year}-${sharedModule.pad2(state.month)}`;

      function createId() {
        const used = new Set([
          ...Object.values(state.monthsByKey || {}).flatMap((e) => {
            const s = e?.subscriptions;
            return s && typeof s === 'object' ? [...(Array.isArray(s.items) ? s.items.map((i) => i.id) : []), ...(Array.isArray(s.retiredIds) ? s.retiredIds : [])] : [];
          }),
          ...[...(state.meta?.default_subscriptions || []), ...(state.defaultsDraft?.subscriptions || [])].map((i) => i?.id).filter(Boolean),
        ]);
        return sharedModule.makeId('sub', used);
      }

      const defaultCatalogConfigured = (meta = state.meta || {}) => (
        Object.hasOwn(meta, 'default_subscriptions_configured') ? meta.default_subscriptions_configured === true : Object.hasOwn(meta, 'default_subscriptions')
      );

      function normalizeAppliesTo(item) {
        const raw = item?.appliesTo;
        if (!raw || typeof raw !== 'object') return { Mainland: true, Overseas: true };
        const n = { Mainland: raw.Mainland !== false, Overseas: raw.Overseas !== false };
        return n.Mainland || n.Overseas ? n : { Mainland: true, Overseas: true };
      }

      const appliesToRegion = (item, region = state.region) => service.normalizeAppliesTo(item)[region] === true;
      const applicabilitySummary = (item) => { const a = service.normalizeAppliesTo(item); return a.Mainland && a.Overseas ? '内地 + 海外' : (a.Mainland ? '仅内地' : '仅海外'); };

      function applicabilityFieldHtml(item, attr) {
        const a = service.normalizeAppliesTo(item);
        const box = (r, l) => `<label><input type="checkbox" ${attr}="appliesTo" data-region="${r}"${a[r] ? ' checked' : ''}><span>${l}</span></label>`;
        return `<div class="field-stack subscription-region-field"><span>适用预算</span><details class="subscription-region-picker"><summary>${service.applicabilitySummary(item)}</summary><div class="subscription-region-menu">${box('Mainland', '对内地预算使用')}${box('Overseas', '对海外预算使用')}</div></details></div>`;
      }

      function updateApplicability(item, region, checked, el) {
        if (region !== 'Mainland' && region !== 'Overseas') return false;
        const a = service.normalizeAppliesTo(item);
        a[region] = !!checked;
        if (!a.Mainland && !a.Overseas) { if (el) el.checked = true; feedbackModule.toast('订阅项目至少要适用于一个预算区域', 'warn'); return false; }
        item.appliesTo = a;
        return true;
      }

      const normalizeSubItem = (item, extra = {}) => ({
        id: String(item.id), name: String(item.name), currency: EXTRA_CURRENCIES.includes(item.currency) ? item.currency : 'CNY',
        cycle: item.cycle === 'yearly' ? 'yearly' : 'monthly', amount: Math.max(0, Number(item.amount) || 0),
        includeByDefault: !!item.includeByDefault, appliesTo: service.normalizeAppliesTo(item), ...extra,
      });
      const monthItemFromDefault = (item) => normalizeSubItem(item, { included: !!item.includeByDefault });

      function mergeDraft(inherited, draft) {
        const retired = new Set([...(inherited.retiredIds ?? []), ...(draft.retiredIds ?? [])]);
        const items = new Map(inherited.items.map((i) => [i.id, i]));
        for (const i of draft.items) items.set(i.id, i);
        for (const id of retired) items.delete(id);
        return { items: [...items.values()], retiredIds: [...retired] };
      }

      const monthSnapshot = (key = service.monthKey()) => { const s = state.monthsByKey?.[key]?.subscriptions; return s && Array.isArray(s.items) ? s : { items: [], retiredIds: [] }; };
      const editableSnapshot = () => persistenceModule.ensureLocalMonthDraft(service.monthKey()).subscriptions;

      function updateFutureLifecycle(id, sourceKey, activeItem = null) {
        const itemId = String(id), map = state.monthsByKey || {};
        const catalogItem = (Array.isArray(state.meta?.default_subscriptions) ? state.meta.default_subscriptions : []).find((i) => String(i.id) === itemId);
        for (const key of Object.keys(map).filter((k) => k > sourceKey).sort()) {
          const snap = map[key]?.subscriptions;
          if (!snap || !Array.isArray(snap.items)) continue;
          const retired = new Set(Array.isArray(snap.retiredIds) ? snap.retiredIds.map(String) : []);
          if (!activeItem) { snap.items = snap.items.filter((i) => String(i.id) !== itemId); retired.add(itemId); }
          else {
            retired.delete(itemId);
            const future = snap.items.find((i) => String(i.id) === itemId);
            if (!future) snap.items.push(service.monthItemFromDefault({ ...(catalogItem || activeItem), includeByDefault: true }));
            else future.includeByDefault = true;
          }
          snap.retiredIds = [...retired];
          persistenceModule.markMonthDirty('subscriptions', key);
        }
      }

      function totals(snapshot = service.monthSnapshot(), region = state.region) {
        const out = { CNY: 0, HKD: 0, USD: 0 };
        for (const item of snapshot.items || []) {
          if (!item.included || !service.appliesToRegion(item, region) || !Object.hasOwn(out, item.currency)) continue;
          const a = Number(item.amount);
          if (Number.isFinite(a) && a >= 0) out[item.currency] += item.cycle === 'yearly' ? a / 12 : a;
        }
        return out;
      }

      function syncCurrentMonth() {
        const snap = service.monthSnapshot();
        state.standards.fixed = { Mainland: service.totals(snap, 'Mainland'), Overseas: service.totals(snap, 'Overseas') };
        standardsModule.ensureExtraStandards();
        return sharedModule.deepClone(state.standards.fixed[state.region]);
      }

      const option = (v, l, s) => opt(v, l, s);
      const cycleSelect = (attr, item, aria) => `<select ${attr}="cycle" aria-label="${aria}">${service.option('monthly', '每月', item.cycle !== 'yearly')}${service.option('yearly', '每年', item.cycle === 'yearly')}</select>`;

      const itemHtml = (item) => `<div class="subscription-row" data-subscription-id="${esc(item.id)}">
        <div class="subscription-row-primary"><div class="subscription-toggle-group">
          <label class="subscription-toggle" title="取消后保留本月与更早月份，并从后续月份移除"><input type="checkbox" data-subscription-field="includeByDefault"${item.includeByDefault ? ' checked' : ''}><span>计入默认</span></label>
          <label class="subscription-toggle" title="只决定该项目是否计入当前月份固定预算"><input type="checkbox" data-subscription-field="included"${item.included ? ' checked' : ''}><span>计入当月预算</span></label>
        </div><label class="field-stack subscription-name"><span>名称</span><input type="text" maxlength="120" data-subscription-field="name" value="${esc(item.name)}" aria-label="订阅名称"></label>
        <button type="button" class="icon-delete" data-action="delete-subscription" title="删除本月订阅项目" aria-label="删除订阅项目">✕</button></div>
        <div class="subscription-row-fields"><label class="field-stack"><span>周期</span>${cycleSelect('data-subscription-field', item, '订阅周期')}</label>
          <label class="field-stack subscription-amount"><span>${item.cycle === 'yearly' ? '年付金额' : '月付金额'}</span><input type="number" min="0" step="0.01" data-subscription-field="amount" value="${esc(item.amount)}" aria-label="订阅金额"></label>
          ${service.applicabilityFieldHtml(item, 'data-subscription-field')}</div></div>`;

      const defaultItemHtml = (item) => `<div class="subscription-default-row" data-default-subscription-id="${esc(item.id)}">
        <label class="field-stack subscription-name"><span>名称</span><input type="text" maxlength="120" data-default-subscription-field="name" value="${esc(item.name)}" aria-label="默认订阅名称"></label>
        <label class="field-stack"><span>币种</span><select data-default-subscription-field="currency" aria-label="默认订阅币种">${EXTRA_CURRENCIES.map((c) => service.option(c, c, item.currency === c)).join('')}</select></label>
        <label class="field-stack"><span>周期</span>${cycleSelect('data-default-subscription-field', item, '默认订阅周期')}</label>
        <label class="field-stack subscription-amount"><span>${item.cycle === 'yearly' ? '年付金额' : '月付金额'}</span><input type="number" min="0" step="0.01" data-default-subscription-field="amount" value="${esc(item.amount)}" aria-label="默认订阅金额"></label>
        <label class="subscription-default" title="取消后从默认清单隐藏；已经保存的月份不改变"><input type="checkbox" data-default-subscription-field="includeByDefault"${item.includeByDefault ? ' checked' : ''}><span>计入默认</span></label>
        ${service.applicabilityFieldHtml(item, 'data-default-subscription-field')}
        <button type="button" class="icon-delete" data-action="delete-default-subscription" title="从默认订阅中删除" aria-label="删除默认订阅项目">✕</button></div>`;

      function defaultDraftItems() {
        const meta = state.meta || {}, saved = Array.isArray(meta.default_subscriptions) ? meta.default_subscriptions : [];
        return service.defaultCatalogConfigured(meta)
          ? saved.map((i) => ({ ...sharedModule.deepClone(i), appliesTo: service.normalizeAppliesTo(i) }))
          : (service.monthSnapshot().items || []).map((i) => normalizeSubItem(i));
      }

      function sortDefaultDraftItems(items) {
        const order = new Map(EXTRA_CURRENCIES.map((c, i) => [c, i]));
        return (Array.isArray(items) ? items : []).map((item, index) => ({ item, index }))
          .sort((a, b) => ((order.get(a.item.currency) ?? order.size) - (order.get(b.item.currency) ?? order.size)) || a.index - b.index).map((x) => x.item);
      }

      function visibleDefaultDraftItems() {
        const draft = Array.isArray(state.defaultsDraft?.subscriptions) ? state.defaultsDraft.subscriptions : [];
        const latest = Object.entries(state.monthsByKey || {}).filter(([, e]) => Array.isArray(e?.subscriptions?.items)).sort(([a], [b]) => a.localeCompare(b)).at(-1);
        if (!latest) return service.sortDefaultDraftItems(draft.filter((i) => i.includeByDefault === true));
        const snap = latest[1].subscriptions, byId = new Map(snap.items.map((i) => [String(i.id), i]));
        const retired = new Set(Array.isArray(snap.retiredIds) ? snap.retiredIds.map(String) : []);
        return service.sortDefaultDraftItems(draft.filter((i) => i.includeByDefault && !retired.has(String(i.id)) && (!byId.get(String(i.id)) || byId.get(String(i.id)).includeByDefault === true)));
      }

      function defaultDiffCount(left, right) {
        const toMap = (arr) => new Map((Array.isArray(arr) ? arr : []).map((i) => [String(i.id), i]));
        const l = toMap(left), r = toMap(right);
        let count = 0;
        for (const id of new Set([...l.keys(), ...r.keys()])) {
          const x = l.get(id), y = r.get(id);
          if (!x || !y || ['name', 'currency', 'cycle', 'amount', 'includeByDefault'].some((f) => (f === 'amount' ? Number(x[f]) !== Number(y[f]) : x[f] !== y[f]))
            || ['Mainland', 'Overseas'].some((reg) => service.normalizeAppliesTo(x)[reg] !== service.normalizeAppliesTo(y)[reg])) count += 1;
        }
        return count;
      }

      function defaultsSectionHtml() {
        const items = service.visibleDefaultDraftItems();
        const rows = items.length ? items.map(service.defaultItemHtml).join('') : '<div class="subscription-empty"><strong>暂无默认订阅项目</strong><span>在这里建立的项目会出现在以后新建的月份中。</span></div>';
        return `<section class="defaults-section defaults-subscriptions-section"><div class="defaults-section-head"><div><h2>订阅项目管理</h2></div><button type="button" class="text-btn" data-action="add-default-subscription">＋ 新增默认订阅</button></div><div class="subscription-default-column-hint" aria-hidden="true"><span>项目</span><span>币种</span><span>周期</span><span>金额</span><span>计入默认</span><span>适用预算</span></div><div id="subscription-defaults-list" class="subscription-list">${rows}</div></section>`;
      }

      const focusName = (sel) => { const inp = sharedModule.$(sel); if (inp) { inp.focus(); inp.setSelectionRange?.(0, inp.value.length); } };

      function addDefaultItem() {
        if (!Array.isArray(state.defaultsDraft?.subscriptions)) return null;
        const item = { id: service.createId(), name: '新订阅', currency: 'CNY', cycle: 'monthly', amount: 0, includeByDefault: true, appliesTo: { Mainland: true, Overseas: true } };
        state.defaultsDraft.subscriptions.push(item); standardsViewModule.renderDefaultsPanel();
        focusName(`[data-default-subscription-id="${item.id}"] input[data-default-subscription-field="name"]`);
        return item;
      }

      function deleteDefaultItem(id) {
        const subs = state.defaultsDraft?.subscriptions, idx = Array.isArray(subs) ? subs.findIndex((i) => i.id === id) : -1;
        if (idx < 0) return false;
        subs.splice(idx, 1); standardsViewModule.renderDefaultsPanel(); return true;
      }

      function applyCommonField(item, field, el) {
        if (field === 'appliesTo') return service.updateApplicability(item, el.dataset.region, el.checked, el);
        if (field === 'amount') {
          const a = Number(el.value);
          if (!Number.isFinite(a) || a < 0) { el.classList.add('invalid'); return false; }
          el.classList.remove('invalid'); item.amount = a; return true;
        }
        if (field === 'name') {
          const n = String(el.value || '').trim();
          if (!n || n.length > 120) { el.classList.add('invalid'); return false; }
          el.classList.remove('invalid'); item.name = n; return true;
        }
        if (field === 'cycle' && (el.value === 'monthly' || el.value === 'yearly')) { item.cycle = el.value; return true; }
        return null;
      }

      function updateDefaultField(el) {
        const row = el?.closest('.subscription-default-row'), field = el?.dataset.defaultSubscriptionField;
        const item = row && field && Array.isArray(state.defaultsDraft?.subscriptions) && state.defaultsDraft.subscriptions.find((i) => i.id === row.dataset.defaultSubscriptionId);
        if (!item) return false;
        if (field === 'includeByDefault') { item.includeByDefault = !!el.checked; standardsViewModule.renderDefaultsPanel(); return true; }
        if (field === 'currency' && EXTRA_CURRENCIES.includes(el.value)) {
          item.currency = el.value; standardsViewModule.renderDefaultsPanel();
          sharedModule.$$('[data-default-subscription-id]').find((r) => r.dataset.defaultSubscriptionId === String(item.id))?.querySelector('[data-default-subscription-field="currency"]')?.focus();
          return true;
        }
        const ok = applyCommonField(item, field, el);
        if (!ok) return false;
        if (field === 'appliesTo' || field === 'cycle') standardsViewModule.renderDefaultsPanel();
        return true;
      }

      function renderSummary(snapshot, total) {
        const visible = snapshot.items.filter((i) => service.appliesToRegion(i));
        sharedModule.setHtml('#subscription-totals', EXTRA_CURRENCIES.map((c) => `<div><span>${c}</span><strong>${fmtMoney(total[c])}</strong></div>`).join(''));
        sharedModule.setText('#subscription-count', `${visible.filter((i) => i.included).length} / ${visible.length} 项计入本月`);
        for (const c of EXTRA_CURRENCIES) sharedModule.setText(`[data-subscription-currency="${c}"] > header span`, `${visible.filter((i) => i.currency === c).length} 项 · 月均 ${fmtMoney(total[c])}`);
        sharedModule.setText('#subscriptions-month-label', `${state.year}年${state.month}月`);
      }

      function render() {
        updateResetControl();
        const snap = service.monthSnapshot(), total = service.syncCurrentMonth();
        service.renderSummary(snap, total);
        sharedModule.setHtml('#subscription-list', EXTRA_CURRENCIES.map((c) => {
          const items = snap.items.filter((i) => i.currency === c && service.appliesToRegion(i));
          const rows = items.length ? items.map(service.itemHtml).join('') : `<div class="subscription-currency-empty">暂无 ${c} 订阅</div>`;
          return `<section class="subscription-currency-card" data-subscription-currency="${c}"><header><div class="subscription-currency-title"><strong>${c} 订阅项目</strong><span>${items.length} 项 · 月均 ${fmtMoney(total[c])}</span></div><button type="button" class="text-btn subscription-add-button" data-action="add-subscription" data-currency="${c}" aria-label="新增 ${c} 本月订阅">＋ 新增</button></header><div class="subscription-currency-list">${rows}</div></section>`;
        }).join(''));
        return total;
      }

      function updateResetControl() {
        const btn = sharedModule.$('#btn-reset-subscriptions'), list = sharedModule.$('#subscription-list');
        if (btn) { btn.disabled = resetting || !(state.monthsByKey[service.monthKey()]?.revision > 0); btn.textContent = resetting ? '正在恢复…' : '恢复默认'; }
        if (list) list.inert = resetting;
      }

      async function resetToDefaults() {
        const key = service.monthKey();
        if (resetting || !(state.monthsByKey[key]?.revision > 0)) return false;
        resetting = true; updateResetControl();
        try { await persistenceModule.resetMonthSubscriptions(key); feedbackModule.toast(`已恢复 ${key} 的默认订阅`, 'success'); return true; }
        catch (err) { feedbackModule.toast(`恢复默认订阅失败：${err.message}`, 'error'); return false; }
        finally { resetting = false; updateResetControl(); }
      }

      function commit(message, options = {}) {
        const total = service.syncCurrentMonth();
        persistenceModule.saveState(['subscriptions']); standardsViewModule.renderStandards();
        if (options.renderList === false) service.renderSummary(service.monthSnapshot(), total); else service.render();
        if (message) feedbackModule.toast(message, 'info');
      }

      function addItem(rawCurrency = 'CNY') {
        const item = { id: service.createId(), name: '新订阅', currency: EXTRA_CURRENCIES.includes(rawCurrency) ? rawCurrency : 'CNY', cycle: 'monthly', amount: 0, included: true, includeByDefault: !service.defaultCatalogConfigured(), appliesTo: { Mainland: true, Overseas: true } };
        service.editableSnapshot().items.push(item); service.commit();
        focusName(`[data-subscription-id="${item.id}"] input[data-subscription-field="name"]`);
      }

      function deleteItem(id) {
        const snap = service.editableSnapshot(), idx = snap.items.findIndex((i) => i.id === id);
        if (idx < 0 || !window.confirm(`只删除 ${service.monthKey()} 的订阅项目“${snap.items[idx].name}”？`)) return false;
        const [removed] = snap.items.splice(idx, 1);
        if (removed?.includeByDefault === false) snap.retiredIds = [...new Set([...(Array.isArray(snap.retiredIds) ? snap.retiredIds.map(String) : []), String(removed.id)])];
        service.commit('已删除本月订阅项目；其它月份未改变');
        return true;
      }

      function updateField(el, options = {}) {
        const row = el?.closest('.subscription-row'), field = el?.dataset.subscriptionField;
        const item = row && field && service.editableSnapshot().items.find((i) => i.id === row.dataset.subscriptionId);
        if (!item) return false;
        let msg = null;
        if (field === 'included') item.included = !!el.checked;
        else if (field === 'includeByDefault') {
          const enabled = !!el.checked;
          if (!enabled && item.includeByDefault && !window.confirm(`永久取消订阅“${item.name}”？本月与更早月份会保留，${service.monthKey()} 之后已有和新建的月份都会移除该项目。`)) { el.checked = true; return false; }
          item.includeByDefault = enabled;
          service.updateFutureLifecycle(item.id, service.monthKey(), enabled ? item : null);
          msg = enabled ? '已恢复为默认订阅，并同步到后续已有月份' : '已永久取消默认订阅；本月与更早月份保持不变';
        } else if (!applyCommonField(item, field, el)) return false;
        service.commit(msg, options);
        return true;
      }

      return Object.assign(service, {
        monthKey, createId, defaultCatalogConfigured, normalizeAppliesTo, appliesToRegion,
        applicabilitySummary, applicabilityFieldHtml, updateApplicability, monthItemFromDefault,
        mergeDraft, monthSnapshot, editableSnapshot, totals, syncCurrentMonth, option, itemHtml,
        defaultDraftItems, visibleDefaultDraftItems, sortDefaultDraftItems, defaultDiffCount,
        defaultItemHtml, defaultsSectionHtml, addDefaultItem, deleteDefaultItem, updateDefaultField,
        updateFutureLifecycle, renderSummary, render, updateResetControl, resetToDefaults,
        commit, addItem, deleteItem, updateField,
      });
    },
  });
})(window.BudgetModules || (window.BudgetModules = Object.create(null)));
