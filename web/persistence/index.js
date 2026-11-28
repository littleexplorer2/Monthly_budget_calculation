/* Shared write queue and browser drafts for v2 monthly and global records.
 * Dependencies are injected by web/js/app.js.
 */
(function register(registry) {
  'use strict';
  registry.persistence = Object.freeze({
    dependencies: Object.freeze(["http","feedback","itinerary","lifecycle","monthly","results","shared","standards","state","subscriptions"]),
    create({ http: apiModule, feedback: feedbackModule, itinerary: itineraryModule, lifecycle: lifecycleModule, monthly: monthlyModule, results: resultsModule, shared: sharedModule, standards: standardsModule, state: stateModule, subscriptions: subscriptionsModule }, service = {}) {
      const { state } = stateModule;
      const MONTH_FIELDS = Object.freeze(['itinerary', 'options', 'standards', 'subscriptions']);
      const GLOBAL_FIELDS = Object.freeze(['annualBudgetsByYear', 'annualResultsByYear', 'assetPortfoliosById']);
      const STORE_KEY = 'budget-web-state-v2';
      const UNSYNCED_KEY = 'budget-web-state-v2-unsynced';
      const MAX_KEPT_MONTHS = 60;

      const runtime = {
        persistTimer: null,
        persistChain: Promise.resolve(),
        serverStateReady: false,
        localMirrorReady: false,
        monthConflicts: Object.create(null),
        globalConflicts: new Map(),
        pendingRetirements: new Map(),
        serverMonthBaselines: Object.create(null),
        globalBaseline: null,
        dirtyMonthFields: Object.create(null),
        dirtyGlobalFields: new Set(),
      };

      function sameValue(left, right) {
        if (left === right) return true;
        if (!left || !right || typeof left !== 'object' || typeof right !== 'object'
            || Array.isArray(left) !== Array.isArray(right)) return false;
        const keys = Object.keys(left);
        return keys.length === Object.keys(right).length && keys.every((key) => (
          Object.hasOwn(right, key) && sameValue(left[key], right[key])
        ));
      }

      function compactResult(result) {
        if (!result || typeof result !== 'object') return result == null ? null : {};
        return Object.fromEntries(Object.entries(result).filter(([key]) => !['rates', 'rates_dict'].includes(key)));
      }

      function cleanAnnualBudgetsMap(map) {
        const out = {};
        for (const [year, amounts] of Object.entries(map && typeof map === 'object' ? map : {})) {
          if (!/^\d{4}$/.test(year) || !amounts || typeof amounts !== 'object') continue;
          const clean = {};
          for (const [rawCurrency, rawAmount] of Object.entries(amounts)) {
            const currency = String(rawCurrency).trim().toUpperCase();
            const amount = Number(rawAmount);
            if (/^[A-Z]{2,6}$/.test(currency) && Number.isFinite(amount) && amount >= 0) clean[currency] = amount;
          }
          if (Object.keys(clean).length) out[year] = clean;
        }
        return out;
      }

      function compactAnnualResultsMap(map) {
        const out = {};
        for (const [year, result] of Object.entries(map && typeof map === 'object' ? map : {})) {
          if (!/^\d{4}$/.test(year) || !result || typeof result !== 'object') continue;
          const clean = Object.fromEntries(Object.entries(result)
            .filter(([key]) => !['rates', 'rates_dict', 'series'].includes(key)));
          if (Object.keys(clean).length) out[year] = clean;
        }
        return out;
      }

      function monthData(entity) {
        const source = entity && typeof entity === 'object' ? entity : {};
        return {
          itinerary: itineraryModule.exclusiveItineraryMonth(source.itinerary || {}),
          options: sharedModule.deepClone(source.options || monthlyModule.defaultMonthOptions()),
          standards: sharedModule.deepClone(source.standards || service.defaultStandardsSnapshot()),
          subscriptions: sharedModule.deepClone(source.subscriptions || { items: [], retiredIds: [] }),
          result: service.compactResult(source.result),
        };
      }

      function defaultStandardsSnapshot() {
        const meta = state.meta || {};
        const defaults = meta.default_standards || { variable: {}, travel: {} };
        return {
          _snapshot: true,
          variable: sharedModule.deepClone(defaults.variable || {}),
          travel: sharedModule.deepClone(defaults.travel || {}),
          custom_locations: [],
          custom_currencies: {},
          _locations: sharedModule.deepClone(meta.locations || []),
          _location_names: sharedModule.deepClone(meta.location_names || {}),
          _currency_names: sharedModule.deepClone(meta.currency_names || {}),
        };
      }

      function ensureLocalMonthDraft(key = monthlyModule.monthKey()) {
        if (state.monthsByKey[key]) return state.monthsByKey[key];
        const entity = {
          schemaVersion: 2,
          month: key,
          revision: 0,
          updatedAt: new Date().toISOString(),
          itinerary: {},
          options: monthlyModule.defaultMonthOptions(),
          standards: service.defaultStandardsSnapshot(),
          subscriptions: { items: [], retiredIds: [] },
          result: null,
        };
        state.monthsByKey[key] = entity;
        return entity;
      }

      function markMonthDirty(field, key = monthlyModule.monthKey()) {
        if (!MONTH_FIELDS.includes(field)) throw new Error(`Unknown month field ${field}`);
        const current = service.ensureLocalMonthDraft(key);
        const blocked = runtime.monthConflicts[key];
        if (blocked && blocked.has(field) && !sameValue(current[field], blocked.get(field))) blocked.delete(field);
        if (!runtime.dirtyMonthFields[key]) runtime.dirtyMonthFields[key] = new Set();
        runtime.dirtyMonthFields[key].add(field);
        service.writeLocalCache(service.snapshotBundle());
      }

      function markGlobalDirty(field) {
        if (!GLOBAL_FIELDS.includes(field)) throw new Error(`Unknown global field ${field}`);
        for (const [key, conflict] of runtime.globalConflicts) {
          if (conflict.field === field && !sameValue((state[field] || {})[conflict.id], conflict.value)) {
            runtime.globalConflicts.delete(key);
          }
        }
        runtime.dirtyGlobalFields.add(field);
        service.writeLocalCache(service.snapshotBundle());
      }

      function globalData() {
        return {
          annualBudgetsByYear: service.cleanAnnualBudgetsMap(state.annualBudgetsByYear),
          annualResultsByYear: service.compactAnnualResultsMap(state.annualResultsByYear),
          assetPortfoliosById: sharedModule.deepClone(state.assetPortfoliosById || {}),
        };
      }

      function changedKeys(before, after) {
        return [...new Set([...Object.keys(before), ...Object.keys(after)])]
          .filter((id) => !sameValue(before[id], after[id]));
      }

      function snapshotBundle() {
        const dirtyMonths = {};
        for (const [key, fields] of Object.entries(runtime.dirtyMonthFields)) {
          if (fields && fields.size) dirtyMonths[key] = Array.from(fields);
        }
        const global = service.globalData();
        const globalBase = {};
        for (const field of runtime.dirtyGlobalFields) {
          const base = runtime.globalBaseline?.[field];
          if (base) globalBase[field] = Object.fromEntries(changedKeys(base, global[field])
            .map((id) => [id, base[id] ?? null]));
        }
        return {
          schemaVersion: 2,
          updatedAt: new Date().toISOString(),
          months: sharedModule.deepClone(state.monthsByKey || {}),
          global: {
            schemaVersion: 2,
            revision: state.globalRevision || 0,
            selectedMonth: state.year && state.month ? monthlyModule.monthKey() : null,
            ...global,
          },
          dirty: { months: dirtyMonths, global: Array.from(runtime.dirtyGlobalFields), globalBase },
        };
      }

      function writeLocalCache(bundle) {
        try {
          const snap = sharedModule.deepClone(bundle || service.snapshotBundle());
          const keys = Object.keys(snap.months || {}).sort();
          const current = state.year && state.month ? monthlyModule.monthKey() : null;
          while (keys.length > MAX_KEPT_MONTHS) {
            const index = keys.findIndex((key) => key !== current && !(snap.dirty.months[key] || []).length);
            if (index < 0) break;
            delete snap.months[keys[index]];
            keys.splice(index, 1);
          }
          const serialized = JSON.stringify(snap);
          const journalKey = UNSYNCED_KEY + '-' + lifecycleModule.TAB_ID;
          const hasDirty = Object.keys(snap.dirty.months || {}).length || (snap.dirty.global || []).length;
          if (hasDirty) {
            const journal = { ...snap, months: {}, global: { revision: snap.global.revision } };
            for (const month of Object.keys(snap.dirty.months)) journal.months[month] = snap.months[month];
            for (const field of snap.dirty.global) {
              const map = snap.global[field];
              const base = snap.dirty.globalBase?.[field];
              journal.global[field] = base ? Object.fromEntries(Object.keys(base)
                .filter((id) => Object.hasOwn(map, id)).map((id) => [id, map[id]])) : map;
            }
            localStorage.setItem(journalKey, JSON.stringify(journal));
          } else localStorage.removeItem(journalKey);
          // Startup recovers old unsynced browser copies. Other tabs can clear only their own drafts.
          if (localStorage.getItem(UNSYNCED_KEY) !== '1') localStorage.setItem(STORE_KEY, serialized);
        } catch (err) {
          console.warn('Could not write the local v2 copy', err);
        }
      }

      function readLocalBundle(key = STORE_KEY) {
        try {
          const raw = localStorage.getItem(key);
          if (!raw) return null;
          const parsed = JSON.parse(raw);
          return parsed && parsed.schemaVersion === 2 ? parsed : null;
        } catch (err) {
          console.warn('Could not read the local v2 copy', err);
          return null;
        }
      }

      function applyServerData(monthBundle, globalDocument) {
        const months = monthBundle && monthBundle.months && typeof monthBundle.months === 'object'
          ? monthBundle.months : {};
        const globalState = globalDocument && typeof globalDocument === 'object' ? globalDocument : {};
        state.monthsByKey = sharedModule.deepClone(months);
        state.globalRevision = Number.isInteger(globalState.revision) ? globalState.revision : 0;
        state.annualBudgetsByYear = service.cleanAnnualBudgetsMap(globalState.annualBudgetsByYear || {});
        state.annualResultsByYear = service.compactAnnualResultsMap(globalState.annualResultsByYear || {});
        state.assetPortfoliosById = sharedModule.deepClone(globalState.assetPortfoliosById || {});
        runtime.serverMonthBaselines = sharedModule.deepClone(months);
        runtime.globalBaseline = sharedModule.deepClone(globalState);
        runtime.monthConflicts = Object.create(null);
        runtime.globalConflicts.clear();
        runtime.serverStateReady = true;
        runtime.localMirrorReady = true;
        runtime.dirtyMonthFields = Object.create(null);
        runtime.dirtyGlobalFields = new Set();
        return globalState.selectedMonth || null;
      }

      function validateDocument(document, month = null) {
        const fields = month ? MONTH_FIELDS : GLOBAL_FIELDS;
        if (document?.schemaVersion !== 2 || !Number.isSafeInteger(document.revision)
            || document.revision < (month ? 1 : 0)
            || !fields.every((field) => document[field] && typeof document[field] === 'object'
              && !Array.isArray(document[field]))
            || (month && (document.month !== month || !Object.hasOwn(document, 'result')))) {
          throw new Error('The server returned an incomplete or invalid saved version. Refresh and try again.');
        }
        return document;
      }

      function acceptSavedMonth(document, sent = {}, expectedMonth = document?.month) {
        if (!expectedMonth) return false;
        validateDocument(document, expectedMonth);
        const key = document.month;
        const baseline = runtime.serverMonthBaselines[key];
        if (baseline && baseline.revision > document.revision) return false;
        const dirty = runtime.dirtyMonthFields[key];
        const current = state.monthsByKey[key];
        const currentData = dirty?.size ? service.monthData(current) : {};
        const merged = sharedModule.deepClone(document);
        for (const field of Array.from(dirty || [])) {
          if (Object.hasOwn(sent, field) && sameValue(currentData[field], sent[field])) {
            dirty.delete(field);
          } else {
            merged[field] = sharedModule.deepClone(current[field]);
          }
        }
        if (dirty && !dirty.size) delete runtime.dirtyMonthFields[key];
        if (dirty?.size && merged.result) {
          merged.result.stale = true;
          merged.result.staleReason = 'Monthly inputs changed. Recalculate to update.';
        }
        state.monthsByKey[key] = merged;
        runtime.serverMonthBaselines[key] = sharedModule.deepClone(document);
        service.writeLocalCache(service.snapshotBundle());
        return true;
      }

      function applyLocalRecovery(bundle) {
        if (!bundle || bundle.schemaVersion !== 2 || !bundle.dirty) return false;
        let recovered = false;
        for (const [key, fields] of Object.entries(bundle.dirty.months || {})) {
          const cached = bundle.months && bundle.months[key];
          if (!cached || !Array.isArray(fields) || !fields.length) continue;
          const target = state.monthsByKey[key] || service.ensureLocalMonthDraft(key);
          for (const field of fields) {
            if (!MONTH_FIELDS.includes(field)) continue;
            target[field] = field === 'subscriptions' && cached.revision === 0
              ? subscriptionsModule.mergeDraft(target.subscriptions, cached.subscriptions)
              : sharedModule.deepClone(cached[field]);
            if (!runtime.dirtyMonthFields[key]) runtime.dirtyMonthFields[key] = new Set();
            runtime.dirtyMonthFields[key].add(field);
          }
          recovered = true;
        }
        for (const field of bundle.dirty.global || []) {
          if (!GLOBAL_FIELDS.includes(field)) continue;
          const map = bundle.global?.[field] || {};
          const base = bundle.dirty.globalBase?.[field];
          if (base) {
            for (const id of Object.keys(base)) {
              if (Object.hasOwn(map, id)) state[field][id] = sharedModule.deepClone(map[id]);
              else delete state[field][id];
            }
          } else {
            // Legacy drafts store whole sections. The recovery prompt lists what they will replace.
            state[field] = sharedModule.deepClone(map);
          }
          runtime.dirtyGlobalFields.add(field);
          recovered = true;
        }
        return recovered;
      }

      function applyOfflineBundle(bundle) {
        runtime.localMirrorReady = true;
        if (!bundle || bundle.schemaVersion !== 2) return null;
        state.monthsByKey = sharedModule.deepClone(bundle.months || {});
        const globalState = bundle.global || {};
        state.globalRevision = Number.isInteger(globalState.revision) ? globalState.revision : 0;
        state.annualBudgetsByYear = service.cleanAnnualBudgetsMap(globalState.annualBudgetsByYear || {});
        state.annualResultsByYear = service.compactAnnualResultsMap(globalState.annualResultsByYear || {});
        state.assetPortfoliosById = sharedModule.deepClone(globalState.assetPortfoliosById || {});
        runtime.dirtyMonthFields = Object.create(null);
        for (const [key, fields] of Object.entries((bundle.dirty && bundle.dirty.months) || {})) {
          runtime.dirtyMonthFields[key] = new Set(fields.filter((field) => MONTH_FIELDS.includes(field)));
        }
        runtime.dirtyGlobalFields = new Set(((bundle.dirty && bundle.dirty.global) || [])
          .filter((field) => GLOBAL_FIELDS.includes(field)));
        runtime.globalBaseline = sharedModule.deepClone(globalState);
        for (const field of runtime.dirtyGlobalFields) {
          const base = bundle.dirty.globalBase?.[field];
          if (!base) { delete runtime.globalBaseline[field]; continue; }
          for (const [id, value] of Object.entries(base)) {
            if (value === null) delete runtime.globalBaseline[field][id];
            else runtime.globalBaseline[field][id] = sharedModule.deepClone(value);
          }
        }
        return globalState.selectedMonth || null;
      }

      function mergeMonthAfterConflict(key, latest) {
        const baseline = runtime.serverMonthBaselines[key] || {};
        const local = state.monthsByKey[key] || {};
        const dirty = runtime.dirtyMonthFields[key] || new Set();
        const merged = sharedModule.deepClone(latest);
        const conflicts = [];
        const differentMonth = baseline.createdAt && latest.createdAt !== baseline.createdAt;
        const blocked = new Map();
        for (const field of Array.from(dirty)) {
          const baseValue = baseline[field];
          const localValue = local[field];
          const latestValue = latest[field];
          if (differentMonth && !sameValue(localValue, latestValue)) {
            merged[field] = sharedModule.deepClone(localValue);
            conflicts.push(field);
          } else if (service.sameValue(latestValue, baseValue)) {
            merged[field] = sharedModule.deepClone(localValue);
          } else if (service.sameValue(localValue, baseValue) || service.sameValue(localValue, latestValue)) {
            dirty.delete(field);
          } else {
            merged[field] = sharedModule.deepClone(localValue);
            conflicts.push(field);
          }
        }
        if (dirty.size && merged.result) {
          merged.result.stale = true;
          merged.result.staleReason = 'Monthly inputs changed. Recalculate to update.';
        }
        for (const field of conflicts) blocked.set(field, sharedModule.deepClone(merged[field]));
        runtime.monthConflicts[key] = blocked;
        state.monthsByKey[key] = merged;
        runtime.serverMonthBaselines[key] = sharedModule.deepClone(latest);
        if (key === monthlyModule.monthKey() && sharedModule.$('#month-label')) monthlyModule.switchMonthData();
        return conflicts;
      }

      async function requestMonthCreation(key) {
        const response = await apiModule.api('/api/months/' + encodeURIComponent(key) + '/ensure', {
          method: 'POST', body: { defaults_revision: state.meta.defaults_revision }, timeout: 15000,
        });
        return validateDocument(response.month, key);
      }

      async function flushMonth(key, notifyFailure) {
        const dirty = runtime.dirtyMonthFields[key];
        if (!dirty || !dirty.size) return true;
        if (runtime.monthConflicts[key]?.size) return false;
        try {
          let entity = state.monthsByKey[key];
          let baseline = runtime.serverMonthBaselines[key];
          if (!baseline || entity.revision === 0) {
            if (!baseline && entity.revision === 0) {
              const [year, month] = key.split('-').map(Number);
              if (!monthlyModule.confirmMonthCreation(year, month)) {
                // Confirm before saving the first edit in a new month. Cancel discards
                // the unsaved revision 0 draft and restores the read-only defaults.
                delete state.monthsByKey[key];
                delete runtime.dirtyMonthFields[key];
                if (monthlyModule.monthKey() === key) monthlyModule.switchMonthData();
                service.writeLocalCache(service.snapshotBundle());
                return true;
              }
            }
            baseline = await service.requestMonthCreation(key);
            const merged = sharedModule.deepClone(baseline);
            for (const field of dirty) {
              merged[field] = field === 'subscriptions'
                ? subscriptionsModule.mergeDraft(baseline.subscriptions, entity.subscriptions)
                : sharedModule.deepClone(entity[field]);
            }
            state.monthsByKey[key] = merged;
            runtime.serverMonthBaselines[key] = sharedModule.deepClone(baseline);
            if (!sameValue(entity.subscriptions, merged.subscriptions)
                && key === monthlyModule.monthKey() && sharedModule.$('#month-label')) {
              monthlyModule.switchMonthData();
            }
            entity = merged;
          }
          for (let attempt = 0; attempt < 2; attempt += 1) {
            try {
              const sent = service.monthData(entity);
              const saved = await apiModule.api(`/api/months/${encodeURIComponent(key)}`, {
                method: 'PUT',
                body: { base_revision: baseline.revision, data: sent },
                timeout: 20000,
              });
              if (!saved || !Number.isSafeInteger(saved.revision) || saved.revision < baseline.revision) throw new Error('The server returned a version older than the one being saved.');
              if (state.monthsByKey[key]) service.acceptSavedMonth(saved, sent, key);
              return true;
            } catch (err) {
              if (err.code !== 'STATE_CONFLICT') throw err;
              const latest = await apiModule.api(`/api/months/${encodeURIComponent(key)}`, { timeout: 15000 });
              validateDocument(latest, key);
              const conflicts = service.mergeMonthAfterConflict(key, latest);
              baseline = runtime.serverMonthBaselines[key];
              entity = state.monthsByKey[key];
              if (conflicts.length) {
                if (notifyFailure) feedbackModule.toast(
                  `Another tab changed ${conflicts.join(', ')} for ${key}. Your draft is still here. Review it and save again.`,
                  'warn',
                );
                return false;
              }
            }
          }
          return false;
        } catch (err) {
          console.warn(`Could not sync the record for ${key}`, err);
          if (notifyFailure && !state.persistFailureNotified) {
            state.persistFailureNotified = true;
            feedbackModule.toast('The server could not save this month. Your edits are still in the browser draft.', 'warn');
          }
          return false;
        }
      }

      function mergeGlobalAfterConflict(latest) {
        const baseline = runtime.globalBaseline || {};
        const local = service.globalData();
        const conflicts = [];
        for (const field of GLOBAL_FIELDS) {
          const previous = baseline[field] || {};
          const remote = latest[field] || {};
          const merged = sharedModule.deepClone(remote);
          if (runtime.dirtyGlobalFields.has(field)) {
            for (const key of changedKeys(previous, local[field])) {
              const value = local[field][key];
              if (sameValue(value, remote[key])) continue;
              if (!sameValue(remote[key], previous[key])) {
                if (field === 'annualResultsByYear') continue;
                const conflictKey = field + '.' + key;
                conflicts.push(conflictKey);
                runtime.globalConflicts.set(conflictKey, { field, id: key,
                  value: value === undefined ? undefined : sharedModule.deepClone(value) });
              }
              if (Object.hasOwn(local[field], key)) merged[key] = sharedModule.deepClone(value);
              else delete merged[key];
            }
          }
          state[field] = merged;
          if (sameValue(merged, remote)) runtime.dirtyGlobalFields.delete(field);
        }
        runtime.globalBaseline = sharedModule.deepClone(latest);
        state.globalRevision = latest.revision || 0;
        return conflicts;
      }

      async function flushGlobal(notifyFailure) {
        if (!runtime.dirtyGlobalFields.size) return true;
        if (runtime.globalConflicts.size) return false;
        try {
          let baseline = runtime.globalBaseline || { revision: 0 };
          for (let attempt = 0; attempt < 2; attempt += 1) {
            try {
              const sent = service.globalData();
              const saved = await apiModule.api('/api/global', {
                method: 'PUT',
                body: { base_revision: baseline.revision || 0, data: sent },
                timeout: 20000,
              });
              validateDocument(saved);
              if (saved.revision < baseline.revision) throw new Error('The server returned a version older than the one being saved.');
              state.globalRevision = saved.revision;
              const current = service.globalData();
              for (const field of GLOBAL_FIELDS) {
                if (sameValue(current[field], sent[field])) {
                  state[field] = sharedModule.deepClone(saved[field] || {});
                  runtime.dirtyGlobalFields.delete(field);
                }
              }
              runtime.globalBaseline = sharedModule.deepClone(saved);
              return true;
            } catch (err) {
              if (err.code !== 'STATE_CONFLICT') throw err;
              const latest = await apiModule.api('/api/global', { timeout: 15000 });
              validateDocument(latest);
              const conflicts = service.mergeGlobalAfterConflict(latest);
              baseline = latest;
              if (conflicts.length) {
                if (notifyFailure) feedbackModule.toast('Another tab changed annual budget or asset data. Your draft is still here. Review it and save again.', 'warn');
                return false;
              }
            }
          }
          return false;
        } catch (err) {
          console.warn('Could not sync global.json', err);
          if (notifyFailure && !state.persistFailureNotified) {
            state.persistFailureNotified = true;
            feedbackModule.toast('The server could not save annual budget or asset data. Your edits are still in the browser draft.', 'warn');
          }
          return false;
        }
      }

      async function flushPersist(notifyFailure = true) {
        if (!runtime.serverStateReady) return false;
        let saved;
        do {
          const keys = Object.keys(runtime.dirtyMonthFields).filter((key) => runtime.dirtyMonthFields[key].size);
          const months = await Promise.all(keys.map((key) => service.flushMonth(key, notifyFailure)));
          const globalSaved = await service.flushGlobal(notifyFailure);
          saved = months.every(Boolean) && globalSaved;
        } while (saved && (Object.values(runtime.dirtyMonthFields).some((fields) => fields.size)
                           || runtime.dirtyGlobalFields.size));
        if (saved) state.persistFailureNotified = false;
        service.writeLocalCache(service.snapshotBundle());
        return saved;
      }

      function enqueueWrite() {
        const write = runtime.persistChain.then(() => service.flushPersist());
        runtime.persistChain = write.then(() => undefined, () => undefined);
        return write;
      }

      function schedulePersist() {
        clearTimeout(runtime.persistTimer);
        runtime.persistTimer = setTimeout(enqueueWrite, 350);
      }

      function persist(mode, scope = 'all') {
        if (lifecycleModule.runtime.tabUnregistered && mode !== 'unload') return null;
        if (scope === 'annual') {
          service.markGlobalDirty('annualBudgetsByYear');
          service.markGlobalDirty('annualResultsByYear');
        } else if (scope === 'assets') {
          service.markGlobalDirty('assetPortfoliosById');
        }
        service.writeLocalCache(service.snapshotBundle());
        if (mode === 'unload') return service.finalWriteBundle();
        if (mode === 'now') {
          clearTimeout(runtime.persistTimer);
          return enqueueWrite();
        }
        service.schedulePersist();
        return null;
      }

      function saveState(fields = ['options'], markSaved = false) {
        service.ensureLocalMonthDraft();
        if (fields.includes('options')) monthlyModule.saveMonthOptions(markSaved);
        if (fields.includes('standards')) standardsModule.snapshotOverridesIntoState();
        for (const field of fields) service.markMonthDirty(field);
        resultsModule.markCurrentResultStale();
        return service.persist(state.busy ? 'now' : 'debounce');
      }

      async function saveSelection(month) {
        try {
          const saved = await apiModule.api('/api/global/selection', {
            method: 'PUT', body: { month }, timeout: 10000,
          });
          if (runtime.globalBaseline) runtime.globalBaseline.selectedMonth = saved.selectedMonth;
          return true;
        } catch (err) {
          console.warn('Could not save the selected month', err);
          return false;
        }
      }

      async function deleteMonth(key) {
        const entity = state.monthsByKey[key];
        if (!entity || entity.revision < 1) {
          delete state.monthsByKey[key];
          delete runtime.dirtyMonthFields[key];
          delete runtime.serverMonthBaselines[key];
          service.writeLocalCache(service.snapshotBundle());
          return true;
        }
        await apiModule.api(`/api/months/${encodeURIComponent(key)}`, {
          method: 'DELETE', body: { base_revision: entity.revision }, timeout: 15000,
        });
        delete state.monthsByKey[key];
        delete runtime.dirtyMonthFields[key];
        delete runtime.serverMonthBaselines[key];
        service.writeLocalCache(service.snapshotBundle());
        return true;
      }

      async function clearAll() {
        const revisions = Object.fromEntries(Object.entries(state.monthsByKey || {})
          .filter(([, entity]) => entity && entity.revision > 0)
          .map(([key, entity]) => [key, entity.revision]));
        const result = await apiModule.api('/api/state/clear', {
          method: 'POST',
          body: { user_confirmed: true, global_revision: state.globalRevision || 0, month_revisions: revisions },
          timeout: 30000,
        });
        state.monthsByKey = {};
        state.globalRevision = result.globalRevision;
        state.annualBudgetsByYear = {};
        state.annualResultsByYear = {};
        state.assetPortfoliosById = {};
        runtime.serverMonthBaselines = Object.create(null);
        runtime.globalBaseline = { schemaVersion: 2, revision: state.globalRevision, selectedMonth: null,
          annualBudgetsByYear: {}, annualResultsByYear: {}, assetPortfoliosById: {} };
        runtime.dirtyMonthFields = Object.create(null);
        runtime.dirtyGlobalFields.clear();
        runtime.monthConflicts = Object.create(null);
        runtime.globalConflicts.clear();
        service.writeLocalCache(service.snapshotBundle());
        return result;
      }

      function finalWriteBundle() {
        const months = [];
        for (const [key, fields] of Object.entries(runtime.dirtyMonthFields)) {
          if (!fields.size || runtime.monthConflicts[key]?.size) continue;
          const baseline = runtime.serverMonthBaselines[key];
          const entity = state.monthsByKey[key];
          // Unloading cannot save a revision 0 draft before the month has been explicitly created.
          if (!baseline || !entity || entity.revision < 1) continue;
          months.push({ month: key, base_revision: baseline.revision, data: service.monthData(entity) });
        }
        const bundle = { schemaVersion: 2, months };
        if (runtime.dirtyGlobalFields.size && runtime.globalBaseline && !runtime.globalConflicts.size) {
          bundle.global = {
            base_revision: runtime.globalBaseline.revision || 0,
            data: service.globalData(),
          };
        }
        return bundle;
      }

      async function recoveryDrafts() {
        const drafts = [];
        const locks = navigator.locks;
        let live = new Set();
        if (locks?.query) {
          try { live = new Set((await locks.query()).held.map((lock) => lock.name)); }
          catch (err) { console.warn('Could not read active tabs', err); }
        }
        try {
          const keys = Array.from({ length: localStorage.length }, (_, i) => localStorage.key(i));
          if (localStorage.getItem(UNSYNCED_KEY) === '1') keys.push(STORE_KEY);
          for (const key of keys) {
            if (!(key && (key.startsWith(UNSYNCED_KEY + '-') || key === STORE_KEY
                && localStorage.getItem(UNSYNCED_KEY) === '1'))) continue;
            if (live.has(key) || drafts.some((entry) => entry.key === key)) continue;
            const bundle = service.readLocalBundle(key);
            if (bundle) drafts.push({ key, bundle });
          }
        } catch (err) { console.warn('Could not read drafts available for recovery', err); }
        return drafts.sort((a, b) => String(a.bundle.updatedAt).localeCompare(String(b.bundle.updatedAt)));
      }

      function recoveryDescription(bundle) {
        const sections = Object.keys(bundle.dirty?.months || {});
        const labels = { annualBudgetsByYear: 'Annual amounts', annualResultsByYear: 'Annual results', assetPortfoliosById: 'Asset portfolios' };
        for (const field of bundle.dirty?.global || []) {
          if (!GLOBAL_FIELDS.includes(field)) continue;
          const base = bundle.dirty.globalBase?.[field];
          if (!base) { sections.push(labels[field] + ' (legacy draft replaces the entire section)'); continue; }
          for (const [id, original] of Object.entries(base)) {
            const current = state[field]?.[id] ?? null;
            const diverged = !sameValue(current, original) && !sameValue(current, bundle.global[field]?.[id] ?? null);
            sections.push(labels[field] + ' ' + id + (diverged ? ' (server changes also exist)' : ''));
          }
        }
        return sections.join(', ');
      }

      async function retireRecoveryDraft(draft) {
        const { key, bundle } = draft;
        runtime.pendingRetirements.set(key, draft);
        try {
          if (sameValue(service.readLocalBundle(key), bundle)) {
            if (key !== STORE_KEY
                && !(await lifecycleModule.acknowledgeRecoveredDraft(key.slice(UNSYNCED_KEY.length + 1)))) return;
            if (sameValue(service.readLocalBundle(key), bundle)) {
              localStorage.removeItem(key === STORE_KEY ? UNSYNCED_KEY : key);
            }
          }
          runtime.pendingRetirements.delete(key);
        } catch (err) { console.warn('Local draft cleanup will retry on the next heartbeat', err); }
      }

      async function retryRecoveredDrafts() {
        for (const draft of [...runtime.pendingRetirements.values()]) await retireRecoveryDraft(draft);
      }

      Object.assign(service, {
        runtime,
        STORE_KEY,
        UNSYNCED_KEY,
        MAX_KEPT_MONTHS,
        MONTH_FIELDS,
        GLOBAL_FIELDS,
        sameValue,
        compactResult,
        cleanAnnualBudgetsMap,
        compactAnnualResultsMap,
        monthData,
        defaultStandardsSnapshot,
        ensureLocalMonthDraft,
        markMonthDirty,
        markGlobalDirty,
        globalData,
        snapshotBundle,
        writeLocalCache,
        readLocalBundle,
        applyServerData,
        acceptSavedMonth,
        applyLocalRecovery,
        applyOfflineBundle,
        mergeMonthAfterConflict,
        requestMonthCreation,
        flushMonth,
        mergeGlobalAfterConflict,
        flushGlobal,
        flushPersist,
        schedulePersist,
        persist,
        saveState,
        saveSelection,
        deleteMonth,
        clearAll,
        finalWriteBundle,
        recoveryDrafts,
        recoveryDescription,
        retireRecoveryDraft,
        retryRecoveredDrafts,
      });

      return service;
    },
  });
})(window.BudgetModules || (window.BudgetModules = Object.create(null)));
