/* Drafts, inputs, additions, deletions, and explicit saves for budget standards.
 * Cross-module calls are injected by web/js/app.js. Each module exports its own interface.
 */
(function register(registry) {
  'use strict';
  registry.standardsEditor = Object.freeze({
    dependencies: Object.freeze(["http","calendar","feedback","locations","persistence","shared","standards","standardsView","state","subscriptions","travel"]),
    create({ http: apiModule, calendar: calendarModule, feedback: feedbackModule, locations: locationsModule, persistence: persistenceModule, shared: sharedModule, standards: standardsModule, standardsView: standardsViewModule, state: stateModule, subscriptions: subscriptionsModule, travel: travelModule }, service = {}) {
      const { state } = stateModule;

      const runtime = {
        defaultsSaveInFlight: false,
        addStdCategory: 'variable',
        addStdToDefaults: false,
      };

      /* --------------------------------------------------------------------------
       * Separate editor for default budget standards
       * - The monthly editor updates standards in the selected v2 month entity.
       * - The default standards editor updates state.defaultsDraft. Save Defaults writes it to
       *   data/defaults.json for future months. The current month's values remain in its snapshot.
       * ------------------------------------------------------------------------ */

      /** Open the default standards editor with a copy of saved defaults. Monthly additions stay in the month. */
      function beginDefaultsDraft() {
        const draft = sharedModule.deepClone(state.meta.default_standards || { variable: {}, fixed: {}, travel: {}, extra: {} });
        draft.variable = draft.variable || {};
        draft.fixed = draft.fixed || {};
        draft.travel = draft.travel || {};
        draft.extra = draft.extra || {};
        const draftLocs = sharedModule.deepClone((state.meta && state.meta.locations) || []);
        const draftLocNames = { ...((state.meta && state.meta.location_names) || {}) };
        const draftCurrNames = { ...((state.meta && state.meta.currency_names) || {}) };

        state.defaultsDraft = {
          standards: draft, locations: draftLocs,
          locationNames: draftLocNames, currencyNames: draftCurrNames,
          subscriptions: subscriptionsModule.defaultDraftItems(),
        };
      }

      /** Replace an unsaved draft with the server's saved defaults. */
      function reconstructDefaultsDraft() {
        const keepCustoms = state.customLocations;
        const keepCurrs = state.customCurrencies;
        const prevEditing = state.editingDefaults;
        state.customLocations = [];
        state.customCurrencies = {};
        state.editingDefaults = false;
        service.beginDefaultsDraft();
        state.customLocations = keepCustoms;
        state.customCurrencies = keepCurrs;
        state.editingDefaults = prevEditing;
      }

      /** Whether the open default standards editor has unsaved changes. */
      function defaultsDraftDirty() {
        if (!state.editingDefaults || !state.defaultsDraft) return false;
        return service.countDefaultsDiffs() > 0;
      }

      function countDefaultsDiffs() {
        if (!state.defaultsDraft) return 0;
        return service.countStandardsDiffs(state.defaultsDraft.standards, state.meta.default_standards)
          + subscriptionsModule.defaultDiffCount(
            state.defaultsDraft.subscriptions,
            (state.meta && state.meta.default_subscriptions) || [],
          );
      }

      /** Count differences across variable, fixed, travel, and extra standards. */
      function countStandardsDiffs(a, b) {
        const left = a || {};
        const right = b || {};
        let diffs = 0;
        const same = (x, y) => Number(x) === Number(y);
        for (const [loc, std] of Object.entries(left.variable || {})) {
          for (const [curr, val] of Object.entries(std || {})) {
            if (!right.variable || !right.variable[loc] || !same(val, right.variable[loc][curr])) diffs += 1;
          }
        }
        for (const [loc, std] of Object.entries(right.variable || {})) {
          if (!left.variable || !left.variable[loc]) diffs += 1;
        }
        for (const cat of ['fixed', 'extra']) {
          const groups = new Set([...Object.keys(left[cat] || {}), ...Object.keys(right[cat] || {})]);
          for (const g of groups) {
            const currs = new Set([
              ...Object.keys((left[cat] || {})[g] || {}),
              ...Object.keys((right[cat] || {})[g] || {}),
            ]);
            for (const curr of currs) {
              if (!same(((left[cat] || {})[g] || {})[curr], ((right[cat] || {})[g] || {})[curr])) diffs += 1;
            }
          }
        }
        for (const loc of new Set([...Object.keys(left.travel || {}), ...Object.keys(right.travel || {})])) {
          const aStd = (left.travel || {})[loc] || {};
          const bStd = (right.travel || {})[loc] || {};
          for (const curr of new Set([...Object.keys(aStd), ...Object.keys(bStd)])) {
            const aSub = aStd[curr] || {};
            const bSub = bStd[curr] || {};
            if (!same(aSub.daily, bSub.daily)) diffs += 1;
            if (!same(aSub.once, bSub.once)) diffs += 1;
          }
        }
        return diffs;
      }

      function defaultSubscriptionsHtml() {
        return subscriptionsModule.defaultsSectionHtml();
      }

      /** Build a different-from-default marker. dir selects which side the inline action applies to.
       *  The default standards editor provides Restore. Saving a draft is a separate action. */
      function diffChipHtml(cat, loc, curr, field, left, right, dir) {
        const fld = field || '';
        const a = left && right ? (fld ? (left[curr] || {})[fld] : left[curr]) : null;
        const b = left && right ? (fld ? (right[curr] || {})[fld] : right[curr]) : null;
        if (a == null || b == null || Number(a) === Number(b)) return '';
        const toDefaults = dir === 'to-defaults';
        let btn = '';
        if (toDefaults) {
          btn = `<button type="button" class="chip-diff-btn" data-action="revert-row"
               title="Restore this item to the saved default of ${Number(b)}">Restore</button>`;
        }
        const where = toDefaults ? 'Differs from saved default' : 'Differs from default';
        return `<span class="chip-diff" data-action="chip" data-cat="${sharedModule.esc(cat)}" data-loc="${sharedModule.esc(loc)}" data-curr="${sharedModule.esc(curr)}" data-field="${sharedModule.esc(fld)}">
          <span class="chip-diff-text">${where} · Default ${Number(b)}</span>${btn}</span>`;
      }

      /** Mark monthly rows that differ from the saved defaults. */
      function monthDiffChip(cat, loc, curr, field) {
        if (state.monthStandardsSnapshot) return '';
        const defs = state.meta.default_standards;
        if (cat === 'extra') return service.diffChipHtml(cat, loc, curr, field, state.standards.extra, defs.extra, 'to-month');
        const defGroup = (defs[cat] || {})[loc];
        if (!defGroup || defGroup[curr] == null) return ''; // New monthly entries already have a Custom marker.
        return service.diffChipHtml(cat, loc, curr, field, state.standards[cat][loc], defGroup, 'to-month');
      }

      /** Mark default standards rows that differ from the saved defaults. */
      function defaultsDiffChip(cat, loc, curr, field) {
        const draft = state.defaultsDraft;
        if (!draft) return '';
        const saved = state.meta.default_standards;
        if (cat === 'extra') return service.diffChipHtml(cat, loc, curr, field, draft.standards.extra, saved.extra, 'to-defaults');
        const draftGroup = (draft.standards[cat] || {})[loc];
        if (!draftGroup) return '';
        return service.diffChipHtml(cat, loc, curr, field, draftGroup, (saved[cat] || {})[loc] || {}, 'to-defaults');
      }

      /** Update the complete standards snapshot for this month. */
      function applyMonthInput(cat, loc, curr, field, value) {
        if (cat === 'extra') {
          standardsModule.ensureExtraStandards();
          state.standards.extra[curr] = value;
        } else if (field) {
          state.standards[cat][loc][curr][field] = value;
        } else {
          state.standards[cat][loc][curr] = value;
        }
        persistenceModule.saveState(['standards']);
        travelModule.renderTravelPicker();   // Refresh the travel picker when travel amounts change.
      }

      /** Edit the draft in memory. Save Defaults writes data/defaults.json. */
      function applyDefaultsInput(cat, loc, curr, field, value) {
        if (!state.defaultsDraft) return;
        const ds = state.defaultsDraft.standards;
        if (cat === 'extra') {
          if (!ds.extra) ds.extra = {};
          ds.extra[curr] = value;
        } else if (field) {
          if (!ds[cat][loc]) ds[cat][loc] = {};
          if (!ds[cat][loc][curr]) ds[cat][loc][curr] = { daily: 0, once: 0 };
          ds[cat][loc][curr][field] = value;
        } else {
          if (!ds[cat][loc]) ds[cat][loc] = {};
          ds[cat][loc][curr] = value;
        }
        service.updateDefaultsHint();
      }

      /** Refresh the row's difference marker after an input event.
       *  Replace the marker node so the input being edited stays mounted.
       *  Replacing the input would send later keystrokes to the old node and cause incorrect or lost input.
       *  Use the input that fired the event to identify its editor. */
      function refreshRowChip(cat, loc, curr, field, el) {
        const fld = field || '';
        const input = el || document.querySelector(
          `input[data-cat="${cat}"][data-loc="${loc}"][data-curr="${curr}"][data-field="${fld}"]`
        );
        if (!input || typeof input.closest !== 'function') return;
        const row = input.closest('.budget-row');
        if (!row) return;
        const inDefaults = !!input.closest('.defaults-editor');
        const html = inDefaults ? service.defaultsDiffChip(cat, loc, curr, fld) : service.monthDiffChip(cat, loc, curr, fld);
        service.updateRowChip(row, html);
      }

      /** Insert, update, or remove an inline difference marker. */
      function updateRowChip(row, html) {
        const existing = row.querySelector('.chip-diff[data-action="chip"]');
        if (!html) {
          if (existing) existing.remove();
          return;
        }
        if (existing) {
          existing.outerHTML = html;
          return;
        }
        const title = row.querySelector('.budget-row-title') || row.querySelector('.budget-row-text');
        if (title) title.insertAdjacentHTML('beforeend', html);
      }

      /** Restore a draft item to its saved default. */
      function restoreDefaultEntry(cat, loc, curr, field) {
        const draft = state.defaultsDraft;
        if (!draft) return;
        const saved = state.meta.default_standards;
        if (cat === 'extra') {
          draft.standards.extra[curr] = Number((saved.extra || {})[curr] != null ? saved.extra[curr] : 0);
        } else if (field) {
          const defSub = (((saved.travel || {})[loc] || {})[curr]) || {};
          if (!draft.standards.travel[loc]) draft.standards.travel[loc] = {};
          if (!draft.standards.travel[loc][curr]) draft.standards.travel[loc][curr] = { daily: 0, once: 0 };
          draft.standards.travel[loc][curr][field] = Number(defSub[field] != null ? defSub[field] : 0);
        } else {
          const defVal = (((saved[cat] || {})[loc] || {})[curr]);
          if (defVal == null) {
            // Remove a new item that is absent from the saved defaults.
            if (draft.standards[cat] && draft.standards[cat][loc]) {
              delete draft.standards[cat][loc][curr];
              if (!Object.keys(draft.standards[cat][loc]).length) delete draft.standards[cat][loc];
            }
          } else {
            if (!draft.standards[cat][loc]) draft.standards[cat][loc] = {};
            draft.standards[cat][loc][curr] = Number(defVal);
          }
        }
        standardsViewModule.renderStandards();
        feedbackModule.toast('Restored the saved default. The draft has unsaved changes.', 'info');
      }

      /** Open the default standards dialog with a draft based on saved defaults. */
      function openDefaultsModal() {
        state.editingDefaults = true;
        if (!state.defaultsDraft) service.beginDefaultsDraft();
        standardsViewModule.renderStandards();
        calendarModule.renderLocChips();
        travelModule.renderTravelPicker();
        const modal = sharedModule.$('#defaults-modal');
        if (modal && typeof modal.querySelector === 'function') {
          const first = modal.querySelector('.defaults-editor input[data-cat]');
          if (first && typeof first.focus === 'function') first.focus({ preventScroll: true });
        }
      }

      /** Close the default standards dialog and discard its unsaved draft. */
      function closeDefaultsModal() {
        state.editingDefaults = false;
        state.defaultsDraft = null;
        standardsViewModule.renderStandards();
        calendarModule.renderLocChips();
        travelModule.renderTravelPicker();
      }

      /** Confirm before closing a dialog with unsaved changes. */
      function requestCloseDefaultsModal() {
        if (service.defaultsDraftDirty() && !confirm('Discard unsaved changes to the default standards and close?')) return;
        service.closeDefaultsModal();
      }

      /** Update the visibility and help text of the default standards buttons. */
      function syncStandardsModeUI() {
        const open = !!state.editingDefaults;
        feedbackModule.setElVisible(sharedModule.$('#defaults-modal'), open);
        feedbackModule.setElVisible(sharedModule.$('#btn-discard-defaults'), open);
        const showAllChk = sharedModule.$('#chk-defaults-show-all');
        if (showAllChk) showAllChk.checked = !!state.defaultsShowAll;
        standardsViewModule.updateDefaultsScopeHint();
        const saveBtn = sharedModule.$('#btn-save-defaults');
        if (saveBtn) {
          saveBtn.disabled = !open || runtime.defaultsSaveInFlight;
          saveBtn.title = 'Save default budget and subscription settings to data/defaults.json for future months.';
        }
        service.updateDefaultsHint();
      }

      /** Unsaved change count in the default standards editor. */
      function updateDefaultsHint() {
        const hint = sharedModule.$('#defaults-hint');
        if (!hint) return;
        const open = !!state.editingDefaults;
        if (open) {
          const diffs = service.defaultsDraftDirty() ? service.countDefaultsDiffs() : 0;
          if (diffs > 0) {
            hint.textContent = `Unsaved changes to default standards: ${diffs}`;
            hint.classList.add('dirty');
          } else {
            hint.textContent = 'Default standards match the saved settings.';
            hint.classList.remove('dirty');
          }
          return;
        }
        if (state.meta && state.meta.defaults_customized) {
          hint.textContent = 'Default standards loaded from data/defaults.json.';
        } else {
          hint.textContent = 'Using built-in default standards.';
        }
        hint.classList.remove('dirty');
      }

      function openAddStandard(category) {
        if (category !== 'variable' && category !== 'travel') {
          feedbackModule.toast('Fixed budgets come from monthly subscription averages. Add items in Subscriptions.', 'info');
          return false;
        }
        runtime.addStdCategory = category;
        runtime.addStdToDefaults = !!state.editingDefaults && !!state.defaultsDraft;
        const form = sharedModule.$('#add-std-form');
        const title = sharedModule.$('#add-std-title');
        const note = sharedModule.$('#add-std-note');
        const scopeNote = runtime.addStdToDefaults
          ? ' (for future months after you choose Save Defaults)'
          : ' (this month only)';
        if (category === 'variable') {
          title.textContent = runtime.addStdToDefaults ? 'Add Default Residence' : 'Add Residence';
          note.textContent = `Add a residence and its daily budget in local currency${scopeNote}. Each day is converted to CNY at its daily rate.`;
          form.innerHTML = `
            <div class="af-row"><label>Location Name</label><input type="text" id="af-name" placeholder="Example: Tokyo" maxlength="20"></div>
            <div class="af-row"><label>Currency Code</label><input type="text" id="af-currency" placeholder="Example: JPY" maxlength="6" style="text-transform:uppercase"></div>
            <div class="af-row"><label>Daily Budget</label><input type="number" id="af-daily" min="0" step="0.01" placeholder="Amount in local currency"></div>
            <p class="af-hint">Use a 2–6 letter currency code such as JPY or EUR. Yahoo Finance supplies exchange rates using symbols such as JPYCNY=X.</p>`;
        } else if (category === 'travel') {
          title.textContent = runtime.addStdToDefaults ? 'Add Default Travel Location' : 'Add Travel Location';
          note.textContent = `Add a travel location with a daily amount per travel day and a one-time amount per month${scopeNote}.`;
          form.innerHTML = `
            <div class="af-row"><label>Location Name</label><input type="text" id="af-name" placeholder="Example: Paris" maxlength="20"></div>
            <div class="af-row"><label>Currency Code</label><input type="text" id="af-currency" placeholder="Example: EUR" maxlength="6" style="text-transform:uppercase"></div>
            <div class="af-row"><label>Daily Budget</label><input type="number" id="af-daily" min="0" step="0.01" placeholder="Amount in local currency"></div>
            <div class="af-row"><label>One-Time Budget</label><input type="number" id="af-once" min="0" step="0.01" placeholder="One charge per month"></div>
            <p class="af-hint">Use a 2–6 letter currency code such as EUR. Yahoo Finance supplies exchange rates using symbols such as EURCNY=X.</p>`;
        }
        feedbackModule.setElVisible(sharedModule.$('#add-std-modal'), true);
        const first = form.querySelector('input');
        if (first) first.focus();
        return true;
      }

      function closeAddStandard() {
        feedbackModule.setElVisible(sharedModule.$('#add-std-modal'), false);
      }

      function confirmAddStandard() {
        const val = (id) => (sharedModule.$(id) ? String(sharedModule.$(id).value).trim() : '');
        const name = val('#af-name');
        const currency = val('#af-currency').toUpperCase();
        const daily = Number(val('#af-daily'));
        const once = Number(val('#af-once') || 0);

        if (!name) { feedbackModule.toast('Enter a location name.', 'warn'); return; }
        if (!/^[A-Z]{2,6}$/.test(currency)) { feedbackModule.toast('Use a 2–6 letter currency code such as EUR.', 'warn'); return; }
        if (!Number.isFinite(daily) || daily < 0) { feedbackModule.toast('Enter a valid non-negative amount.', 'warn'); return; }

        if (runtime.addStdToDefaults && state.defaultsDraft) {
          // The target is set when the dialog opens so closing an editor cannot redirect the write.
          service.confirmAddDefaultStandard({ name, currency, daily, once });
          return;
        }

        if (runtime.addStdCategory === 'variable') {
          const key = service.uniqueLocationKey('var');
          state.customLocations.push({ key, name, category: 'variable', currency });
          if (!state.standards.variable[key]) state.standards.variable[key] = {};
          state.standards.variable[key][currency] = daily;
        } else if (runtime.addStdCategory === 'travel') {
          if (!Number.isFinite(once) || once < 0) { feedbackModule.toast('Enter a valid one-time budget.', 'warn'); return; }
          const key = service.uniqueLocationKey('trv');
          state.customLocations.push({ key, name, category: 'travel', currency });
          if (!state.standards.travel[key]) state.standards.travel[key] = {};
          state.standards.travel[key][currency] = { daily, once };
          // When only some locations are selected, include the new location so it appears in the travel table.
          if (state.travelSelected instanceof Set) state.travelSelected.add(key);
        }

        persistenceModule.saveState(runtime.addStdCategory === 'travel' ? ['standards', 'options'] : ['standards']);
        standardsViewModule.renderStandards();
        calendarModule.renderLocChips();
        travelModule.renderTravelPicker();
        service.closeAddStandard();
        feedbackModule.toast('Added the budget standard for this month.', 'success');
      }

      /** Generate a key that does not conflict with an existing location. */
      function uniqueLocationKey(prefix) {
        const taken = new Set(locationsModule.allLocations().map((l) => l.key));
        let key = `${prefix}_${Date.now().toString(36)}`;
        let i = 1;
        while (taken.has(key)) key = `${prefix}_${Date.now().toString(36)}_${i++}`;
        return key;
      }

      /* ---------- Adding and removing entries in the default standards draft ---------- */

      /** Add a residence or travel location to the default standards draft. */
      function confirmAddDefaultStandard({ name, currency, daily, once }) {
        const draft = state.defaultsDraft;
        const ds = draft.standards;

        if (runtime.addStdCategory === 'variable') {
          const key = service.uniqueLocationKey('var');
          draft.locations.push({ key, name, category: 'variable', currency });
          ds.variable[key] = { [currency]: daily };
          draft.locationNames[key] = name;
        } else if (runtime.addStdCategory === 'travel') {
          if (!Number.isFinite(once) || once < 0) { feedbackModule.toast('Enter a valid one-time budget.', 'warn'); return; }
          const key = service.uniqueLocationKey('trv');
          draft.locations.push({ key, name, category: 'travel', currency });
          ds.travel[key] = { [currency]: { daily, once } };
          draft.locationNames[key] = name;
        }
        standardsViewModule.renderStandards();
        calendarModule.renderLocChips();
        travelModule.renderTravelPicker();
        service.closeAddStandard();
        feedbackModule.toast('Added to the draft. Choose Save Defaults to apply it.', 'success');
      }

      /** Remove a new location or currency from the default standards draft. */
      function deleteCustomDefaultStandard(locOrCurr) {
        const draft = state.defaultsDraft;
        if (!draft) return;
        const idx = draft.locations.findIndex((c) => c.key === locOrCurr);
        if (idx < 0) return;
        const [removed] = draft.locations.splice(idx, 1);
        delete draft.standards[removed.category][removed.key];
        delete draft.locationNames[removed.key];
        standardsViewModule.renderStandards();
        calendarModule.renderLocChips();
        travelModule.renderTravelPicker();
        feedbackModule.toast('Removed from the default standards draft. The draft has unsaved changes.', 'info');
      }

      /** Remove newly added monthly standards for custom locations or fixed currencies. */
      function deleteCustomStandard(locOrCurr) {
        if (state.editingDefaults && state.defaultsDraft) {
          service.deleteCustomDefaultStandard(locOrCurr);
          return;
        }
        const customs = state.customLocations;
        const idx = customs.findIndex((c) => c.key === locOrCurr);
        if (idx < 0) return;
        const [removed] = customs.splice(idx, 1);
        delete state.standards[removed.category][removed.key];
        if (state.monthLocations) state.monthLocations = state.monthLocations.filter((loc) => loc.key !== removed.key);
        if (state.monthLocationNames) delete state.monthLocationNames[removed.key];
        const changed = ['standards'];
        if (state.travelSelected instanceof Set && state.travelSelected.delete(removed.key)) changed.push('options');
        persistenceModule.saveState(changed);
        standardsViewModule.renderStandards();
        calendarModule.renderLocChips();
        travelModule.renderTravelPicker();
        feedbackModule.toast('Deleted the standard for this month.', 'info');
      }

      function snapshotLocationNames() {
        const names = { Extra: '额外预算', ...(state.monthLocationNames || (state.meta && state.meta.location_names) || {}) };
        for (const loc of Object.keys(state.standards.variable || {})) names[loc] = locationsModule.locName(loc);
        for (const loc of Object.keys(state.standards.travel || {})) names[loc] = locationsModule.locName(loc);
        for (const c of state.customLocations || []) names[c.key] = c.name;
        return names;
      }

      function snapshotCurrencyNames() {
        const names = { ...(state.monthCurrencyNames || (state.meta && state.meta.currency_names) || {}) };
        Object.assign(names, state.customCurrencies || {});
        return names;
      }

      /** Refresh the defaults baseline and draft from the server. Monthly amounts stay in their snapshot. */
      function refreshDefaultsAfterServerChange(meta) {
        state.meta = meta;
        const wasOpen = !!state.editingDefaults;
        state.defaultsDraft = null;
        state.editingDefaults = false;
        service.beginDefaultsDraft();
        state.editingDefaults = wasOpen;
        standardsViewModule.renderStandards();
        calendarModule.renderLocChips();
        travelModule.renderTravelPicker();
      }

      /** Save the draft to data/defaults.json for future months. */
      async function saveDefaultStandardsToServer() {
        if (runtime.defaultsSaveInFlight) return;
        if (!state.editingDefaults || !state.defaultsDraft) {
          feedbackModule.toast('Open the dialog with Default Standards first.', 'warn');
          return;
        }
        const draft = state.defaultsDraft.standards;
        if (!Object.keys(draft.variable || {}).length) {
          feedbackModule.toast('Default standards need at least one residence.', 'warn');
          return;
        }
        const diffs = service.countDefaultsDiffs();
        if (!diffs) { feedbackModule.toast('There are no changes to save.', 'info'); return; }
        if (!confirm(`Save ${diffs} changes to default budget and subscription settings in data/defaults.json? `
          + 'New months will use these defaults. Saved months will keep their snapshots.')) return;
        const defaultsPayload = sharedModule.deepClone({
          base_revision: state.meta.defaults_revision,
          variable: draft.variable,
          fixed: draft.fixed,
          travel: draft.travel,
          extra: draft.extra,
          subscriptions: sharedModule.deepClone(state.defaultsDraft.subscriptions || []),
          location_names: service.snapshotDraftLocationNames(),
          currency_names: service.snapshotDraftCurrencyNames(),
        });
        runtime.defaultsSaveInFlight = true;
        service.syncStandardsModeUI();
        feedbackModule.setLoading(true, 'Saving defaults…');
        try {
          const meta = await apiModule.api('/api/defaults', {
            method: 'POST',
            body: defaultsPayload,
          });
          service.refreshDefaultsAfterServerChange(meta);
          feedbackModule.toast('Saved default budget and subscription settings for future months.', 'success');
        } catch (err) {
          let latestMeta = null;
          try { latestMeta = await apiModule.api('/api/meta', { timeout: 15000 }); }
          catch (_) { /* An uncertain response leaves the server state unknown. */ }
          if (latestMeta && latestMeta.defaults_revision !== defaultsPayload.base_revision) {
            const matchesDraft = service.countStandardsDiffs(
              draft, latestMeta.default_standards,
            ) === 0 && subscriptionsModule.defaultDiffCount(
              state.defaultsDraft.subscriptions,
              latestMeta.default_subscriptions || [],
            ) === 0;
            if (matchesDraft) {
              service.refreshDefaultsAfterServerChange(latestMeta);
              feedbackModule.toast('Verified the latest default settings are saved.', 'success');
            } else {
              // Another tab advanced the revision. Keep the local draft and refresh the baseline so
              // the next save uses the latest revision.
              state.meta = latestMeta;
              standardsViewModule.renderStandards();
              feedbackModule.toast('Another tab changed the defaults. The draft is still here. Review it and save again.', 'warn');
            }
          } else {
            feedbackModule.toast(err.message, 'error');
          }
        } finally {
          runtime.defaultsSaveInFlight = false;
          feedbackModule.setLoading(false);
          service.syncStandardsModeUI();
        }
      }

      function snapshotDraftLocationNames() {
        return { Extra: '额外预算', ...state.defaultsDraft.locationNames };
      }

      function snapshotDraftCurrencyNames() {
        return { ...state.defaultsDraft.currencyNames };
      }

      async function restoreFactoryDefaults() {
        if (!confirm('Delete data/defaults.json and restore the built-in defaults? '
          + 'The current month keeps its values. Choose Restore Defaults to apply the built-in values to it.')) return;
        feedbackModule.setLoading(true, 'Restoring factory defaults…');
        try {
          const meta = await apiModule.api('/api/defaults/reset', {
            method: 'POST',
            body: { base_revision: state.meta.defaults_revision },
          });
          service.refreshDefaultsAfterServerChange(meta);
          feedbackModule.toast('Restored factory defaults for future months.', 'info');
        } catch (err) {
          feedbackModule.toast(err.message, 'error');
        } finally {
          feedbackModule.setLoading(false);
        }
      }

      /** Explicitly restore the active defaults to this month. */
      function resetMonthToDefaults() {
        standardsModule.resetStandardsToDefault();
        subscriptionsModule.syncCurrentMonth();
        state.customLocations = [];
        state.customCurrencies = {};
        persistenceModule.saveState(['standards']);
        standardsViewModule.renderStandards();
        calendarModule.renderLocChips();
        travelModule.renderTravelPicker();
        feedbackModule.toast('Restored the current defaults for this month and removed its custom entries.', 'info');
      }

      Object.assign(service, {
        runtime,
        beginDefaultsDraft,
        reconstructDefaultsDraft,
        defaultsDraftDirty,
        countDefaultsDiffs,
        countStandardsDiffs,
        defaultSubscriptionsHtml,
        diffChipHtml,
        monthDiffChip,
        defaultsDiffChip,
        applyMonthInput,
        applyDefaultsInput,
        refreshRowChip,
        updateRowChip,
        restoreDefaultEntry,
        openDefaultsModal,
        closeDefaultsModal,
        requestCloseDefaultsModal,
        syncStandardsModeUI,
        updateDefaultsHint,
        openAddStandard,
        closeAddStandard,
        confirmAddStandard,
        uniqueLocationKey,
        confirmAddDefaultStandard,
        deleteCustomDefaultStandard,
        deleteCustomStandard,
        snapshotLocationNames,
        snapshotCurrencyNames,
        refreshDefaultsAfterServerChange,
        saveDefaultStandardsToServer,
        snapshotDraftLocationNames,
        snapshotDraftCurrencyNames,
        restoreFactoryDefaults,
        resetMonthToDefaults,
      });

      return service;
    },
  });
})(window.BudgetModules || (window.BudgetModules = Object.create(null)));
