/* v2 月份实体、全局实体的唯一写队列与本地未同步镜像。 */
(function register(registry) {
  'use strict';
  registry.persistence = Object.freeze({
    dependencies: Object.freeze(["http","feedback","itinerary","lifecycle","monthly","results","shared","standards","state","subscriptions"]),
    create({ http: apiModule, feedback: feedbackModule, itinerary: itineraryModule, lifecycle: lifecycleModule, monthly: monthlyModule, results: resultsModule, shared: sharedModule, standards: standardsModule, state: stateModule, subscriptions: subscriptionsModule }, service = {}) {
      const { state } = stateModule;
      const MONTH_FIELDS = Object.freeze(['itinerary', 'options', 'standards', 'subscriptions']);
      const GLOBAL_FIELDS = Object.freeze(['annualBudgetsByYear', 'annualResultsByYear', 'assetPortfoliosById']);
      const STORE_KEY = 'budget-web-state-v2', UNSYNCED_KEY = 'budget-web-state-v2-unsynced', MAX_KEPT_MONTHS = 60;
      const clone = (v) => sharedModule.deepClone(v);
      const runtime = {
        persistTimer: null, persistChain: Promise.resolve(), serverStateReady: false, localMirrorReady: false,
        monthConflicts: Object.create(null), globalConflicts: new Map(), pendingRetirements: new Map(),
        serverMonthBaselines: Object.create(null), globalBaseline: null,
        dirtyMonthFields: Object.create(null), dirtyGlobalFields: new Set(),
      };

      function sameValue(a, b) {
        if (a === b) return true;
        if (!a || !b || typeof a !== 'object' || typeof b !== 'object' || Array.isArray(a) !== Array.isArray(b)) return false;
        const keys = Object.keys(a);
        return keys.length === Object.keys(b).length && keys.every((k) => Object.hasOwn(b, k) && sameValue(a[k], b[k]));
      }

      const omitKeys = (obj, drop) => Object.fromEntries(Object.entries(obj).filter(([k]) => !drop.includes(k)));
      const compactResult = (r) => (!r || typeof r !== 'object' ? (r == null ? null : {}) : omitKeys(r, ['rates', 'rates_dict']));

      function cleanYearMap(map, transform) {
        const out = {};
        for (const [y, val] of Object.entries(map && typeof map === 'object' ? map : {})) {
          if (!/^\d{4}$/.test(y) || !val || typeof val !== 'object') continue;
          const clean = transform(val);
          if (Object.keys(clean).length) out[y] = clean;
        }
        return out;
      }

      const cleanAnnualBudgetsMap = (map) => cleanYearMap(map, (amounts) => {
        const clean = {};
        for (const [rc, ra] of Object.entries(amounts)) {
          const c = String(rc).trim().toUpperCase(), a = Number(ra);
          if (/^[A-Z]{2,6}$/.test(c) && Number.isFinite(a) && a >= 0) clean[c] = a;
        }
        return clean;
      });
      const compactAnnualResultsMap = (map) => cleanYearMap(map, (r) => omitKeys(r, ['rates', 'rates_dict', 'series']));

      function defaultStandardsSnapshot() {
        const m = state.meta || {}, d = m.default_standards || { variable: {}, travel: {} };
        return {
          _snapshot: true, variable: clone(d.variable || {}), travel: clone(d.travel || {}),
          custom_locations: [], custom_currencies: {},
          _locations: clone(m.locations || []), _location_names: clone(m.location_names || {}), _currency_names: clone(m.currency_names || {}),
        };
      }

      const monthData = (e) => {
        const s = e && typeof e === 'object' ? e : {};
        return {
          itinerary: itineraryModule.exclusiveItineraryMonth(s.itinerary || {}),
          options: clone(s.options || monthlyModule.defaultMonthOptions()),
          standards: clone(s.standards || service.defaultStandardsSnapshot()),
          subscriptions: clone(s.subscriptions || { items: [], retiredIds: [] }),
          result: service.compactResult(s.result),
        };
      };

      const ensureLocalMonthDraft = (key = monthlyModule.monthKey()) => state.monthsByKey[key] || (state.monthsByKey[key] = {
        schemaVersion: 2, month: key, revision: 0, updatedAt: new Date().toISOString(),
        itinerary: {}, options: monthlyModule.defaultMonthOptions(),
        standards: service.defaultStandardsSnapshot(), subscriptions: { items: [], retiredIds: [] }, result: null,
      });

      function markMonthDirty(field, key = monthlyModule.monthKey()) {
        if (!MONTH_FIELDS.includes(field)) throw new Error(`未知月份字段：${field}`);
        const cur = service.ensureLocalMonthDraft(key), blocked = runtime.monthConflicts[key];
        if (blocked?.has(field) && !sameValue(cur[field], blocked.get(field))) blocked.delete(field);
        (runtime.dirtyMonthFields[key] ||= new Set()).add(field);
        service.writeLocalCache(service.snapshotBundle());
      }

      function markGlobalDirty(field) {
        if (!GLOBAL_FIELDS.includes(field)) throw new Error(`未知全局字段：${field}`);
        for (const [k, c] of runtime.globalConflicts) {
          if (c.field === field && !sameValue((state[field] || {})[c.id], c.value)) runtime.globalConflicts.delete(k);
        }
        runtime.dirtyGlobalFields.add(field);
        service.writeLocalCache(service.snapshotBundle());
      }

      const globalData = () => ({
        annualBudgetsByYear: service.cleanAnnualBudgetsMap(state.annualBudgetsByYear),
        annualResultsByYear: service.compactAnnualResultsMap(state.annualResultsByYear),
        assetPortfoliosById: clone(state.assetPortfoliosById || {}),
      });
      const changedKeys = (a, b) => [...new Set([...Object.keys(a), ...Object.keys(b)])].filter((id) => !sameValue(a[id], b[id]));

      function snapshotBundle() {
        const dirtyMonths = {}, global = service.globalData(), globalBase = {};
        for (const [k, f] of Object.entries(runtime.dirtyMonthFields)) if (f?.size) dirtyMonths[k] = [...f];
        for (const f of runtime.dirtyGlobalFields) {
          const base = runtime.globalBaseline?.[f];
          if (base) globalBase[f] = Object.fromEntries(changedKeys(base, global[f]).map((id) => [id, base[id] ?? null]));
        }
        return {
          schemaVersion: 2, updatedAt: new Date().toISOString(), months: clone(state.monthsByKey || {}),
          global: { schemaVersion: 2, revision: state.globalRevision || 0, selectedMonth: state.year && state.month ? monthlyModule.monthKey() : null, ...global },
          dirty: { months: dirtyMonths, global: [...runtime.dirtyGlobalFields], globalBase },
        };
      }

      function writeLocalCache(bundle) {
        try {
          const snap = clone(bundle || service.snapshotBundle());
          const keys = Object.keys(snap.months || {}).sort(), cur = state.year && state.month ? monthlyModule.monthKey() : null;
          while (keys.length > MAX_KEPT_MONTHS) {
            const idx = keys.findIndex((k) => k !== cur && !(snap.dirty.months[k] || []).length);
            if (idx < 0) break;
            delete snap.months[keys.splice(idx, 1)[0]];
          }
          const jKey = `${UNSYNCED_KEY}-${lifecycleModule.TAB_ID}`;
          if (Object.keys(snap.dirty.months || {}).length || (snap.dirty.global || []).length) {
            const j = { ...snap, months: {}, global: { revision: snap.global.revision } };
            for (const m of Object.keys(snap.dirty.months)) j.months[m] = snap.months[m];
            for (const f of snap.dirty.global) {
              const map = snap.global[f], base = snap.dirty.globalBase?.[f];
              j.global[f] = base ? Object.fromEntries(Object.keys(base).filter((id) => Object.hasOwn(map, id)).map((id) => [id, map[id]])) : map;
            }
            localStorage.setItem(jKey, JSON.stringify(j));
          } else localStorage.removeItem(jKey);
          if (localStorage.getItem(UNSYNCED_KEY) !== '1') localStorage.setItem(STORE_KEY, JSON.stringify(snap));
        } catch (err) { console.warn('本机 v2 状态镜像写入失败', err); }
      }

      function readLocalBundle(key = STORE_KEY) {
        try {
          const parsed = JSON.parse(localStorage.getItem(key) || 'null');
          return parsed?.schemaVersion === 2 ? parsed : null;
        } catch (err) { console.warn('本机 v2 状态镜像读取失败', err); return null; }
      }

      function hydrateGlobal(g) {
        state.globalRevision = Number.isInteger(g.revision) ? g.revision : 0;
        state.annualBudgetsByYear = service.cleanAnnualBudgetsMap(g.annualBudgetsByYear || {});
        state.annualResultsByYear = service.compactAnnualResultsMap(g.annualResultsByYear || {});
        state.assetPortfoliosById = clone(g.assetPortfoliosById || {});
      }

      function resetTracking(months, g) {
        runtime.serverMonthBaselines = clone(months);
        runtime.globalBaseline = clone(g);
        runtime.monthConflicts = Object.create(null);
        runtime.globalConflicts.clear();
        runtime.dirtyMonthFields = Object.create(null);
        runtime.dirtyGlobalFields = new Set();
      }

      function applyServerData(monthBundle, globalDoc) {
        const months = monthBundle?.months && typeof monthBundle.months === 'object' ? monthBundle.months : {};
        const g = globalDoc && typeof globalDoc === 'object' ? globalDoc : {};
        state.monthsByKey = clone(months);
        hydrateGlobal(g);
        resetTracking(months, g);
        runtime.serverStateReady = runtime.localMirrorReady = true;
        return g.selectedMonth || null;
      }

      function validateDocument(doc, month = null) {
        const fields = month ? MONTH_FIELDS : GLOBAL_FIELDS;
        if (doc?.schemaVersion !== 2 || !Number.isSafeInteger(doc.revision) || doc.revision < (month ? 1 : 0)
            || !fields.every((f) => doc[f] && typeof doc[f] === 'object' && !Array.isArray(doc[f]))
            || (month && (doc.month !== month || !Object.hasOwn(doc, 'result')))) {
          throw new Error('服务器未返回完整有效的保存版本，请刷新后重试');
        }
        return doc;
      }

      function acceptSavedMonth(doc, sent = {}, expectedMonth = doc?.month) {
        if (!expectedMonth) return false;
        validateDocument(doc, expectedMonth);
        const key = doc.month, base = runtime.serverMonthBaselines[key];
        if (base && base.revision > doc.revision) return false;
        const dirty = runtime.dirtyMonthFields[key], cur = state.monthsByKey[key];
        const curData = dirty?.size ? service.monthData(cur) : {}, merged = clone(doc);
        for (const f of Array.from(dirty || [])) {
          if (Object.hasOwn(sent, f) && sameValue(curData[f], sent[f])) dirty.delete(f);
          else merged[f] = clone(cur[f]);
        }
        if (dirty && !dirty.size) delete runtime.dirtyMonthFields[key];
        if (dirty?.size && merged.result) Object.assign(merged.result, { stale: true, staleReason: '月份输入已更新，请重新计算' });
        state.monthsByKey[key] = merged;
        runtime.serverMonthBaselines[key] = clone(doc);
        service.writeLocalCache(service.snapshotBundle());
        return true;
      }

      function applyLocalRecovery(bundle) {
        if (bundle?.schemaVersion !== 2 || !bundle.dirty) return false;
        let recovered = false;
        for (const [key, fields] of Object.entries(bundle.dirty.months || {})) {
          const cached = bundle.months?.[key];
          if (!cached || !Array.isArray(fields) || !fields.length) continue;
          const target = state.monthsByKey[key] || service.ensureLocalMonthDraft(key);
          for (const f of fields) {
            if (!MONTH_FIELDS.includes(f)) continue;
            target[f] = f === 'subscriptions' && cached.revision === 0
              ? subscriptionsModule.mergeDraft(target.subscriptions, cached.subscriptions) : clone(cached[f]);
            (runtime.dirtyMonthFields[key] ||= new Set()).add(f);
          }
          recovered = true;
        }
        for (const f of bundle.dirty.global || []) {
          if (!GLOBAL_FIELDS.includes(f)) continue;
          const map = bundle.global?.[f] || {}, base = bundle.dirty.globalBase?.[f];
          if (base) for (const id of Object.keys(base)) {
            if (Object.hasOwn(map, id)) state[f][id] = clone(map[id]); else delete state[f][id];
          } else state[f] = clone(map);
          runtime.dirtyGlobalFields.add(f);
          recovered = true;
        }
        return recovered;
      }

      function applyOfflineBundle(bundle) {
        runtime.localMirrorReady = true;
        if (bundle?.schemaVersion !== 2) return null;
        state.monthsByKey = clone(bundle.months || {});
        const g = bundle.global || {};
        hydrateGlobal(g);
        runtime.dirtyMonthFields = Object.create(null);
        for (const [k, f] of Object.entries(bundle.dirty?.months || {})) runtime.dirtyMonthFields[k] = new Set(f.filter((x) => MONTH_FIELDS.includes(x)));
        runtime.dirtyGlobalFields = new Set((bundle.dirty?.global || []).filter((x) => GLOBAL_FIELDS.includes(x)));
        runtime.globalBaseline = clone(g);
        for (const f of runtime.dirtyGlobalFields) {
          const base = bundle.dirty.globalBase?.[f];
          if (!base) { delete runtime.globalBaseline[f]; continue; }
          for (const [id, v] of Object.entries(base)) {
            if (v === null) delete runtime.globalBaseline[f][id]; else runtime.globalBaseline[f][id] = clone(v);
          }
        }
        return g.selectedMonth || null;
      }

      function mergeMonthAfterConflict(key, latest) {
        const base = runtime.serverMonthBaselines[key] || {}, local = state.monthsByKey[key] || {};
        const dirty = runtime.dirtyMonthFields[key] || new Set(), merged = clone(latest), conflicts = [];
        const diffMonth = base.createdAt && latest.createdAt !== base.createdAt, blocked = new Map();
        for (const f of Array.from(dirty)) {
          const bv = base[f], lv = local[f], rv = latest[f];
          if (diffMonth && !sameValue(lv, rv)) { merged[f] = clone(lv); conflicts.push(f); }
          else if (service.sameValue(rv, bv)) merged[f] = clone(lv);
          else if (service.sameValue(lv, bv) || service.sameValue(lv, rv)) dirty.delete(f);
          else { merged[f] = clone(lv); conflicts.push(f); }
        }
        if (dirty.size && merged.result) Object.assign(merged.result, { stale: true, staleReason: '月份输入已更新，请重新计算' });
        for (const f of conflicts) blocked.set(f, clone(merged[f]));
        runtime.monthConflicts[key] = blocked;
        state.monthsByKey[key] = merged;
        runtime.serverMonthBaselines[key] = clone(latest);
        if (key === monthlyModule.monthKey() && sharedModule.$('#month-label')) monthlyModule.switchMonthData({ resetManualDates: false });
        return conflicts;
      }

      async function refreshDefaultsMeta() {
        const previous = state.meta;
        try {
          const latest = await apiModule.api('/api/meta', { timeout: 15000 });
          if (state.meta === previous) {
            state.meta = latest;
            monthlyModule.onDefaultsMetaRefreshed();
          }
        } catch (_) {}
      }

      async function requestMonthCreation(key) {
        try {
          const res = await apiModule.api(`/api/months/${encodeURIComponent(key)}/ensure`, {
            method: 'POST', body: { defaults_revision: state.meta.defaults_revision }, timeout: 15000,
          });
          return validateDocument(res.month, key);
        } catch (err) {
          if (err.code === 'DEFAULTS_CONFLICT') await refreshDefaultsMeta();
          throw err;
        }
      }

      async function casPutLoop({ path, month, getPayload, getBaseRev, onSaved, onConflict, conflictToast, notifyFailure }) {
        for (let attempt = 0; attempt < 2; attempt += 1) {
          try {
            const baseRev = getBaseRev(), sent = getPayload();
            const saved = await apiModule.api(path, { method: 'PUT', body: { base_revision: baseRev, data: sent }, timeout: 20000 });
            if (!month) validateDocument(saved);
            if (!saved || !Number.isSafeInteger(saved.revision) || saved.revision < baseRev) throw new Error('服务器返回了早于本次保存的版本');
            onSaved(saved, sent);
            return true;
          } catch (err) {
            if (err.code !== 'STATE_CONFLICT') throw err;
            const latest = validateDocument(await apiModule.api(path, { timeout: 15000 }), month);
            const conflicts = onConflict(latest);
            if (conflicts.length) {
              if (notifyFailure) feedbackModule.toast(conflictToast(conflicts), 'warn');
              return false;
            }
          }
        }
        return false;
      }

      async function flushMonth(key, notifyFailure) {
        const dirty = runtime.dirtyMonthFields[key];
        if (!dirty?.size) return true;
        if (runtime.monthConflicts[key]?.size) return false;
        try {
          let entity = state.monthsByKey[key], baseline = runtime.serverMonthBaselines[key];
          if (!baseline || entity.revision === 0) {
            if (!baseline && entity.revision === 0 && !monthlyModule.confirmMonthCreation(...key.split('-').map(Number))) {
              delete state.monthsByKey[key]; delete runtime.dirtyMonthFields[key];
              if (monthlyModule.monthKey() === key) monthlyModule.switchMonthData();
              service.writeLocalCache(service.snapshotBundle());
              return true;
            }
            baseline = await service.requestMonthCreation(key);
            const merged = clone(baseline);
            for (const f of dirty) merged[f] = f === 'subscriptions' ? subscriptionsModule.mergeDraft(baseline.subscriptions, entity.subscriptions) : clone(entity[f]);
            state.monthsByKey[key] = merged; runtime.serverMonthBaselines[key] = clone(baseline);
            if (key === monthlyModule.monthKey() && sharedModule.$('#month-label')) {
              if (!sameValue(entity.subscriptions, merged.subscriptions) || !sameValue(entity.standards, merged.standards)) monthlyModule.switchMonthData();
              else subscriptionsModule.updateResetControl();
            }
            entity = merged;
          }
          return await casPutLoop({
            path: `/api/months/${encodeURIComponent(key)}`, month: key, notifyFailure,
            getBaseRev: () => baseline.revision, getPayload: () => service.monthData(entity),
            onSaved: (saved, sent) => { if (state.monthsByKey[key]) service.acceptSavedMonth(saved, sent, key); },
            onConflict: (latest) => {
              const c = service.mergeMonthAfterConflict(key, latest);
              baseline = runtime.serverMonthBaselines[key]; entity = state.monthsByKey[key];
              return c;
            },
            conflictToast: (c) => `${key} 的 ${c.join('、')} 已在另一标签页修改；本机内容仍保留，请核对后再次保存。`,
          });
        } catch (err) {
          console.warn(`同步月份实体 ${key} 失败`, err);
          if (notifyFailure && !state.persistFailureNotified) {
            state.persistFailureNotified = true;
            feedbackModule.toast('月份数据暂时无法写入服务器；本次修改仍保存在浏览器镜像中。', 'warn');
          }
          return false;
        }
      }

      function mergeGlobalAfterConflict(latest) {
        const base = runtime.globalBaseline || {}, local = service.globalData(), conflicts = [];
        for (const f of GLOBAL_FIELDS) {
          const prev = base[f] || {}, remote = latest[f] || {}, merged = clone(remote);
          if (runtime.dirtyGlobalFields.has(f)) {
            for (const k of changedKeys(prev, local[f])) {
              const v = local[f][k];
              if (sameValue(v, remote[k])) continue;
              if (!sameValue(remote[k], prev[k])) {
                if (f === 'annualResultsByYear') continue;
                const ck = `${f}.${k}`;
                conflicts.push(ck);
                runtime.globalConflicts.set(ck, { field: f, id: k, value: v === undefined ? undefined : clone(v) });
              }
              if (Object.hasOwn(local[f], k)) merged[k] = clone(v); else delete merged[k];
            }
          }
          state[f] = merged;
          if (sameValue(merged, remote)) runtime.dirtyGlobalFields.delete(f);
        }
        runtime.globalBaseline = clone(latest); state.globalRevision = latest.revision || 0;
        return conflicts;
      }

      async function flushGlobal(notifyFailure) {
        if (!runtime.dirtyGlobalFields.size) return true;
        if (runtime.globalConflicts.size) return false;
        try {
          let baseline = runtime.globalBaseline || { revision: 0 };
          return await casPutLoop({
            path: '/api/global', month: null, notifyFailure,
            getBaseRev: () => baseline.revision || 0, getPayload: () => service.globalData(),
            onSaved: (saved, sent) => {
              state.globalRevision = saved.revision;
              const cur = service.globalData();
              for (const f of GLOBAL_FIELDS) if (sameValue(cur[f], sent[f])) { state[f] = clone(saved[f] || {}); runtime.dirtyGlobalFields.delete(f); }
              runtime.globalBaseline = clone(saved);
            },
            onConflict: (latest) => { const c = service.mergeGlobalAfterConflict(latest); baseline = latest; return c; },
            conflictToast: () => '年度或资产数据已在另一标签页修改；本机内容仍保留，请核对后再次保存。',
          });
        } catch (err) {
          console.warn('同步 global.json 失败', err);
          if (notifyFailure && !state.persistFailureNotified) {
            state.persistFailureNotified = true;
            feedbackModule.toast('年度或资产数据暂时无法写入服务器；本次修改仍保存在浏览器镜像中。', 'warn');
          }
          return false;
        }
      }

      async function flushPersist(notifyFailure = true) {
        if (!runtime.serverStateReady) return false;
        let saved;
        do {
          const keys = Object.keys(runtime.dirtyMonthFields).filter((k) => runtime.dirtyMonthFields[k].size);
          const months = await Promise.all(keys.map((k) => service.flushMonth(k, notifyFailure)));
          const globalSaved = await service.flushGlobal(notifyFailure);
          saved = months.every(Boolean) && globalSaved;
        } while (saved && (Object.values(runtime.dirtyMonthFields).some((f) => f.size) || runtime.dirtyGlobalFields.size));
        if (saved) state.persistFailureNotified = false;
        service.writeLocalCache(service.snapshotBundle());
        return saved;
      }

      function enqueueWrite(op = () => service.flushPersist()) {
        const write = runtime.persistChain.then(op);
        runtime.persistChain = write.then(() => undefined, () => undefined);
        return write;
      }

      const schedulePersist = () => { clearTimeout(runtime.persistTimer); runtime.persistTimer = setTimeout(enqueueWrite, 350); };

      function persist(mode, scope = 'all') {
        if (lifecycleModule.runtime.tabUnregistered && mode !== 'unload') return null;
        if (scope === 'annual') { service.markGlobalDirty('annualBudgetsByYear'); service.markGlobalDirty('annualResultsByYear'); }
        else if (scope === 'assets') service.markGlobalDirty('assetPortfoliosById');
        service.writeLocalCache(service.snapshotBundle());
        if (mode === 'unload') return service.finalWriteBundle();
        if (mode === 'now') { clearTimeout(runtime.persistTimer); return enqueueWrite(); }
        service.schedulePersist();
        return null;
      }

      function saveState(fields = ['options'], markSaved = false) {
        service.ensureLocalMonthDraft();
        if (fields.includes('options')) monthlyModule.saveMonthOptions(markSaved);
        if (fields.includes('standards')) standardsModule.snapshotOverridesIntoState();
        for (const f of fields) service.markMonthDirty(f);
        resultsModule.markCurrentResultStale();
        return service.persist(state.busy ? 'now' : 'debounce');
      }

      const resetMonthSubscriptions = (key) => enqueueWrite(async () => {
        if (!runtime.serverStateReady || !runtime.serverMonthBaselines[key]) throw new Error('请先连接本地服务并建立此月份');
        while (runtime.dirtyMonthFields[key]?.has('subscriptions')) {
          if (!(await service.flushMonth(key, false))) { service.writeLocalCache(service.snapshotBundle()); throw new Error('本月订阅尚未同步，请先核对保存状态'); }
        }
        const base = runtime.serverMonthBaselines[key], path = `/api/months/${encodeURIComponent(key)}`;
        if (!state.monthsByKey[key] || !base) throw new Error('月份已改变，请重新打开该月');
        let doc;
        try { doc = await apiModule.api(`${path}/subscriptions/reset`, { method: 'POST', body: { base_revision: base.revision }, timeout: 15000 }); }
        catch (err) {
          if (err.code === 'STATE_CONFLICT' && state.monthsByKey[key]) {
            service.mergeMonthAfterConflict(key, validateDocument(await apiModule.api(path, { timeout: 15000 }), key));
            service.writeLocalCache(service.snapshotBundle());
          } else if (err.code === 'BAD_REQUEST') {
            await refreshDefaultsMeta();
          }
          throw err;
        }
        if (!state.monthsByKey[key] || !service.acceptSavedMonth(doc, {}, key)) throw new Error('月份已改变，请重新打开该月核对订阅');
        monthlyModule.renderSubscriptionChange(key);
        await refreshDefaultsMeta();
      });

      async function saveSelection(month) {
        try {
          const saved = await apiModule.api('/api/global/selection', { method: 'PUT', body: { month }, timeout: 10000 });
          if (runtime.globalBaseline) runtime.globalBaseline.selectedMonth = saved.selectedMonth;
          return true;
        } catch (err) { console.warn('保存当前月份选择失败', err); return false; }
      }

      const deleteMonth = (key) => enqueueWrite(async () => {
        const entity = state.monthsByKey[key];
        if (entity?.revision >= 1) await apiModule.api(`/api/months/${encodeURIComponent(key)}`, { method: 'DELETE', body: { base_revision: entity.revision }, timeout: 15000 });
        for (const map of [state.monthsByKey, runtime.dirtyMonthFields, runtime.serverMonthBaselines, runtime.monthConflicts]) delete map[key];
        service.writeLocalCache(service.snapshotBundle());
        return true;
      });

      const clearAll = () => enqueueWrite(async () => {
        const revisions = Object.fromEntries(Object.entries(state.monthsByKey || {}).filter(([, e]) => e?.revision > 0).map(([k, e]) => [k, e.revision]));
        const result = await apiModule.api('/api/state/clear', {
          method: 'POST', body: { user_confirmed: true, global_revision: state.globalRevision || 0, month_revisions: revisions }, timeout: 30000,
        });
        const emptyG = { schemaVersion: 2, revision: result.globalRevision, selectedMonth: null, annualBudgetsByYear: {}, annualResultsByYear: {}, assetPortfoliosById: {} };
        state.monthsByKey = {}; hydrateGlobal(emptyG); resetTracking({}, emptyG);
        service.writeLocalCache(service.snapshotBundle());
        return result;
      });

      function finalWriteBundle() {
        const months = [];
        for (const [k, fields] of Object.entries(runtime.dirtyMonthFields)) {
          const base = runtime.serverMonthBaselines[k], entity = state.monthsByKey[k];
          if (fields.size && !runtime.monthConflicts[k]?.size && base && entity?.revision >= 1) months.push({ month: k, base_revision: base.revision, data: service.monthData(entity) });
        }
        const bundle = { schemaVersion: 2, months };
        if (runtime.dirtyGlobalFields.size && runtime.globalBaseline && !runtime.globalConflicts.size) {
          bundle.global = { base_revision: runtime.globalBaseline.revision || 0, data: service.globalData() };
        }
        return bundle;
      }

      async function recoveryDrafts() {
        const drafts = [];
        let live = new Set();
        if (navigator.locks?.query) { try { live = new Set((await navigator.locks.query()).held.map((l) => l.name)); } catch (err) { console.warn('无法读取活动标签页', err); } }
        try {
          const keys = Array.from({ length: localStorage.length }, (_, i) => localStorage.key(i));
          if (localStorage.getItem(UNSYNCED_KEY) === '1') keys.push(STORE_KEY);
          for (const k of keys) {
            if (!k || !(k.startsWith(UNSYNCED_KEY + '-') || (k === STORE_KEY && localStorage.getItem(UNSYNCED_KEY) === '1')) || live.has(k) || drafts.some((d) => d.key === k)) continue;
            const bundle = service.readLocalBundle(k);
            if (bundle) drafts.push({ key: k, bundle });
          }
        } catch (err) { console.warn('无法读取待恢复草稿', err); }
        return drafts.sort((a, b) => String(a.bundle.updatedAt).localeCompare(String(b.bundle.updatedAt)));
      }

      function recoveryDescription(bundle) {
        const sections = Object.keys(bundle.dirty?.months || {});
        const labels = { annualBudgetsByYear: '年度金额', annualResultsByYear: '年度结果', assetPortfoliosById: '资产组合' };
        for (const f of bundle.dirty?.global || []) {
          if (!GLOBAL_FIELDS.includes(f)) continue;
          const base = bundle.dirty.globalBase?.[f];
          if (!base) { sections.push(`${labels[f]}（旧草稿，将覆盖整组）`); continue; }
          for (const [id, orig] of Object.entries(base)) {
            const cur = state[f]?.[id] ?? null;
            sections.push(`${labels[f]} ${id}${!sameValue(cur, orig) && !sameValue(cur, bundle.global[f]?.[id] ?? null) ? '（服务器也已修改）' : ''}`);
          }
        }
        return sections.join('、');
      }

      async function retireRecoveryDraft(draft) {
        const { key, bundle } = draft;
        runtime.pendingRetirements.set(key, draft);
        try {
          if (sameValue(service.readLocalBundle(key), bundle)) {
            if (key !== STORE_KEY && !(await lifecycleModule.acknowledgeRecoveredDraft(key.slice(UNSYNCED_KEY.length + 1)))) return;
            if (sameValue(service.readLocalBundle(key), bundle)) localStorage.removeItem(key === STORE_KEY ? UNSYNCED_KEY : key);
          }
          runtime.pendingRetirements.delete(key);
        } catch (err) { console.warn('本机草稿清理将在下次心跳重试', err); }
      }

      const retryRecoveredDrafts = async () => { for (const d of [...runtime.pendingRetirements.values()]) await retireRecoveryDraft(d); };

      return Object.assign(service, {
        runtime, STORE_KEY, UNSYNCED_KEY, MAX_KEPT_MONTHS, MONTH_FIELDS, GLOBAL_FIELDS,
        sameValue, compactResult, cleanAnnualBudgetsMap, compactAnnualResultsMap, monthData,
        defaultStandardsSnapshot, ensureLocalMonthDraft, markMonthDirty, markGlobalDirty, globalData,
        snapshotBundle, writeLocalCache, readLocalBundle, applyServerData, acceptSavedMonth,
        applyLocalRecovery, applyOfflineBundle, mergeMonthAfterConflict, requestMonthCreation,
        flushMonth, mergeGlobalAfterConflict, flushGlobal, flushPersist, schedulePersist, persist,
        saveState, resetMonthSubscriptions, saveSelection, deleteMonth, clearAll, finalWriteBundle,
        recoveryDrafts, recoveryDescription, retireRecoveryDraft, retryRecoveredDrafts,
      });
    },
  });
})(window.BudgetModules || (window.BudgetModules = Object.create(null)));
