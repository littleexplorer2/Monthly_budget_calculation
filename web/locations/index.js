/* 地点、币种名称与颜色查询。 */
(function register(registry) {
  'use strict';
  registry.locations = Object.freeze({
    dependencies: Object.freeze(["shared","state"]),
    create({ shared, state: stateModule }, service = {}) {
      const { state } = stateModule;
      const activeCustomLocations = () => state.customLocations || [];
      const activeCustomCurrencies = () => state.customCurrencies || {};
      const baseLocations = () => state.monthLocations || state.meta?.locations || [];
      const findLoc = (key) => baseLocations().find((l) => l.key === key) || service.activeCustomLocations().find((c) => c.key === key) || null;
      function locName(key) {
        if (key === 'Extra') return '额外预算';
        return state.monthLocationNames?.[key] || state.meta?.location_names?.[key]
          || service.activeCustomLocations().find((x) => x.key === key)?.name || key;
      }
      function defaultLocName(key) {
        if (key === 'Extra') return '额外预算';
        return state.defaultsDraft?.locationNames?.[key] || state.meta?.location_names?.[key]
          || state.defaultsDraft?.locations?.find((x) => x.key === key)?.name || key;
      }
      const defaultLocations = () => state.defaultsDraft?.locations || state.meta?.locations || [];
      const defaultLocationCurrency = (loc) => defaultLocations().find((l) => l.key === loc)?.currency ?? null;
      function defaultLocColor(loc) {
        const idx = defaultLocations().findIndex((l) => l.key === loc);
        return shared.LOC_COLORS[idx >= 0 ? idx % shared.LOC_COLORS.length : 0];
      }
      function allLocations() {
        const byKey = new Map(baseLocations().map((l) => [l.key, l]));
        for (const loc of service.activeCustomLocations()) byKey.set(loc.key, loc);
        return Array.from(byKey.values());
      }
      const locationCategory = (loc) => findLoc(loc)?.category ?? null;
      const locationCurrency = (loc) => findLoc(loc)?.currency ?? null;
      const currencyName = (key) => state.monthCurrencyNames?.[key] || state.meta?.currency_names?.[key] || service.activeCustomCurrencies()[key] || key;
      const currencyPriority = () => Array.isArray(state.meta?.currency_priority) && state.meta.currency_priority.length
        ? state.meta.currency_priority.map((c) => String(c).toUpperCase()) : ['CNY', 'HKD', 'USD'];
      function compareCurrencies(left, right) {
        const a = String(left).toUpperCase(), b = String(right).toUpperCase();
        const pri = service.currencyPriority(), ai = pri.indexOf(a), bi = pri.indexOf(b);
        if (ai >= 0 || bi >= 0) return ai < 0 ? 1 : (bi < 0 ? -1 : (ai !== bi ? ai - bi : 0));
        return a.localeCompare(b, 'en');
      }
      const orderedCurrencies = (list) => Array.from(new Set(Array.from(list || [], (c) => String(c).toUpperCase()))).sort(service.compareCurrencies);
      const regionName = (key) => (state.meta?.regions || []).find((x) => x.key === key)?.name || key;
      function hexToRgba(hex, alpha) {
        const n = parseInt(hex.slice(1), 16);
        return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${alpha})`;
      }
      function locColor(loc) {
        const idx = service.allLocations().findIndex((l) => l.key === loc);
        return shared.LOC_COLORS[idx >= 0 ? idx % shared.LOC_COLORS.length : 0];
      }
      const locColorVars = (loc) => { const c = service.locColor(loc); return `--lc:${c};--lc-soft:${hexToRgba(c, 0.16)};--lc-border:${hexToRgba(c, 0.55)}`; };
      return Object.assign(service, {
        locName, defaultLocName, defaultLocationCurrency, defaultLocColor, activeCustomLocations, activeCustomCurrencies, allLocations, locationCategory, locationCurrency,
        currencyName, currencyPriority, compareCurrencies, orderedCurrencies, regionName, hexToRgba, locColor, locColorVars,
      });
    },
  });
})(window.BudgetModules || (window.BudgetModules = Object.create(null)));
