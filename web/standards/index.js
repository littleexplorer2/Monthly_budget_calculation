/* 当月完整标准快照的读取、编辑与渲染同步。 */
(function register(registry) {
  'use strict';
  registry.standards = Object.freeze({
    dependencies: Object.freeze(["locations","monthly","shared","standardsEditor","state"]),
    create({ locations, monthly, shared, standardsEditor, state: stateModule }, service = {}) {
      const { state } = stateModule;
      function resetStandardsToDefault() {
        state.standards = shared.deepClone(state.meta.default_standards);
        state.monthLocations = state.monthLocationNames = state.monthCurrencyNames = null;
        state.monthStandardsSnapshot = false;
      }
      const currentStandardsSnapshot = () => ({
        _snapshot: true, variable: shared.deepClone(state.standards.variable), travel: shared.deepClone(state.standards.travel),
        custom_locations: shared.deepClone(state.customLocations || []), custom_currencies: shared.deepClone(state.customCurrencies || {}),
        _locations: shared.deepClone(locations.allLocations()),
        _location_names: standardsEditor.snapshotLocationNames(), _currency_names: standardsEditor.snapshotCurrencyNames(),
      });
      function snapshotOverridesIntoState() {
        const entity = state.meta && state.year && state.month && state.standards ? state.monthsByKey[monthly.monthKey()] : null;
        if (!entity) return;
        const snap = service.currentStandardsSnapshot();
        entity.standards = snap;
        state.monthLocations = shared.deepClone(snap._locations || []);
        state.monthLocationNames = shared.deepClone(snap._location_names || {});
        state.monthCurrencyNames = shared.deepClone(snap._currency_names || {});
        state.monthStandardsSnapshot = true;
      }
      function ensureExtraStandards() {
        if (!state.standards.extra || typeof state.standards.extra !== 'object') state.standards.extra = {};
        for (const curr of shared.EXTRA_CURRENCIES) state.standards.extra[curr] = 0;
      }
      function applyCustoms(saved) {
        const defKeys = new Set((state.meta?.locations || []).map((l) => l.key));
        const customs = Array.isArray(saved?.custom_locations)
          ? saved.custom_locations.filter((c) => c?.key && (c.category === 'variable' || c.category === 'travel') && c.currency && !defKeys.has(c.key)) : [];
        state.customLocations = customs;
        const knownCurr = new Set(state.meta?.currencies || []);
        state.customCurrencies = Object.fromEntries(Object.entries(saved?.custom_currencies || {}).filter(([k]) => !knownCurr.has(k)));
        for (const c of customs) {
          const group = state.standards[c.category];
          if (!group[c.key]) group[c.key] = {};
          if (!(c.currency in group[c.key])) group[c.key][c.currency] = c.category === 'variable' ? 0 : { daily: 0, once: 0 };
        }
      }
      function applyStandards(saved) {
        service.applyCustoms(saved);
        const defs = state.meta.default_standards;
        const num = (v) => { const n = Number(v); return Number.isFinite(n) && n >= 0 ? n : null; };
        const customs = locations.activeCustomLocations();
        for (const loc of new Set([...Object.keys(defs.variable), ...customs.filter((c) => c.category === 'variable').map((c) => c.key)])) {
          const curr = locations.locationCurrency(loc), raw = saved.variable?.[loc]?.[curr];
          const v = raw != null ? num(raw) : null;
          if (v !== null) state.standards.variable[loc][curr] = v;
        }
        for (const loc of new Set([...Object.keys(defs.travel), ...customs.filter((c) => c.category === 'travel').map((c) => c.key)])) {
          const curr = locations.locationCurrency(loc), sub = saved.travel?.[loc]?.[curr];
          if (sub && typeof sub === 'object') {
            for (const f of ['daily', 'once']) { const v = num(sub[f]); if (v !== null) state.standards.travel[loc][curr][f] = v; }
          }
        }
        service.ensureExtraStandards();
      }
      function loadOverrides() {
        const monthOv = state.monthsByKey[monthly.monthKey()]?.standards;
        if (!monthOv || typeof monthOv !== 'object') return false;
        if (monthOv._snapshot) {
          state.monthLocations = shared.deepClone(monthOv._locations || []);
          state.monthLocationNames = shared.deepClone(monthOv._location_names || {});
          state.monthCurrencyNames = shared.deepClone(monthOv._currency_names || {});
          state.monthStandardsSnapshot = true;
          state.standards.variable = shared.deepClone(monthOv.variable);
          state.standards.travel = shared.deepClone(monthOv.travel || {});
          state.customLocations = shared.deepClone(monthOv.custom_locations || []);
          state.customCurrencies = shared.deepClone(monthOv.custom_currencies || {});
          service.ensureExtraStandards();
        } else service.applyStandards(monthOv);
        return true;
      }
      return Object.assign(service, {
        resetStandardsToDefault, currentStandardsSnapshot, snapshotOverridesIntoState,
        loadOverrides, applyCustoms, applyStandards, ensureExtraStandards,
      });
    },
  });
})(window.BudgetModules || (window.BudgetModules = Object.create(null)));
