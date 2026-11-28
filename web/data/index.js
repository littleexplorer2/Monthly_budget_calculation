/* Data management, explicit deletion and clearing, and user-initiated uploads. */
(function register(registry) {
  'use strict';
  registry.data = Object.freeze({
    dependencies: Object.freeze(["analysis","annual","assets","http","calendar","feedback","itinerary","monthly","persistence","results","shared","standards","standardsView","state","subscriptions","travel"]),
    create({ analysis: analysisModule, annual: annualModule, assets: assetsModule, http: apiModule, calendar: calendarModule, feedback: feedbackModule, itinerary: itineraryModule, monthly: monthlyModule, persistence: persistenceModule, results: resultsModule, shared: sharedModule, standards: standardsModule, standardsView: standardsViewModule, state: stateModule, subscriptions: subscriptionsModule, travel: travelModule }, service = {}) {
      const { state } = stateModule;
      let currentBackupToken = null;

      function hasItineraryMonth(month) {
        const entity = state.monthsByKey[month];
        return !!(entity && entity.itinerary
          && Object.values(entity.itinerary).some((ranges) => Array.isArray(ranges) && ranges.length));
      }

      async function openDataManager() {
        feedbackModule.setElVisible(sharedModule.$('#data-modal'), true);
        const listBox = sharedModule.$('#data-modal-list');
        if (listBox) listBox.innerHTML = '<p class="empty">Loading saved data…</p>';
        const months = new Set(Object.keys(state.monthsByKey || {}));
        let rateMonths = [];
        let backups = [];
        let backupRetention = null;
        try {
          const data = await apiModule.api('/api/data/rates', { timeout: 10000 });
          rateMonths = (data && data.months) || [];
          rateMonths.forEach((month) => months.add(month));
        } catch (_) { /* Show in-memory records if the server is unreachable */ }
        try {
          const catalog = await apiModule.api('/api/backups', { timeout: 10000 });
          backups = Array.isArray(catalog && catalog.backups) ? catalog.backups : [];
          backupRetention = catalog && catalog.retention || null;
          currentBackupToken = catalog && catalog.currentToken || null;
        } catch (_) {
          currentBackupToken = null;
        }

        const annualYears = Array.from(new Set([
          ...Object.keys(state.annualBudgetsByYear || {}),
          ...Object.keys(state.annualResultsByYear || {}),
        ])).sort();
        const assetPortfolio = state.assetPortfoliosById && state.assetPortfoliosById.current;
        const list = Array.from(months).sort();
        if (!listBox) return;
        if (!list.length && !annualYears.length && !assetPortfolio && !backups.length) {
          listBox.innerHTML = '<p class="empty">No saved data</p>';
          return;
        }
        const retentionNote = backupRetention && backupRetention.cleanupPending
          ? '<p class="footnote is-warning">The latest complete backup was kept. Review the older, damaged, or unknown backups below for cleanup status.</p>'
          : (backups.length ? '<p class="footnote">After a successful operation, only the latest complete backup is kept automatically.</p>' : '');
        const backupHtml = `<div class="data-section-title">Latest Complete Backup</div>${retentionNote}${backups.length
          ? backups.map((backup) => {
            const created = backup.createdAt ? String(backup.createdAt).replace('T', ' ') : 'Unknown date';
            const summary = backup.restorable
              ? `${backup.monthCount || 0} ${(backup.monthCount || 0) === 1 ? 'month' : 'months'} · ${backup.reason || 'No reason given'} · Verified on restore`
              : (backup.kind === 'legacy-v1'
                ? `Legacy v1 · Manual rollback only · ${backup.reason || 'No reason given'}`
                : `Cannot restore · ${backup.error || 'Damaged manifest or unknown storage format'}`);
            const action = backup.restorable
              ? `<button class="link" data-action="restore-backup" data-backup-id="${sharedModule.esc(backup.id)}">Restore Backup</button>`
              : '';
            return `<div class="data-row data-backup-row" data-backup-id="${sharedModule.esc(backup.id)}">
              <span class="data-month">${sharedModule.esc(created)}</span>
              <span class="data-tags"><i class="tag">${sharedModule.esc(summary)}</i></span>
              ${action}
            </div>`;
          }).join('')
          : '<p class="empty data-backup-empty">No backups available</p>'}`;
        const assetCount = assetPortfolio && Array.isArray(assetPortfolio.items) ? assetPortfolio.items.length : 0;
        const assetHtml = assetPortfolio ? `<div class="data-row" data-portfolio="current">
          <span class="data-month">Assets</span>
          <span class="data-tags"><i class="tag">${assetCount} ${assetCount === 1 ? 'asset' : 'assets'}</i><i class="tag">Asset baseline</i></span>
          <span class="data-mark">Current assets</span>
        </div>` : '';
        const annualHtml = annualYears.map((year) => {
          const tags = [];
          if (state.annualBudgetsByYear[year]) tags.push('Annual amounts');
          if (state.annualResultsByYear[year]) tags.push(state.annualResultsByYear[year].stale ? 'Annual result needs recalculation' : 'Annual result');
          return `<div class="data-row" data-year="${sharedModule.esc(year)}">
            <span class="data-month">${sharedModule.esc(year)}</span>
            <span class="data-tags">${tags.map((tag) => `<i class="tag">${sharedModule.esc(tag)}</i>`).join('')}</span>
            <span class="data-mark">Annual Budget</span>
          </div>`;
        }).join('');
        const monthlyHtml = list.map((month) => {
          const entity = state.monthsByKey[month];
          const tags = [];
          if (service.hasItineraryMonth(month)) tags.push('Itinerary');
          if (entity) tags.push('Options', 'Saved standards');
          if (entity && entity.result) tags.push(entity.result.stale ? 'Result needs recalculation' : 'Budget result');
          if (entity && entity.subscriptions && entity.subscriptions.items.length) tags.push('Subscriptions');
          if (rateMonths.includes(month)) tags.push('Exchange rates');
          const current = month === monthlyModule.monthKey() ? '<span class="data-mark">(Current month)</span>' : '';
          const remove = entity
            ? `<button class="link danger" data-action="del-month" data-month="${sharedModule.esc(month)}">Delete Month</button>`
            : '';
          return `<div class="data-row" data-month="${sharedModule.esc(month)}">
            <span class="data-month">${sharedModule.esc(month)}</span>
            <span class="data-tags">${tags.map((tag) => `<i class="tag">${sharedModule.esc(tag)}</i>`).join('')}</span>
            ${current}${remove}
          </div>`;
        }).join('');
        const currentHtml = assetHtml + annualHtml + monthlyHtml;
        listBox.innerHTML = `${currentHtml ? '<div class="data-section-title">Current Saved Data</div>' + currentHtml : ''}${backupHtml}`;
      }

      function closeDataManager() {
        feedbackModule.setElVisible(sharedModule.$('#data-modal'), false);
      }

      async function uploadAllData() {
        if (!window.confirm('Save and upload your current budget data?\n\nThis uploads global.json, months/*.json, and defaults.json. Exchange rate caches and local migration archives are excluded.')) return;
        const button = sharedModule.$('#btn-data-upload');
        const status = sharedModule.$('#data-upload-status');
        if (button) button.disabled = true;
        feedbackModule.setLoading(true, 'Saving and uploading budget data…');
        try {
          if (!(await persistenceModule.persist('now'))) throw new Error('The app could not confirm that the local data was saved.');
          if (status) status.textContent = 'Local data saved. Committing and pushing…';
          const result = await apiModule.api('/api/data/upload', {
            method: 'POST', body: { user_confirmed: true }, timeout: 180000,
          });
          const message = `${result.message} (${result.remote}/${result.branch}, ${result.commit})`;
          if (status) status.textContent = message;
          feedbackModule.toast(message, 'success');
        } catch (err) {
          const message = `Upload failed. ${err.message}`;
          if (status) status.textContent = message;
          feedbackModule.toast(message, 'error');
        } finally {
          feedbackModule.setLoading(false);
          if (button) button.disabled = false;
        }
      }

      async function restoreBackup(backupId) {
        if (!currentBackupToken) {
          feedbackModule.toast('Could not verify the current data version. Reopen Data Management and try again.', 'error');
          return;
        }
        if (!window.confirm(
          'Replace all current months, annual budgets, assets, and default settings with this backup?\n\n'
          + 'This first backs up your current saved data, discards unsaved edits, and reloads the page after restoring.',
        )) return;
        feedbackModule.setLoading(true, 'Verifying and restoring the backup…');
        try {
          const result = await apiModule.api('/api/backups/restore', {
            method: 'POST',
            body: {
              backup_id: backupId,
              base_token: currentBackupToken,
              user_confirmed: true,
            },
            timeout: 30000,
          });
          feedbackModule.toast(`Restored ${result.months || 0} ${(result.months || 0) === 1 ? 'month' : 'months'}. Reloading…`, 'success');
          window.location.reload();
        } catch (err) {
          feedbackModule.toast(`Restore failed. Your saved data is still available. ${err.message}`, 'error');
          await service.openDataManager();
        } finally {
          feedbackModule.setLoading(false);
        }
      }

      function resetCurrentMonthView() {
        monthlyModule.applyMonthOptions(monthlyModule.monthKey());
        monthlyModule.syncOptionsUI();
        standardsModule.resetStandardsToDefault();
        state.customLocations = [];
        state.customCurrencies = {};
        subscriptionsModule.syncCurrentMonth();
        state.calcResult = resultsModule.loadResultForMonth(monthlyModule.monthKey());
        standardsViewModule.renderStandards();
        subscriptionsModule.render();
        calendarModule.renderLocChips();
        travelModule.renderTravelPicker();
        if (state.calcResult) resultsModule.renderResult(); else resultsModule.clearResult();
        calendarModule.renderCalendar();
        itineraryModule.renderItinerary();
      }

      async function deleteMonthData(month) {
        if (!state.monthsByKey[month]) return;
        if (!window.confirm(`Delete all saved data for ${month}? The server checks for concurrent edits before deleting.`)) return;
        try {
          await persistenceModule.deleteMonth(month);
        } catch (err) {
          feedbackModule.toast(`Could not delete ${month}. ${err.message}`, 'error');
          return;
        }
        let ratesDeleted = true;
        try {
          await apiModule.api('/api/data/rates/delete', {
            method: 'POST', body: { months: [month] }, timeout: 10000,
          });
        } catch (_) { ratesDeleted = false; }
        if (month === monthlyModule.monthKey()) service.resetCurrentMonthView();
        await service.openDataManager();
        feedbackModule.toast(
          ratesDeleted ? `Deleted saved data for ${month}.` : `Deleted ${month}. The exchange rate cache could not be cleared.`,
          ratesDeleted ? 'success' : 'warn',
        );
      }

      async function clearAllData() {
        if (!window.confirm('Clear all saved data? The server first creates a backup, then removes all months, annual budgets, and assets in a single operation.')) return;
        try {
          clearTimeout(persistenceModule.runtime.persistTimer);
          await persistenceModule.clearAll();
        } catch (err) {
          feedbackModule.toast(`Could not clear saved data. ${err.message}`, 'error');
          return;
        }
        let ratesError = null;
        try {
          const data = await apiModule.api('/api/data/rates', { timeout: 10000 });
          const months = (data && data.months) || [];
          if (months.length) await apiModule.api('/api/data/rates/delete', {
            method: 'POST', body: { months }, timeout: 15000,
          });
        } catch (err) { ratesError = err; }
        service.resetCurrentMonthView();
        assetsModule.render();
        annualModule.renderAnnualBudget();
        analysisModule.renderAnalysis();
        service.closeDataManager();
        feedbackModule.toast(
          ratesError ? `Saved data cleared. The exchange rate cache could not be cleared. ${ratesError.message}` : 'Backed up and cleared all saved data.',
          ratesError ? 'warn' : 'success',
        );
      }

      Object.assign(service, {
        hasItineraryMonth,
        openDataManager,
        closeDataManager,
        uploadAllData,
        restoreBackup,
        resetCurrentMonthView,
        deleteMonthData,
        clearAllData,
      });
      return service;
    },
  });
})(window.BudgetModules || (window.BudgetModules = Object.create(null)));
