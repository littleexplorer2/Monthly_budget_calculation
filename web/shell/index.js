/* UI event bindings and initialization.
 * Dependencies are injected by web/js/app.js.
 */
(function register(registry) {
  'use strict';
  registry.shell = Object.freeze({
    dependencies: Object.freeze(["analysis","annual","assets","http","calendar","data","feedback","itinerary","locations","monthly","navigation","network","persistence","results","shared","standards","standardsEditor","standardsView","state","subscriptions","travel"]),
    create({ analysis: analysisModule, annual: annualModule, assets: assetsModule, http: apiModule, calendar: calendarModule, data: dataModule, feedback: feedbackModule, itinerary: itineraryModule, locations: locationsModule, monthly: monthlyModule, navigation: navigationModule, network: networkModule, persistence: persistenceModule, results: resultsModule, shared: sharedModule, standards: standardsModule, standardsEditor: standardsEditorModule, standardsView: standardsViewModule, state: stateModule, subscriptions: subscriptionsModule, travel: travelModule }, service = {}) {
      const { state } = stateModule;

      /* --------------------------------------------------------------------------
       * Tab and month navigation
       * ------------------------------------------------------------------------ */
      function switchTab(name) {
        return navigationModule.switchTab(name);
      }

      function renderAll() {
        monthlyModule.renderMonthContext();
      }

      /* --------------------------------------------------------------------------
       * Event bindings
       * ------------------------------------------------------------------------ */
      function bindEvents() {
        sharedModule.$$('.primary-nav-item').forEach((button) => {
          button.addEventListener('click', () => navigationModule.openSection(button.dataset.section));
        });
        sharedModule.$$('.section-nav-item').forEach((button) => {
          button.addEventListener('click', () => navigationModule.openBudgetTab(button.dataset.tab));
        });
        sharedModule.$$('.dashboard-nav-item').forEach((button) => {
          button.addEventListener('click', () => navigationModule.openDashboardTab(button.dataset.dashboardTab));
        });

        // Month navigation
        sharedModule.$('#btn-prev-month').addEventListener('click', () => monthlyModule.changeMonth(-1));
        sharedModule.$('#btn-next-month').addEventListener('click', () => monthlyModule.changeMonth(1));
        sharedModule.$('#btn-this-month').addEventListener('click', monthlyModule.goThisMonth);

        // Region selection controls visible subscriptions and their fixed budget totals.
        sharedModule.$('#region-seg').addEventListener('click', (ev) => {
          const btn = ev.target.closest('.seg-btn[data-region]');
          if (!btn || btn.dataset.region === state.region) return;
          state.region = btn.dataset.region;
          persistenceModule.saveState(['options'], true);
          // Update the selected region's highlight.
          sharedModule.$$('#region-seg .seg-btn').forEach((b) => b.classList.toggle('active', b.dataset.region === state.region));
          subscriptionsModule.render();
          standardsViewModule.renderStandards();
        });

        // Calculation
        sharedModule.$('#btn-calculate').addEventListener('click', monthlyModule.calculate);
        sharedModule.$('#btn-recalc').addEventListener('click', monthlyModule.calculate);

        // Inputs for this month's budget standards. Default settings use a separate dialog.
        sharedModule.$('#tab-standards').addEventListener('input', (ev) => {
          const el = ev.target;
          if (!el.matches('input[data-cat]')) return;
          const { cat, loc, curr, field } = el.dataset;
          const v = Number(el.value);
          if (!Number.isFinite(v) || v < 0) {
            el.classList.add('invalid');
            return;
          }
          el.classList.remove('invalid');
          standardsEditorModule.applyMonthInput(cat, loc, curr, field, v);
          standardsEditorModule.refreshRowChip(cat, loc, curr, field, el); // Show or hide the default-value marker.
        });

        // Create, delete, save as default, or restore custom standards.
        sharedModule.$('#tab-standards').addEventListener('click', (ev) => {
          const addBtn = ev.target.closest('[data-action="add-std"]');
          if (addBtn) { standardsEditorModule.openAddStandard(addBtn.dataset.cat, addBtn.dataset.region); return; }
          if (ev.target.closest('#btn-add-variable')) { standardsEditorModule.openAddStandard('variable'); return; }
          if (ev.target.closest('#btn-add-travel')) { standardsEditorModule.openAddStandard('travel'); return; }
          const rowBtn = ev.target.closest('button[data-action="revert-row"]');
          if (rowBtn) {
            const holder = rowBtn.closest('.chip-diff');
            const ds = (holder && holder.dataset) || rowBtn.dataset;
            standardsEditorModule.restoreDefaultEntry(ds.cat, ds.loc, ds.curr, ds.field || null);
            return;
          }
          const btn = ev.target.closest('button[data-action="del-custom"]');
          if (btn && btn.dataset.loc) standardsEditorModule.deleteCustomStandard(btn.dataset.loc);
        });

        // Subscriptions use monthly snapshots. Included monthly equivalents drive the fixed budget by currency.
        sharedModule.$('#subscription-list').addEventListener('input', (ev) => {
          const field = ev.target.closest('input[data-subscription-field="name"], input[data-subscription-field="amount"]');
          if (field) subscriptionsModule.updateField(field, { renderList: false });
        });
        sharedModule.$('#subscription-list').addEventListener('change', (ev) => {
          const field = ev.target.closest('[data-subscription-field]');
          if (field && !field.matches('input[data-subscription-field="name"], input[data-subscription-field="amount"]')) {
            subscriptionsModule.updateField(field);
          }
        });
        sharedModule.$('#subscription-list').addEventListener('click', (ev) => {
          const addButton = ev.target.closest('button[data-action="add-subscription"]');
          if (addButton) {
            subscriptionsModule.addItem(addButton.dataset.currency);
            return;
          }
          const button = ev.target.closest('button[data-action="delete-subscription"]');
          const row = button && button.closest('.subscription-row');
          if (row) subscriptionsModule.deleteItem(row.dataset.subscriptionId);
        });

        // Budget and subscription defaults share one draft and an explicit Save action.
        sharedModule.$('#btn-defaults-modal').addEventListener('click', standardsEditorModule.openDefaultsModal);
        sharedModule.$('#btn-defaults-close').addEventListener('click', standardsEditorModule.requestCloseDefaultsModal);
        const defaultsModal = sharedModule.$('#defaults-modal');
        defaultsModal.addEventListener('input', (ev) => {
          const el = ev.target;
          if (el.matches('input[data-cat]')) {
            const { cat, loc, curr, field } = el.dataset;
            const v = Number(el.value);
            if (!Number.isFinite(v) || v < 0) { el.classList.add('invalid'); return; }
            el.classList.remove('invalid');
            standardsEditorModule.applyDefaultsInput(cat, loc, curr, field, v);
            standardsEditorModule.refreshRowChip(cat, loc, curr, field, el);
            return;
          }
          const subscriptionField = el.closest(
            'input[data-default-subscription-field="name"], input[data-default-subscription-field="amount"]',
          );
          if (subscriptionField && subscriptionsModule.updateDefaultField(subscriptionField)) {
            standardsEditorModule.updateDefaultsHint();
          }
        });
        defaultsModal.addEventListener('change', (ev) => {
          const field = ev.target.closest('[data-default-subscription-field]');
          if (field && !field.matches(
            'input[data-default-subscription-field="name"], input[data-default-subscription-field="amount"]',
          ) && subscriptionsModule.updateDefaultField(field)) standardsEditorModule.updateDefaultsHint();
        });
        defaultsModal.addEventListener('click', (ev) => {
          if (ev.target === ev.currentTarget) { standardsEditorModule.requestCloseDefaultsModal(); return; }
          const addSubscription = ev.target.closest('[data-action="add-default-subscription"]');
          if (addSubscription) {
            subscriptionsModule.addDefaultItem();
            standardsEditorModule.updateDefaultsHint();
            return;
          }
          const deleteSubscription = ev.target.closest('[data-action="delete-default-subscription"]');
          if (deleteSubscription) {
            const row = deleteSubscription.closest('.subscription-default-row');
            if (row && subscriptionsModule.deleteDefaultItem(row.dataset.defaultSubscriptionId)) {
              standardsEditorModule.updateDefaultsHint();
            }
            return;
          }
          const addBtn = ev.target.closest('[data-action="add-std"]');
          if (addBtn) { standardsEditorModule.openAddStandard(addBtn.dataset.cat, addBtn.dataset.region); return; }
          const rowBtn = ev.target.closest('button[data-action="revert-row"]');
          if (rowBtn) {
            const holder = rowBtn.closest('.chip-diff');
            const ds = (holder && holder.dataset) || rowBtn.dataset;
            standardsEditorModule.restoreDefaultEntry(ds.cat, ds.loc, ds.curr, ds.field || null);
            return;
          }
          const deleteStandard = ev.target.closest('button[data-action="del-custom"]');
          if (deleteStandard && deleteStandard.dataset.loc) standardsEditorModule.deleteCustomStandard(deleteStandard.dataset.loc);
        });
        sharedModule.$('#btn-save-defaults').addEventListener('click', standardsEditorModule.saveDefaultStandardsToServer);
        // The default settings filter only redraws the dialog.
        sharedModule.$('#chk-defaults-show-all').addEventListener('change', (ev) => {
          state.defaultsShowAll = !!ev.target.checked;
          standardsViewModule.renderDefaultsPanel();
          standardsViewModule.updateDefaultsScopeHint();
        });
        sharedModule.$('#btn-discard-defaults').addEventListener('click', () => {
          if (!standardsEditorModule.defaultsDraftDirty()) { feedbackModule.toast('Default settings have no unsaved changes.', 'info'); return; }
          if (!confirm('Discard your unsaved edits and reload the saved default settings?')) return;
          standardsEditorModule.reconstructDefaultsDraft();
          standardsViewModule.renderStandards();
          calendarModule.renderLocChips();
          travelModule.renderTravelPicker();
          feedbackModule.toast('Unsaved changes to default settings discarded.', 'info');
        });
        sharedModule.$('#btn-add-ok').addEventListener('click', standardsEditorModule.confirmAddStandard);
        sharedModule.$('#btn-add-cancel').addEventListener('click', standardsEditorModule.closeAddStandard);
        sharedModule.$('#btn-add-close').addEventListener('click', standardsEditorModule.closeAddStandard);
        sharedModule.$('#add-std-modal').addEventListener('click', (ev) => {
          if (ev.target === ev.currentTarget) standardsEditorModule.closeAddStandard();
        });
        sharedModule.$('#add-std-form').addEventListener('keydown', (ev) => {
          if (ev.key === 'Enter') standardsEditorModule.confirmAddStandard();
        });

        // Resetting this month and restoring factory defaults update separate records.
        sharedModule.$('#btn-reset-standards').addEventListener('click', standardsEditorModule.resetMonthToDefaults);
        sharedModule.$('#btn-reset-factory').addEventListener('click', standardsEditorModule.restoreFactoryDefaults);

        // Travel toggle and location selection
        sharedModule.$('#chk-include-travel').addEventListener('change', (ev) => {
          state.includeTravel = !!ev.target.checked;
          persistenceModule.saveState(['options'], true);
          monthlyModule.updateTravelUiVisibility();
          travelModule.renderTravelPicker();
          calendarModule.renderLocChips();
        });
        sharedModule.$('#travel-picker-btn').addEventListener('click', (ev) => {
          ev.stopPropagation();
          const menu = sharedModule.$('#travel-picker-menu');
          travelModule.toggleTravelPicker(!!(menu && menu.hidden));
        });
        sharedModule.$('#tp-all').addEventListener('click', () => travelModule.selectAllTravel(true));
        sharedModule.$('#tp-none').addEventListener('click', () => travelModule.selectAllTravel(false));
        sharedModule.$('#tp-list').addEventListener('change', (ev) => {
          const chk = ev.target.closest('input[data-tp-loc]');
          if (chk) travelModule.toggleTravelLocation(chk.dataset.tpLoc, chk.checked);
        });
        document.addEventListener('click', (ev) => {
          const picker = sharedModule.$('#travel-picker-wrap');
          if (picker && !picker.contains(ev.target)) travelModule.toggleTravelPicker(false);
        });

        // Location chips (delegated events)
        sharedModule.$('#tab-itinerary').addEventListener('click', (ev) => {
          const chip = ev.target.closest('.chip');
          if (chip) calendarModule.selectLocation(chip.dataset.location);
        });

        // Calendar date range selection
        sharedModule.$('#cal-grid').addEventListener('click', (ev) => {
          const cell = ev.target.closest('.cal-cell:not(.empty)');
          if (!cell) return;
          if (!state.activeLocation) { feedbackModule.toast('Select a location first.', 'warn'); return; }
          const ds = cell.dataset.date;
          if (!state.calSel.start) {
            state.calSel = { start: ds, end: null };
          } else if (!state.calSel.end) {
            const [a, b] = state.calSel.start <= ds ? [state.calSel.start, ds] : [ds, state.calSel.start];
            itineraryModule.addRange(state.activeLocation, a, b);
            state.calSel = { start: null, end: null };
          } else {
            state.calSel = { start: ds, end: null };
          }
          calendarModule.renderCalendar();
        });

        // Preview the range on hover after choosing a start date.
        sharedModule.$('#cal-grid').addEventListener('mouseover', (ev) => {
          const cell = ev.target.closest('.cal-cell:not(.empty)');
          if (!cell || !state.calSel.start || state.calSel.end) return;
          sharedModule.$$('#cal-grid .cal-cell.preview').forEach((c) => c.classList.remove('preview'));
          const s = state.calSel.start;
          const e = cell.dataset.date;
          const [a, b] = s <= e ? [s, e] : [e, s];
          sharedModule.$$('#cal-grid .cal-cell').forEach((c) => {
            const ds = c.dataset.date;
            if (ds && ds >= a && ds <= b) c.classList.add('preview');
          });
        });
        sharedModule.$('#cal-grid').addEventListener('mouseleave', () => {
          sharedModule.$$('#cal-grid .cal-cell.preview').forEach((c) => c.classList.remove('preview'));
        });

        // Manual date range entry
        sharedModule.$('#btn-add-range').addEventListener('click', () => {
          if (!state.activeLocation) { feedbackModule.toast('Select a location first.', 'warn'); return; }
          const s = sharedModule.$('#cal-manual-start').value;
          const e = sharedModule.$('#cal-manual-end').value;
          if (!s || !e) { feedbackModule.toast('Enter a start and end date.', 'warn'); return; }
          if (s > e) { feedbackModule.toast('The start date must be on or before the end date.', 'warn'); return; }
          if (!s.startsWith(monthlyModule.monthKey()) || !e.startsWith(monthlyModule.monthKey())) {
            feedbackModule.toast(`Dates must fall within ${state.year}-${sharedModule.pad2(state.month)}.`, 'warn');
            return;
          }
          itineraryModule.addRange(state.activeLocation, s, e);
        });

        // Delete date ranges or clear a location's itinerary.
        sharedModule.$('#itinerary-list').addEventListener('click', (ev) => {
          const btn = ev.target.closest('button[data-action]');
          if (!btn) return;
          const { action, loc, idx } = btn.dataset;
          const itin = itineraryModule.currentItinerary();
          if (action === 'del-range') {
            itin[loc].splice(Number(idx), 1);
            if (!itin[loc].length) delete itin[loc];
            feedbackModule.toast('Date range deleted.', 'info');
          } else if (action === 'clear-loc') {
            delete itin[loc];
            feedbackModule.toast(`Itinerary cleared for ${locationsModule.displayLocationName(loc)}.`, 'info');
          }
          persistenceModule.saveState(['itinerary']);
          calendarModule.renderCalendar();
          itineraryModule.renderItinerary();
        });

        // Clear this month's itinerary.
        sharedModule.$('#btn-clear-all').addEventListener('click', () => {
          const itin = itineraryModule.currentItinerary();
          const count = Object.values(itin).reduce((a, r) => a + r.length, 0);
          if (!count) { feedbackModule.toast('This month has no itinerary.', 'warn'); return; }
          if (!window.confirm(`Clear all ${count} date ${count === 1 ? 'range' : 'ranges'} for ${state.year}-${sharedModule.pad2(state.month)}?`)) return;
          const entity = persistenceModule.ensureLocalMonthDraft(monthlyModule.monthKey());
          entity.itinerary = {};
          persistenceModule.saveState(['itinerary']);
          calendarModule.renderCalendar();
          itineraryModule.renderItinerary();
          feedbackModule.toast('This month’s itinerary was cleared.', 'success');
        });

        window.addEventListener('resize', () => {
          analysisModule.resizeAnalysisChart();
        });
        sharedModule.$('#btn-network-retry').addEventListener('click', () => networkModule.runNetworkCheck(true));

        // Annual budgets have their own year and rates. Amounts use the shared write queue.
        sharedModule.$('#annual-year').addEventListener('change', async (ev) => {
          state.annualYear = Number(ev.target.value);
          state.annualRatesData = null;
          state.annualRatesYear = null;
          annualModule.renderAnnualBudget();
          const year = state.annualYear;
          await annualModule.loadAnnualRates();
          if (state.annualYear === year) await annualModule.calculateAnnualBudget({ automatic: true });
        });
        sharedModule.$('#btn-calculate-annual').addEventListener('click', annualModule.calculateAnnualBudget);
        sharedModule.$('#annual-budget-rows').addEventListener('input', (ev) => {
          const input = ev.target.closest('input[data-annual-currency]');
          if (!input) return;
          const amount = Number(input.value);
          if (!Number.isFinite(amount) || amount < 0) {
            input.classList.add('invalid');
            return;
          }
          input.classList.remove('invalid');
          annualModule.annualBudgetAmounts()[input.dataset.annualCurrency] = amount;
          annualModule.invalidateAnnualResult();
          persistenceModule.persist('debounce', 'annual');
        });

        const analysisToolbar = sharedModule.$('.analysis-toolbar');
        if (analysisToolbar) {
          analysisToolbar.addEventListener('change', (ev) => {
            if (ev.target.closest('.tag-check')) analysisModule.renderAnalysis();
          });
          analysisToolbar.addEventListener('click', (ev) => {
            const option = ev.target.closest('[data-action="select-analysis-range"]');
            if (option) {
              analysisModule.selectAnalysisRange(option.dataset.rangeKind, option.dataset.month);
            }
          });
          analysisToolbar.addEventListener('keydown', (ev) => {
            analysisModule.handleAnalysisRangeKeydown(ev);
          });
          sharedModule.$$('details[data-analysis-range]').forEach((details) => {
            details.addEventListener('toggle', () => {
              analysisModule.handleAnalysisRangeToggle(details);
            });
          });
        }

        // Asset baselines and entries use the shared write queue. Trailing one-year rates are read-only.
        const assetsPanel = sharedModule.$('#tab-assets');
        if (assetsPanel) {
          assetsPanel.addEventListener('click', (ev) => {
            const refreshRates = ev.target.closest('#btn-refresh-asset-rates');
            if (refreshRates) { void assetsModule.loadRates(true); return; }
            const add = ev.target.closest('button[data-action="add-asset"]');
            if (add) { assetsModule.addItem(add.dataset.assetKind); return; }
            const remove = ev.target.closest('button[data-action="delete-asset"]');
            const row = remove && remove.closest('.asset-row');
            if (row) assetsModule.deleteItem(row.dataset.assetId);
          });
          assetsPanel.addEventListener('change', (ev) => {
            const setting = ev.target.closest('[data-asset-base-currency]');
            if (setting) { assetsModule.updateSetting(setting); return; }
            const field = ev.target.closest('[data-asset-field]');
            if (field) assetsModule.updateField(field);
          });
        }

        // Data Management dialog
        sharedModule.$('#btn-data-manager').addEventListener('click', dataModule.openDataManager);
        sharedModule.$('#btn-data-close').addEventListener('click', dataModule.closeDataManager);
        sharedModule.$('#btn-data-close2').addEventListener('click', dataModule.closeDataManager);
        sharedModule.$('#data-modal').addEventListener('click', (ev) => {
          if (ev.target === ev.currentTarget) dataModule.closeDataManager(); // Close on backdrop click
        });
        sharedModule.$('#data-modal-list').addEventListener('click', (ev) => {
          const btn = ev.target.closest('button[data-action="del-month"]');
          if (btn && btn.dataset.month) {
            dataModule.deleteMonthData(btn.dataset.month);
            return;
          }
          const restore = ev.target.closest('button[data-action="restore-backup"]');
          if (restore && restore.dataset.backupId) dataModule.restoreBackup(restore.dataset.backupId);
        });
        sharedModule.$('#btn-data-clear-all').addEventListener('click', dataModule.clearAllData);
        sharedModule.$('#btn-data-upload').addEventListener('click', dataModule.uploadAllData);
      }

      /* --------------------------------------------------------------------------
       * Startup
       * ------------------------------------------------------------------------ */
      async function init(options = {}) {
        feedbackModule.setLoading(false);
        feedbackModule.setElVisible(sharedModule.$('#data-modal'), false);
        feedbackModule.setElVisible(sharedModule.$('#add-std-modal'), false);
        feedbackModule.setElVisible(sharedModule.$('#defaults-modal'), false);
        service.bindEvents();
        // Check the Yahoo Finance connection without blocking startup.
        networkModule.runNetworkCheck();
        try {
          state.meta = await apiModule.api('/api/meta', { timeout: 30000 });
        } catch (err) {
          feedbackModule.toast(`Could not connect to the server. ${err.message}`, 'error');
          sharedModule.$('#month-label').textContent = 'Connection failed';
          return;
        }

        standardsModule.resetStandardsToDefault();
        state.customLocations = [];
        state.customCurrencies = {};
        state.editingDefaults = false;
        state.defaultsDraft = null;
        standardsEditorModule.syncStandardsModeUI();
        const now = new Date();
        state.year = now.getFullYear();
        state.month = now.getMonth() + 1;

        let monthBundle = null;
        let globalDocument = null;
        try {
          [monthBundle, globalDocument] = await Promise.all([
            apiModule.api('/api/months', { timeout: 15000 }),
            apiModule.api('/api/global', { timeout: 15000 }),
          ]);
        } catch (err) {
          persistenceModule.runtime.serverStateReady = false;
          console.warn('Could not read v2 records. Falling back to the browser cache.', err);
          feedbackModule.toast(`Could not load saved data. The browser copy is open. Saving will resume when the server is available. ${err.message}`, 'error');
        }
        let selectedMonth = null;
        if (monthBundle && globalDocument) {
          selectedMonth = persistenceModule.applyServerData(monthBundle, globalDocument);
          const damagedMonths = Object.entries(monthBundle.errors || {});
          if (damagedMonths.length) {
            feedbackModule.toast(
              `Damaged month files were skipped (${damagedMonths.length}). Check backups/ for a restorable snapshot.`,
              'error',
            );
          }
          for (const draft of await persistenceModule.recoveryDrafts()) {
            const scope = persistenceModule.recoveryDescription(draft.bundle);
            const time = draft.bundle.updatedAt ? new Date(draft.bundle.updatedAt).toLocaleString('en-US') : '';
            if (!window.confirm(`Found an unsynced draft${time ? ' from ' + time : ''}` + '\n' + scope
                + '\nRestore these edits to the server? Cancel keeps the draft and opens the server version.')) continue;
            if (persistenceModule.applyLocalRecovery(draft.bundle)
                && !(await persistenceModule.persist('now'))) break;
            await persistenceModule.retireRecoveryDraft(draft);
          }
          persistenceModule.writeLocalCache(persistenceModule.snapshotBundle());
        } else {
          persistenceModule.runtime.serverStateReady = false;
          selectedMonth = persistenceModule.applyOfflineBundle(persistenceModule.readLocalBundle());
        }
        if (selectedMonth && /^\d{4}-\d{2}$/.test(selectedMonth)) {
          const [selectedYear, selectedNumber] = selectedMonth.split('-').map(Number);
          if (selectedYear >= 2000 && selectedYear <= 2100 && selectedNumber >= 1 && selectedNumber <= 12) {
            state.year = selectedYear;
            state.month = selectedNumber;
          }
        }
        state.annualYear = new Date().getFullYear();

        monthlyModule.applyMonthOptions(monthlyModule.monthKey());
        monthlyModule.syncOptionsUI();
        const restoredOverrides = standardsModule.loadOverrides();
        subscriptionsModule.syncCurrentMonth();
        state.calcResult = resultsModule.loadResultForMonth(monthlyModule.monthKey());

        standardsViewModule.renderStandards();
        subscriptionsModule.render();
        assetsModule.render();
        calendarModule.renderLocChips();
        travelModule.renderTravelPicker();
        navigationModule.renderNavigation();
        service.renderAll();
        if (state.calcResult) resultsModule.renderResult();
        else resultsModule.clearResult();
        // Select the first location so itinerary entry can begin immediately.
        const firstLocation = locationsModule.allLocations()[0];
        if (firstLocation) calendarModule.selectLocation(firstLocation.key);

        // Show a message when the selected month has saved data.
        const itin = itineraryModule.currentItinerary();
        const hasItinerary = Object.values(itin).some((ranges) => ranges.length > 0);
        if (restoredOverrides || hasItinerary || state.calcResult) {
          feedbackModule.toast(
            `Loaded saved data for ${state.year}-${sharedModule.pad2(state.month)}.`,
            'info'
          );
        }
        if (Array.isArray(state.meta.warnings) && state.meta.warnings.length) {
          feedbackModule.toast(state.meta.warnings[0], 'error');
        }

        if (!options.skipAutomaticUpdates) {
          // Refresh both budgets at startup. Skip the monthly calculation when there is no itinerary.
          // Automatic updates leave the active tab in place. Manual updates remain available.
          annualModule.renderAnnualBudget();
          await annualModule.loadAnnualRates();
          await annualModule.calculateAnnualBudget({ automatic: true });
          await monthlyModule.calculate({ automatic: true });
        }
      }

      Object.assign(service, {
        switchTab,
        renderAll,
        bindEvents,
        init,
      });

      return service;
    },
  });
})(window.BudgetModules || (window.BudgetModules = Object.create(null)));
