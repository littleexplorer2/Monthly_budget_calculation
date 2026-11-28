/* Read, edit, and render complete monthly standards snapshots.
 * Cross-module calls are injected by web/js/app.js. Each module exports its own interface.
 */
(function register(registry) {
  'use strict';
  registry.standards = Object.freeze({
    dependencies: Object.freeze(["locations","monthly","shared","standardsEditor","state"]),
    create({ locations: locationsModule, monthly: monthlyModule, shared: sharedModule, standardsEditor: standardsEditorModule, state: stateModule }, service = {}) {
      const { state } = stateModule;

      function resetStandardsToDefault() {
        state.standards = sharedModule.deepClone(state.meta.default_standards);
        state.monthLocations = null;
        state.monthLocationNames = null;
        state.monthCurrencyNames = null;
        state.monthStandardsSnapshot = false;
      }

      function currentStandardsSnapshot() {
        return {
          _snapshot: true,
          variable: sharedModule.deepClone(state.standards.variable),
          travel: sharedModule.deepClone(state.standards.travel),
          custom_locations: sharedModule.deepClone(state.customLocations || []),
          custom_currencies: sharedModule.deepClone(state.customCurrencies || {}),
          _locations: sharedModule.deepClone(locationsModule.allLocations()),
          _location_names: standardsEditorModule.snapshotLocationNames(),
          _currency_names: standardsEditorModule.snapshotCurrencyNames(),
        };
      }

      function snapshotOverridesIntoState() {
        if (!state.meta || !state.year || !state.month || !state.standards) return;
        const key = monthlyModule.monthKey();
        const entity = state.monthsByKey[key];
        if (!entity) return;
        entity.standards = service.currentStandardsSnapshot();
        state.monthStandardsSnapshot = true;
      }

      /** Read the monthly budget standard changes and merge them into the defaults. */
      function loadOverrides() {
        const entity = state.monthsByKey[monthlyModule.monthKey()];
        const monthOv = entity && entity.standards;
        if (monthOv && typeof monthOv === 'object') {
          if (monthOv._snapshot) {
            state.monthLocations = sharedModule.deepClone(monthOv._locations || []);
            state.monthLocationNames = sharedModule.deepClone(monthOv._location_names || {});
            state.monthCurrencyNames = sharedModule.deepClone(monthOv._currency_names || {});
            state.monthStandardsSnapshot = true;
            state.standards.variable = sharedModule.deepClone(monthOv.variable);
            state.standards.travel = sharedModule.deepClone(monthOv.travel || {});
            state.customLocations = sharedModule.deepClone(monthOv.custom_locations || []);
            state.customCurrencies = sharedModule.deepClone(monthOv.custom_currencies || {});
            service.ensureExtraStandards();
            return true;
          }
          service.applyStandards(monthOv);
          return true;
        }
        return false;
      }

      /** Load custom locations and currency names created for this month and initialize the standards dictionaries. */
      function applyCustoms(saved) {
        const defaultKeys = new Set((state.meta && state.meta.locations || []).map((l) => l.key));
        const customs = (saved && Array.isArray(saved.custom_locations))
          ? saved.custom_locations.filter((c) => c && c.key && (c.category === 'variable' || c.category === 'travel') && c.currency && !defaultKeys.has(c.key))
          : [];
        state.customLocations = customs;
        const knownCurr = new Set((state.meta && state.meta.currencies) || []);
        const rawCurr = (saved && saved.custom_currencies && typeof saved.custom_currencies === 'object')
          ? saved.custom_currencies
          : {};
        state.customCurrencies = {};
        for (const [k, v] of Object.entries(rawCurr)) {
          if (!knownCurr.has(k)) state.customCurrencies[k] = v;
        }
        for (const c of customs) {
          if (c.category === 'variable') {
            if (!state.standards.variable[c.key]) state.standards.variable[c.key] = {};
            if (!(c.currency in state.standards.variable[c.key])) {
              state.standards.variable[c.key][c.currency] = 0;
            }
          } else {
            if (!state.standards.travel[c.key]) state.standards.travel[c.key] = {};
            if (!(c.currency in state.standards.travel[c.key])) {
              state.standards.travel[c.key][c.currency] = { daily: 0, once: 0 };
            }
          }
        }
      }

      /** Read the full monthly snapshot or legacy overrides, including custom locations and currencies.
       *  Keep valid defaults when legacy override entries are missing, null, or undefined. */
      function applyStandards(saved) {
        service.applyCustoms(saved);
        const defs = state.meta.default_standards;
        const num = (v) => { const n = Number(v); return Number.isFinite(n) && n >= 0 ? n : null; };
        // Return null to use the default if any part of the override path is missing.
        const pick = (holder, loc, curr) => {
          const entry = holder && holder[loc];
          return entry && entry[curr] != null ? num(entry[curr]) : null;
        };

        // Variable budget for default and custom residence locations.
        const varLocs = new Set([
          ...Object.keys(defs.variable),
          ...locationsModule.activeCustomLocations().filter((c) => c.category === 'variable').map((c) => c.key),
        ]);
        for (const loc of varLocs) {
          const curr = locationsModule.locationCurrency(loc);
          const v = pick(saved.variable, loc, curr);
          if (v !== null) state.standards.variable[loc][curr] = v;
        }
        // Travel budget for default and custom travel locations.
        const trLocs = new Set([
          ...Object.keys(defs.travel),
          ...locationsModule.activeCustomLocations().filter((c) => c.category === 'travel').map((c) => c.key),
        ]);
        for (const loc of trLocs) {
          const curr = locationsModule.locationCurrency(loc);
          const sub = saved.travel && saved.travel[loc] && saved.travel[loc][curr];
          if (sub && typeof sub === 'object') {
            for (const f of ['daily', 'once']) {
              const v = num(sub[f]);
              if (v !== null) state.standards.travel[loc][curr][f] = v;
            }
          }
        }
        service.ensureExtraStandards();
      }

      /** Keep explicit zeros for the legacy extra budget contract. Subscriptions are the single source of fixed budget amounts. */
      function ensureExtraStandards() {
        if (!state.standards.extra || typeof state.standards.extra !== 'object') state.standards.extra = {};
        for (const curr of sharedModule.EXTRA_CURRENCIES) {
          state.standards.extra[curr] = 0;
        }
      }

      Object.assign(service, {
        resetStandardsToDefault,
        currentStandardsSnapshot,
        snapshotOverridesIntoState,
        loadOverrides,
        applyCustoms,
        applyStandards,
        ensureExtraStandards,
      });

      return service;
    },
  });
})(window.BudgetModules || (window.BudgetModules = Object.create(null)));
