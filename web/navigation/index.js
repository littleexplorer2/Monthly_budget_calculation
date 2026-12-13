/* 顶部主分区与预算子页签导航。 */
(function register(registry) {
  'use strict';
  registry.navigation = Object.freeze({
    dependencies: Object.freeze(["analysis","annual","assets","shared","state"]),
    create({ analysis, annual, assets, shared, state: stateModule }, service = {}) {
      const { state } = stateModule;
      const BUDGET_TABS = Object.freeze(['subscriptions', 'standards', 'itinerary', 'result']);
      const DASHBOARD_TABS = Object.freeze(['analysis', 'assets']);
      const setNav = (sel, pred) => shared.$$(sel).forEach((el) => {
        const on = pred(el);
        el.classList.toggle('active', on);
        el.setAttribute('aria-current', on ? 'page' : 'false');
      });
      function renderNavigation() {
        const dash = state.activeSection === 'dashboard';
        setNav('.primary-nav-item', (b) => b.dataset.section === state.activeSection);
        setNav('.section-nav-item', (b) => !dash && b.dataset.tab === state.activeBudgetTab);
        setNav('.dashboard-nav-item', (b) => dash && b.dataset.dashboardTab === state.activeDashboardTab);
        shared.$$('.tab-panel').forEach((p) => p.classList.toggle('active', dash ? p.id === 'tab-dashboard' : p.id === `tab-${state.activeBudgetTab}`));
        shared.$$('.dashboard-block').forEach((p) => p.classList.toggle('active', dash && p.id === `tab-${state.activeDashboardTab}`));
        if (document.body?.classList) document.body.classList.toggle('dashboard-view', dash);
      }
      function refreshDashboard() {
        if (state.activeSection !== 'dashboard') return;
        if (state.activeDashboardTab === 'assets') assets.render();
        else { annual.renderAnnualBudget(); analysis.renderAnalysis(); }
        setTimeout(() => analysis.resizeAnalysisChart(), 60);
      }
      function openSection(name) {
        state.activeSection = name === 'dashboard' ? 'dashboard' : 'budget';
        service.renderNavigation(); service.refreshDashboard();
      }
      function openBudgetTab(name) {
        if (!BUDGET_TABS.includes(name)) return false;
        state.activeSection = 'budget'; state.activeBudgetTab = name;
        service.renderNavigation(); return true;
      }
      function openDashboardTab(name) {
        if (!DASHBOARD_TABS.includes(name)) return false;
        state.activeSection = 'dashboard'; state.activeDashboardTab = name;
        service.renderNavigation(); service.refreshDashboard(); return true;
      }
      function switchTab(name) {
        if (name === 'dashboard') { service.openSection('dashboard'); return true; }
        return DASHBOARD_TABS.includes(name) ? service.openDashboardTab(name) : service.openBudgetTab(name);
      }
      return Object.assign(service, { BUDGET_TABS, DASHBOARD_TABS, renderNavigation, refreshDashboard, openSection, openBudgetTab, openDashboardTab, switchTab });
    },
  });
})(window.BudgetModules || (window.BudgetModules = Object.create(null)));
