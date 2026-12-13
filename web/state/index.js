/* 唯一界面状态；不执行持久化或预算计算。 */
(function register(registry) {
  'use strict';
  registry.state = Object.freeze({
    dependencies: Object.freeze([]),
    create({}, service = {}) {
      const state = {
        meta: null, activeSection: 'budget', activeBudgetTab: 'standards', activeDashboardTab: 'analysis',
        year: 0, month: 0, region: 'Mainland',
        standards: { variable: {}, fixed: {}, travel: {}, extra: {} },
        monthsByKey: {}, globalRevision: 0,
        annualBudgetsByYear: {}, annualResultsByYear: {}, assetPortfoliosById: {},
        annualYear: 0, annualRatesData: null, annualRatesYear: null,
        annualLoading: false, annualLoadingYear: null, annualRateRequestId: 0,
        persistFailureNotified: false, activeLocation: null, calSel: { start: null, end: null },
        calcResult: null, analysisChart: null, busy: false,
        customLocations: [], customCurrencies: {},
        monthLocations: null, monthLocationNames: null, monthCurrencyNames: null, monthStandardsSnapshot: false,
        includeTravel: false, travelSelected: null,
        editingDefaults: false, defaultsDraft: null, defaultsShowAll: false,
      };
      return Object.assign(service, { state });
    },
  });
})(window.BudgetModules || (window.BudgetModules = Object.create(null)));
