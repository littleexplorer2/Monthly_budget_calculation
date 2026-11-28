/* Stores UI state. Persistence and calculations live in their own modules.
 * Dependencies are injected by web/js/app.js.
 */
(function register(registry) {
  'use strict';
  registry.state = Object.freeze({
    dependencies: Object.freeze([]),
    create({  }, service = {}) {

      const state = {
        meta: null,               // Metadata from /api/meta
        activeSection: 'budget',  // budget | dashboard (UI only)
        activeBudgetTab: 'standards',
        activeDashboardTab: 'analysis',
        year: 0,
        month: 0,                 // 1-12
        region: 'Mainland',
        standards: { variable: {}, fixed: {}, travel: {}, extra: {} }, // Effective standards (defaults and saved overrides)
        // Each v2 month key maps to one complete, revisioned month record.
        monthsByKey: {},
        globalRevision: 0,
        annualBudgetsByYear: {},  // { 'YYYY': { currency: annual amount in that currency } }
        annualResultsByYear: {},  // { 'YYYY': compact annual result without raw quotes }
        assetPortfoliosById: {},  // { current: {calculationBase:{CNY,HKD,USD}, rates, items} }
        annualYear: 0,
        annualRatesData: null,
        annualRatesYear: null,
        annualLoading: false,
        annualLoadingYear: null,
        annualRateRequestId: 0,
        persistFailureNotified: false,
        activeLocation: null,     // Selected calendar location
        calSel: { start: null, end: null },
        calcResult: null,
        analysisChart: null,      // Line chart for month comparisons
        busy: false,
        // Custom locations for this month ([{key,name,category,currency}]) and custom currency names.
        customLocations: [],
        customCurrencies: {},
        monthLocations: null,
        monthLocationNames: null,
        monthCurrencyNames: null,
        monthStandardsSnapshot: false,
        // Travel is off by default and saved per month. A null travelSelected includes all locations.
        includeTravel: false,
        travelSelected: null,
        // While editingDefaults is true, inputs edit the unsaved copy of the server defaults.
        editingDefaults: false,
        defaultsDraft: null,
        // Default settings show this month's travel locations when false, or all travel budgets when true.
        // This display preference lives in memory and stays out of saved records and drafts.
        defaultsShowAll: false,
      };

      Object.assign(service, {
        state,
      });

      return service;
    },
  });
})(window.BudgetModules || (window.BudgetModules = Object.create(null)));
