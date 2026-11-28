/* Month settings, month switching, and monthly calculation requests.
 * Cross-module calls are injected by web/js/app.js. Each module exports its own interface.
 */
(function register(registry) {
  'use strict';
  registry.monthly = Object.freeze({
    dependencies: Object.freeze(["http","calendar","feedback","itinerary","locations","navigation","network","persistence","results","shared","standards","standardsView","state","subscriptions","travel"]),
    create({ http: apiModule, calendar: calendarModule, feedback: feedbackModule, itinerary: itineraryModule, locations: locationsModule, navigation: navigationModule, network: networkModule, persistence: persistenceModule, results: resultsModule, shared: sharedModule, standards: standardsModule, standardsView: standardsViewModule, state: stateModule, subscriptions: subscriptionsModule, travel: travelModule }, service = {}) {
      const { state } = stateModule;

      function monthKey() { return `${state.year}-${sharedModule.pad2(state.month)}`; }

      function defaultMonthOptions() {
        return { region: 'Mainland', includeTravel: false, travelSelected: null };
      }

      /** Save the residence region, travel toggle, and selected travel locations in the monthly dataset. */
      function snapshotMonthOptions(markSaved) {
        const o = {
          region: state.region === 'Overseas' ? 'Overseas' : 'Mainland',
          includeTravel: !!state.includeTravel,
          travelSelected: state.travelSelected === null ? null : Array.from(state.travelSelected),
        };
        const entity = state.monthsByKey[service.monthKey()];
        const prev = entity && entity.options;
        if (markSaved) o.savedAt = new Date().toISOString();
        else if (prev && prev.savedAt) o.savedAt = prev.savedAt;
        return o;
      }

      function saveMonthOptions(markSaved) {
        if (!state.year || !state.month) return;
        const entity = persistenceModule.ensureLocalMonthDraft(service.monthKey());
        entity.options = service.snapshotMonthOptions(markSaved);
      }

      /** Restore the residence region and travel settings from the monthly dataset. Use the defaults for a month without records. */
      function applyMonthOptions(key) {
        const entity = state.monthsByKey[key];
        const saved = entity && entity.options;
        const opt = (saved && typeof saved === 'object') ? saved : service.defaultMonthOptions();
        state.region = opt.region === 'Overseas' ? 'Overseas' : 'Mainland';
        state.includeTravel = !!opt.includeTravel;
        if (opt.travelSelected == null || !Array.isArray(opt.travelSelected)) {
          state.travelSelected = null;
        } else {
          state.travelSelected = new Set(opt.travelSelected);
        }
      }

      function syncOptionsUI() {
        sharedModule.$$('#region-seg .seg-btn').forEach((b) => b.classList.toggle('active', b.dataset.region === state.region));
        const chk = sharedModule.$('#chk-include-travel');
        if (chk) chk.checked = !!state.includeTravel;
        service.updateTravelUiVisibility();
      }

      function hasMonthData(key) {
        return !!(state.monthsByKey && state.monthsByKey[key]);
      }

      function confirmMonthCreation(year, month) {
        return window.confirm(`Create budget data for ${year}-${sharedModule.pad2(month)}?`);
      }

      /** Create the travel budget section when Include travel is on and remove it from the DOM when off. */
      function updateTravelUiVisibility() {
        const on = !!state.includeTravel;
        const chk = sharedModule.$('#chk-include-travel');
        if (chk) chk.checked = on;

        const picker = sharedModule.$('#travel-picker-wrap');
        if (picker) picker.hidden = !on;
        if (!on) {
          const menu = sharedModule.$('#travel-picker-menu');
          if (menu) menu.hidden = true;
          const list = sharedModule.$('#tp-list');
          if (list) list.innerHTML = '';
        }

        const travelGroup = sharedModule.$('#loc-group-travel');
        feedbackModule.setElVisible(travelGroup, on);

        if (!on && state.activeLocation && locationsModule.locationCategory(state.activeLocation) === 'travel') {
          const firstSettle = locationsModule.allLocations().find((l) => l.category !== 'travel');
          if (firstSettle) state.activeLocation = firstSettle.key;
        }

        standardsViewModule.renderTravelStandardsBlock();
      }

      /* --------------------------------------------------------------------------
       * Calculation
       * ------------------------------------------------------------------------ */
      async function calculate(options = {}) {
        const automatic = !!(options && options.automatic);
        if (state.busy) return false;
        const requestMonthKey = service.monthKey();
        const entity = state.monthsByKey[requestMonthKey];
        if (!entity || !Object.values(entity.itinerary || {}).some((ranges) => ranges.length)) {
          if (!automatic) {
            feedbackModule.toast('Add dates in Itinerary first.', 'warn');
            navigationModule.openBudgetTab('itinerary');
          }
          return false;
        }

        state.busy = true;
        if (!automatic) {
          feedbackModule.setLoading(true, 'Updating the budget and fetching monthly rates. The first request may take a few seconds…');
        }
        try {
          // Calculations read the saved entity. Save edits from this tab against the same revision before requesting rates.
          // The backend checks that revision again after fetching rates so edits during the calculation keep old results from being saved.
          const inputsSaved = await persistenceModule.persist('now');
          if (!inputsSaved) throw new Error('The monthly inputs could not be confirmed as saved. Check for conflicts and try again.');
          const stored = state.monthsByKey[requestMonthKey];
          const response = await apiModule.api(`/api/months/${encodeURIComponent(requestMonthKey)}/calculate`, {
            method: 'POST',
            body: { base_revision: stored.revision },
            timeout: 180000,
          });
          if (!state.monthsByKey[requestMonthKey] || !persistenceModule.acceptSavedMonth(response.month, {}, requestMonthKey)) return false;
          const result = state.monthsByKey[requestMonthKey].result;
          if (service.monthKey() === requestMonthKey) {
            state.calcResult = result;
            resultsModule.renderResult();
            if (!automatic) navigationModule.openBudgetTab('result');
          }
          if (result && result.stale) {
            feedbackModule.toast('The monthly inputs changed during calculation. Recalculate the budget.', 'warn');
            return false;
          }
          if (!automatic) feedbackModule.toast('The budget was calculated and saved for the current month revision.', 'success');
          return true;
        } catch (err) {
          const message = err.code === 'STATE_CONFLICT'
            ? 'The monthly inputs changed during calculation, so the result was discarded. Recalculate the budget.'
            : err.message;
          feedbackModule.toast(automatic ? `Could not automatically update the monthly budget. ${message}` : message, 'error');
          networkModule.maybeShowNetworkWarning(err.message); // Show the Yahoo Finance warning if fetching rates fails.
          return false;
        } finally {
          state.busy = false;
          if (!automatic) feedbackModule.setLoading(false);
        }
      }

      /** Switch months together with their budget standards, itinerary, results,
       *  and saved residence region, travel toggle, and travel locations. */
      function switchMonthData() {
        service.applyMonthOptions(service.monthKey());
        service.syncOptionsUI();

        // Keep the default standards editor open with its draft when switching months. Monthly overrides are independent.
        standardsModule.resetStandardsToDefault();
        state.customLocations = [];
        state.customCurrencies = {};
        standardsModule.loadOverrides();                                  // Saved standards for the month, including custom locations and currencies.
        subscriptionsModule.syncCurrentMonth();
        state.calcResult = resultsModule.loadResultForMonth(service.monthKey()); // Saved result for the month.
        standardsViewModule.renderStandards();
        subscriptionsModule.render();
        calendarModule.renderLocChips();
        travelModule.renderTravelPicker();
        if (state.calcResult) resultsModule.renderResult();
        else resultsModule.clearResult();
        service.renderMonthContext();
      }

      /** Update month-dependent views during shell startup and month navigation. */
      function renderMonthContext() {
        sharedModule.$('#month-label').textContent = `${state.year}-${sharedModule.pad2(state.month)}`;
        subscriptionsModule.render();
        service.syncOptionsUI();
        sharedModule.$('#itinerary-month').textContent = `${state.year}-${sharedModule.pad2(state.month)}`;
        calendarModule.renderCalendar();
        itineraryModule.renderItinerary();
        calendarModule.updateManualDefaults();
        navigationModule.refreshDashboard();
      }

      async function navigateToMonth(year, month) {
        if (year < 2000 || year > 2100) {
          feedbackModule.toast('Choose a year from 2000 to 2100.', 'warn');
          return false;
        }
        if (year === state.year && month === state.month) return true;

        const targetKey = `${year}-${sharedModule.pad2(month)}`;
        const createsMonth = !service.hasMonthData(targetKey);
        if (createsMonth && !service.confirmMonthCreation(year, month)) return false;

        // Explicitly ensure the month after confirmation. Rendering and startup only read months.
        const sourceKey = service.monthKey();
        if (service.hasMonthData(sourceKey)) {
          // Input events already update the entity and mark edited fields. Drain the existing queue when switching months
          // so leaving the page does not create a revision by itself.
          if (!(await persistenceModule.persist('now'))) return false;
        }
        if (createsMonth) {
          try {
            const ensured = await persistenceModule.requestMonthCreation(targetKey);
            persistenceModule.acceptSavedMonth(ensured);
          } catch (err) {
            feedbackModule.toast(`Could not create the month. ${err.message}`, 'error');
            return false;
          }
        }
        state.year = year;
        state.month = month;
        state.calSel = { start: null, end: null };
        service.switchMonthData();
        persistenceModule.saveSelection(targetKey);
        return true;
      }

      function changeMonth(delta) {
        let month = state.month + delta;
        let year = state.year;
        if (month < 1) { month = 12; year -= 1; }
        if (month > 12) { month = 1; year += 1; }
        return service.navigateToMonth(year, month);
      }

      function goThisMonth() {
        const now = new Date();
        return service.navigateToMonth(now.getFullYear(), now.getMonth() + 1);
      }

      Object.assign(service, {
        monthKey,
        defaultMonthOptions,
        snapshotMonthOptions,
        saveMonthOptions,
        applyMonthOptions,
        syncOptionsUI,
        hasMonthData,
        confirmMonthCreation,
        updateTravelUiVisibility,
        calculate,
        switchMonthData,
        renderMonthContext,
        navigateToMonth,
        changeMonth,
        goThisMonth,
      });

      return service;
    },
  });
})(window.BudgetModules || (window.BudgetModules = Object.create(null)));
