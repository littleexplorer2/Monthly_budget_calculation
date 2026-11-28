/* Location names, currency names, and color lookup.
 * Cross-module calls are injected by web/js/app.js. Each module exports its own interface.
 */
(function register(registry) {
  'use strict';
  registry.locations = Object.freeze({
    dependencies: Object.freeze(["shared","state"]),
    create({ shared: sharedModule, state: stateModule }, service = {}) {
      const { state } = stateModule;

      // Keep stored names intact. Only the original built-in labels get English display names.
      const LOCATION_LABELS = new Map([
        ['Shenzhen', ['深圳', 'Shenzhen']],
        ['Hong_Kong', ['香港', 'Hong Kong']],
        ['Chengdu', ['成都', 'Chengdu']],
        ['Shanghai', ['上海', 'Shanghai']],
        ['Taipei', ['台北', 'Taipei']],
        ['Bangkok', ['曼谷', 'Bangkok']],
        ['Extra', ['额外预算', 'Extra Budget']],
      ]);
      const CURRENCY_LABELS = new Map([
        ['CNY', ['人民币', 'Chinese Yuan']],
        ['HKD', ['港币', 'Hong Kong Dollar']],
        ['USD', ['美元', 'US Dollar']],
        ['TWD', ['新台币', 'New Taiwan Dollar']],
        ['THB', ['泰铢', 'Thai Baht']],
      ]);

      function translateBuiltinLabel(labels, key, name) {
        const label = labels.get(key);
        return label && name === label[0] ? label[1] : name;
      }

      function locName(key) {
        if (key === 'Extra') return '额外预算';
        if (state.monthLocationNames && state.monthLocationNames[key]) {
          return state.monthLocationNames[key];
        }
        if (state.meta && state.meta.location_names && state.meta.location_names[key]) {
          return state.meta.location_names[key];
        }
        const onDefaults = state.editingDefaults && state.defaultsDraft;
        if (onDefaults && onDefaults.locationNames && onDefaults.locationNames[key]) {
          return onDefaults.locationNames[key];
        }
        const c = service.activeCustomLocations().find((x) => x.key === key);
        return c ? c.name : key;
      }

      function displayLocationName(key, name = service.locName(key)) {
        return translateBuiltinLabel(LOCATION_LABELS, key, name);
      }

      /** Custom locations for the active editor. Default standards use the draft. */
      function activeCustomLocations() {
        if (state.editingDefaults && state.defaultsDraft) return state.defaultsDraft.locations || [];
        return state.customLocations || [];
      }

      /** Custom currency names for the active editor. Default standards use the draft. */
      function activeCustomCurrencies() {
        if (state.editingDefaults && state.defaultsDraft) return state.defaultsDraft.currencyNames || {};
        return state.customCurrencies || {};
      }

      /** All default and monthly custom locations, used for color indexing and display. */
      function allLocations() {
        const defaults = state.monthLocations || (state.meta && state.meta.locations) || [];
        const byKey = new Map(defaults.map((loc) => [loc.key, loc]));
        for (const loc of service.activeCustomLocations()) byKey.set(loc.key, loc);
        return Array.from(byKey.values());
      }

      /** Location category, either variable (residence) or travel. */
      function locationCategory(loc) {
        const d = (state.monthLocations || state.meta && state.meta.locations || []).find((l) => l.key === loc);
        if (d) return d.category;
        const c = service.activeCustomLocations().find((x) => x.key === loc);
        return c ? c.category : null;
      }

      /** Use the configured currency for default locations and the user-entered currency for custom locations. */
      function locationCurrency(loc) {
        const d = (state.monthLocations || state.meta && state.meta.locations || []).find((l) => l.key === loc);
        if (d) return d.currency;
        const c = service.activeCustomLocations().find((x) => x.key === loc);
        return c ? c.currency : null;
      }

      function rawCurrencyName(key) {
        if (state.monthCurrencyNames && state.monthCurrencyNames[key]) {
          return state.monthCurrencyNames[key];
        }
        if (state.meta && state.meta.currency_names && state.meta.currency_names[key]) {
          return state.meta.currency_names[key];
        }
        const customs = service.activeCustomCurrencies();
        return (customs && customs[key]) || key;
      }

      function currencyName(key) {
        return translateBuiltinLabel(CURRENCY_LABELS, key, rawCurrencyName(key));
      }

      function currencyPriority() {
        const configured = state.meta && state.meta.currency_priority;
        return Array.isArray(configured) && configured.length
          ? configured.map((currency) => String(currency).toUpperCase())
          : ['CNY', 'HKD', 'USD'];
      }

      function compareCurrencies(left, right) {
        const a = String(left).toUpperCase();
        const b = String(right).toUpperCase();
        const priority = service.currencyPriority();
        const aIndex = priority.indexOf(a);
        const bIndex = priority.indexOf(b);
        if (aIndex >= 0 || bIndex >= 0) {
          if (aIndex < 0) return 1;
          if (bIndex < 0) return -1;
          if (aIndex !== bIndex) return aIndex - bIndex;
        }
        return a.localeCompare(b, 'en');
      }

      function orderedCurrencies(currencies) {
        return Array.from(new Set(Array.from(currencies || [], (currency) => String(currency).toUpperCase())))
          .sort(service.compareCurrencies);
      }

      function regionName(key) {
        const r = (state.meta && state.meta.regions || []).find((x) => x.key === key);
        return r ? r.name : key;
      }

      /* ---------- Location colors ---------- */
      function hexToRgba(hex, alpha) {
        const n = parseInt(hex.slice(1), 16);
        return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${alpha})`;
      }

      function locColor(loc) {
        const idx = service.allLocations().findIndex((l) => l.key === loc);
        return sharedModule.LOC_COLORS[idx >= 0 ? idx % sharedModule.LOC_COLORS.length : 0];
      }

      /** Inline CSS variables for the main, light, and border colors (--lc, --lc-soft, --lc-border).
       *  Location chips, calendar cells, and itinerary groups use these colors. */
      function locColorVars(loc) {
        const c = service.locColor(loc);
        return `--lc:${c};--lc-soft:${service.hexToRgba(c, 0.16)};--lc-border:${service.hexToRgba(c, 0.55)}`;
      }

      Object.assign(service, {
        locName,
        displayLocationName,
        activeCustomLocations,
        activeCustomCurrencies,
        allLocations,
        locationCategory,
        locationCurrency,
        currencyName,
        currencyPriority,
        compareCurrencies,
        orderedCurrencies,
        regionName,
        hexToRgba,
        locColor,
        locColorVars,
      });

      return service;
    },
  });
})(window.BudgetModules || (window.BudgetModules = Object.create(null)));
