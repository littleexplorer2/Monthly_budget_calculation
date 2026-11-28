/* Budget standards tables and confirmation states.
 * Cross-module calls are injected by web/js/app.js. Each module exports its own interface.
 */
(function register(registry) {
  'use strict';
  registry.standardsView = Object.freeze({
    dependencies: Object.freeze(["locations","monthly","shared","standards","standardsEditor","state","travel"]),
    create({ locations: locationsModule, monthly: monthlyModule, shared: sharedModule, standards: standardsModule, standardsEditor: standardsEditorModule, state: stateModule, travel: travelModule }, service = {}) {
      const { state } = stateModule;

      /* --------------------------------------------------------------------------
       * Budget standards editors
       * - Monthly Budget Standards (#tab-standards, top three tables) edits state.standards.
       *     The differences are saved as monthly overrides.
       * - The default standards dialog (.defaults-editor) edits state.defaultsDraft.
       *     Save Defaults writes the draft to data/defaults.json.
       * The editors are independent. Saving defaults preserves monthly amounts.
       * ------------------------------------------------------------------------ */
      function rowInputHtml(cat, loc, curr, field, value) {
        return `<input type="number" min="0" step="0.01" inputmode="decimal"
          data-cat="${sharedModule.esc(cat)}" data-loc="${sharedModule.esc(loc)}" data-curr="${sharedModule.esc(curr)}" data-field="${sharedModule.esc(field || '')}"
          value="${Number(value)}">`;
      }

      function delCustomBtnHtml(loc) {
        return `<button type="button" class="link danger" data-action="del-custom" data-loc="${sharedModule.esc(loc)}">Delete</button>`;
      }

      /** Travel budget section shared by both editors.
       *  - Without locs, show the selected travel locations in Monthly Budget Standards.
       *  - With locs, show the supplied locations. The default standards dialog provides all locations or the current month's subset.
       *  Filter customs from the month or draft using the supplied list or current selection. */
      function renderTravelStandardsBlocks({
        values, chipFor, customs, locs, emptyText, ruleText, showRule = true,
      }) {
        const all = Object.keys(values.travel || {});
        const explicit = Array.isArray(locs);
        const wanted = explicit ? locs.filter((loc) => all.includes(loc)) : all.filter(travelModule.isTravelLocationSelected);
        let rows = '';
        for (const loc of wanted) {
          const curr = service.findStdCurrency(values.travel[loc], loc);
          const sub = values.travel[loc][curr] || { daily: 0, once: 0 };
          rows += sharedModule.budgetRowHtml({
            color: locationsModule.locColor(loc),
            letter: sharedModule.catLetter(locationsModule.displayLocationName(loc)),
            title: sharedModule.esc(locationsModule.displayLocationName(loc)),
            sub: `${sharedModule.esc(curr)} · Daily / One-time`,
            chip: chipFor('travel', loc, curr, 'daily') + chipFor('travel', loc, curr, 'once'),
            inputs: `<label class="amt-lab">Daily ${service.rowInputHtml('travel', loc, curr, 'daily', sub.daily)}</label>
              <label class="amt-lab">One-time ${service.rowInputHtml('travel', loc, curr, 'once', sub.once)}</label>`,
          });
        }
        for (const c of (customs || []).filter((x) => x.category === 'travel')) {
          if (explicit ? !locs.includes(c.key) : !travelModule.isTravelLocationSelected(c.key)) continue;
          const sub = ((values.travel[c.key] || {})[c.currency]);
          if (!sub) continue;
          const displayName = locationsModule.displayLocationName(c.key, c.name);
          rows += sharedModule.budgetRowHtml({
            color: locationsModule.locColor(c.key),
            letter: sharedModule.catLetter(displayName),
            title: `${sharedModule.esc(displayName)} <span class="muted">Custom</span>`,
            sub: `${sharedModule.esc(c.currency)} · Daily / One-time`,
            inputs: `<label class="amt-lab">Daily ${service.rowInputHtml('travel', c.key, c.currency, 'daily', sub.daily)}</label>
              <label class="amt-lab">One-time ${service.rowInputHtml('travel', c.key, c.currency, 'once', sub.once)}</label>`
              + service.delCustomBtnHtml(c.key),
          });
        }
        if (!rows) rows = `<p class="empty">${sharedModule.esc(emptyText || 'Choose the travel locations to include.')}</p>`;
        return `<div class="sheet-head"><h2>Travel Budget</h2>
            <button type="button" class="text-btn" data-action="add-std" data-cat="travel">＋ Add Travel Location</button></div>
          ${showRule ? `<p class="sheet-rule">${sharedModule.esc(ruleText || 'Daily amounts use the rate for each travel day. One-time amounts use the monthly average rate. Only selected places appear.')}</p>` : ''}
          <div class="row-list" data-table="travel">${rows}</div>`;
      }

      /** Render the fixed monthly tables and travel section. */
      function renderMonthStandardsPanel() {
        const defs = state.meta.default_standards;
        const values = state.standards;
        standardsModule.ensureExtraStandards();
        const extraColor = { CNY: '#00805f', USD: '#265fce', HKD: '#b45309' };

        let html = '';
        for (const loc of Object.keys(state.monthStandardsSnapshot ? values.variable : defs.variable)) {
          const curr = service.findStdCurrency(values.variable[loc], loc);
          html += sharedModule.budgetRowHtml({
            color: locationsModule.locColor(loc),
            letter: sharedModule.catLetter(locationsModule.displayLocationName(loc)),
            title: sharedModule.esc(locationsModule.displayLocationName(loc)),
            sub: `${sharedModule.esc(curr)} · Daily`,
            chip: standardsEditorModule.monthDiffChip('variable', loc, curr, ''),
            inputs: service.rowInputHtml('variable', loc, curr, '', values.variable[loc][curr]),
          });
        }
        const customsVar = state.monthStandardsSnapshot
          ? []
          : locationsModule.activeCustomLocations().filter((c) => c.category === 'variable');
        for (const c of customsVar) {
          const val = ((values.variable[c.key] || {})[c.currency]);
          if (val == null) continue;
          const displayName = locationsModule.displayLocationName(c.key, c.name);
          html += sharedModule.budgetRowHtml({
            color: locationsModule.locColor(c.key),
            letter: sharedModule.catLetter(displayName),
            title: `${sharedModule.esc(displayName)} <span class="muted">Custom</span>`,
            sub: `${sharedModule.esc(c.currency)} · Daily`,
            inputs: service.rowInputHtml('variable', c.key, c.currency, '', val) + service.delCustomBtnHtml(c.key),
          });
        }
        sharedModule.$('#variable-standards-table').innerHTML = html || '<p class="empty">No residence locations yet.</p>';

        html = '';
        const activeRegion = state.region === 'Overseas' ? 'Overseas' : 'Mainland';
        const derivedFixed = (values.fixed && values.fixed[activeRegion]) || {};
        for (const curr of sharedModule.EXTRA_CURRENCIES) {
          html += sharedModule.budgetRowHtml({
            color: extraColor[curr] || '#6d28d9',
            letter: curr.slice(0, 1),
            title: `${sharedModule.esc(curr)} (${sharedModule.esc(locationsModule.currencyName(curr))})`,
            sub: 'Monthly total of selected subscriptions',
            chip: '<span class="chip-diff chip-linked">Subscription Total</span>',
            inputs: `<strong class="linked-fixed-amount">${sharedModule.fmtMoney(derivedFixed[curr] || 0)} ${sharedModule.esc(curr)}</strong>`,
          });
        }
        sharedModule.$('#fixed-standards-table').innerHTML = html;

        service.renderTravelStandardsBlock();
      }

      /** Add or remove the monthly travel section when Include travel changes. */
      function renderTravelStandardsBlock() {
        const host = sharedModule.$('#travel-standards-host');
        if (!host) return;
        if (!state.includeTravel || !state.meta) {
          host.innerHTML = '';
          return;
        }
        const body = service.renderTravelStandardsBlocks({
          values: state.standards,
          chipFor: standardsEditorModule.monthDiffChip,
          customs: state.monthStandardsSnapshot ? [] : locationsModule.activeCustomLocations(),
        });
        host.innerHTML = `<article class="sheet" id="card-travel-standards">${body}</article>`;
      }

      /** Render the default standards editor and clear it when closed. */
      function renderDefaultsPanel() {
        const host = sharedModule.$('.defaults-editor');
        if (!host) return;
        if (!state.editingDefaults || !state.defaultsDraft) {
          host.innerHTML = '';
          return;
        }
        const values = state.defaultsDraft.standards;
        const scope = service.defaultsScope();

        let html = '';
        for (const loc of Object.keys(values.variable || {})) {
          const curr = service.findStdCurrency(values.variable[loc], loc);
          html += sharedModule.budgetRowHtml({
            color: locationsModule.locColor(loc),
            letter: sharedModule.catLetter(locationsModule.displayLocationName(loc)),
            title: sharedModule.esc(locationsModule.displayLocationName(loc)),
            sub: `${sharedModule.esc(curr)} · Daily`,
            chip: standardsEditorModule.defaultsDiffChip('variable', loc, curr, ''),
            inputs: service.rowInputHtml('variable', loc, curr, '', values.variable[loc][curr]),
          });
        }
        const budgetBlocks = [];
        budgetBlocks.push(`<div class="row-list" data-table="variable">${html || '<p class="empty">No residence locations yet.</p>'}</div>`);

        // The default standards dialog always includes the travel budget section.
        // With Show All Travel Budgets off, list travel locations in the current itinerary.
        budgetBlocks.push(`<div class="defaults-travel-block">${service.renderTravelStandardsBlocks({
          values,
          chipFor: standardsEditorModule.defaultsDiffChip,
          customs: [],
          locs: scope.travelLocs,
          emptyText: state.defaultsShowAll
            ? 'No travel locations yet.'
            : 'This month\'s itinerary has no travel locations. Select Show All Travel Budgets to see every location.',
          showRule: false,
        })}</div>`);
        host.innerHTML = `<section class="defaults-section defaults-budget-section">
          <div class="defaults-section-head">
            <div><span class="eyebrow">01 · DAILY & TRAVEL</span><h2>Daily and Travel Budget Standards</h2></div>
            <button type="button" class="text-btn" data-action="add-std" data-cat="variable">＋ Add Residence</button>
          </div>
          <div class="defaults-section-body">${budgetBlocks.join('')}</div>
        </section>${standardsEditorModule.defaultSubscriptionsHtml()}`;
      }

      /** Travel locations with standards, in their itinerary order for this month. */
      function monthItineraryTravelLocations(values) {
        const entity = state.monthsByKey && state.monthsByKey[monthlyModule.monthKey()];
        const map = (entity && entity.itinerary) || {};
        const known = new Set(Object.keys((values && values.travel) || {}));
        const out = [];
        for (const key of Object.keys(map)) {
          if (!known.has(key)) continue;
          if (!Array.isArray(map[key]) || !map[key].length) continue;
          out.push(key);
        }
        return out;
      }

      /** Display filter for the default standards dialog. Amounts are unaffected.
       *  - Show All Travel Budgets lists every travel location when checked.
       *  - When unchecked, list travel locations in the current itinerary.
       *      Newly added locations from this month or the draft remain visible.
       *  `defaultsDraft.locations` is the full location registry, including all default travel locations.
       *  Compare it with the saved standards to identify newly added locations. */
      function defaultsScope() {
        const values = (state.defaultsDraft && state.defaultsDraft.standards) || {};
        const travel = values.travel || {};
        const savedTravel = Object.keys((((state.meta || {}).default_standards || {}).travel) || {});
        const customTravel = Object.keys(travel).filter((k) => !savedTravel.includes(k));

        const allTravel = Object.keys(travel);
        for (const k of customTravel) if (!allTravel.includes(k)) allTravel.push(k);

        if (state.defaultsShowAll) {
          return { travelLocs: allTravel };
        }

        const travelLocs = service.monthItineraryTravelLocations(values);
        for (const k of customTravel) if (!travelLocs.includes(k)) travelLocs.push(k);
        return { travelLocs };
      }

      /** Help text beside Show All Travel Budgets in the default standards dialog. */
      function updateDefaultsScopeHint() {
        const hint = sharedModule.$('#defaults-scope-hint');
        if (!hint) return;
        if (!state.editingDefaults || !state.defaultsDraft) {
          hint.textContent = '';
          return;
        }
        if (state.defaultsShowAll) {
          hint.textContent = 'Showing all daily budgets and travel locations.';
          return;
        }
        const scope = service.defaultsScope();
        const n = scope.travelLocs.length;
        hint.textContent = n
          ? `Showing all daily budgets and the ${n} travel locations in this month's itinerary.`
          : 'Showing all daily budgets. This month\'s itinerary has no travel locations.';
      }

      function renderStandards() {
        service.renderMonthStandardsPanel();
        service.renderDefaultsPanel();
        const fixedRegionLabel = sharedModule.$('#fixed-region-label');
        if (fixedRegionLabel) fixedRegionLabel.textContent = '· Monthly Subscription Totals';
        const monthLabel = sharedModule.$('#standards-month-label');
        if (monthLabel) monthLabel.textContent = `${state.year}-${sharedModule.pad2(state.month)}`;
        standardsEditorModule.syncStandardsModeUI();
      }

      /** Use the active standard's currency code or the first key if it is missing. */
      function findStdCurrency(stdHolder, loc) {
        const holder = stdHolder || {};
        const keys = Object.keys(holder);
        if (!keys.length) return locationsModule.locationCurrency(loc);
        const current = locationsModule.locationCurrency(loc);
        return holder[current] != null ? current : keys[0];
      }

      Object.assign(service, {
        rowInputHtml,
        delCustomBtnHtml,
        renderTravelStandardsBlocks,
        renderMonthStandardsPanel,
        renderTravelStandardsBlock,
        renderDefaultsPanel,
        monthItineraryTravelLocations,
        defaultsScope,
        updateDefaultsScopeHint,
        renderStandards,
        findStdCurrency,
      });

      return service;
    },
  });
})(window.BudgetModules || (window.BudgetModules = Object.create(null)));
