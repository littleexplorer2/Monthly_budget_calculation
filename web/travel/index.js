/* Travel options and location selection.
 * Cross-module calls are injected by web/js/app.js. Each module exports its own interface.
 */
(function register(registry) {
  'use strict';
  registry.travel = Object.freeze({
    dependencies: Object.freeze(["calendar","locations","persistence","shared","standardsView","state"]),
    create({ calendar: calendarModule, locations: locationsModule, persistence: persistenceModule, shared: sharedModule, standardsView: standardsViewModule, state: stateModule }, service = {}) {
      const { state } = stateModule;

      /* --------------------------------------------------------------------------
       * Travel toggle and location selection for the current calculation.
       * With includeTravel=false, omit travel. With includeTravel=true, travelSelected=null means all locations.
       * A set of keys selects specific travel locations.
       * ------------------------------------------------------------------------ */
      function travelLocations() {
        const defs = state.monthStandardsSnapshot ? state.standards : state.meta.default_standards;
        const keys = new Set([
          ...Object.keys(defs.travel),
          ...locationsModule.activeCustomLocations().filter((c) => c.category === 'travel').map((c) => c.key),
        ]);
        return Array.from(keys);
      }

      /** Whether this travel location is included in the calculation. Turning off Include travel returns false. */
      function isTravelLocationSelected(loc) {
        if (!state.includeTravel) return false;
        if (state.travelSelected === null) return true;
        return state.travelSelected.has(loc);
      }

      function renderTravelPicker() {
        const wrap = sharedModule.$('#travel-picker-wrap');
        const btn = sharedModule.$('#travel-picker-btn');
        const list = sharedModule.$('#tp-list');
        if (!wrap || !btn || !list) return;
        if (!state.includeTravel) return;

        const locs = service.travelLocations();
        const sel = state.travelSelected;
        const count = sel === null ? locs.length : locs.filter((k) => sel.has(k)).length;
        if (!locs.length) {
          btn.textContent = 'Travel: none';
        } else if (sel === null || count === locs.length) {
          btn.textContent = `Travel: all (${locs.length}) ▾`;
        } else if (count === 0) {
          btn.textContent = 'Travel: none ▾';
        } else {
          btn.textContent = `Travel: ${count}/${locs.length} ▾`;
        }

        list.innerHTML = locs.map((k) => {
          const sub = state.standards.travel[k];
          const curr = locationsModule.locationCurrency(k);
          const amt = sub && sub[curr]
            ? `Daily ${sub[curr].daily} · Once ${sub[curr].once} ${curr}`
            : curr;
          const checked = sel === null || sel.has(k);
          return `<label class="tp-item"><input type="checkbox" data-tp-loc="${sharedModule.esc(k)}" ${checked ? 'checked' : ''}>
            <span>${sharedModule.esc(locationsModule.displayLocationName(k))}</span><span class="tp-amt">${sharedModule.esc(amt)}</span></label>`;
        }).join('');
      }

      function toggleTravelLocation(key, on) {
        if (state.travelSelected === null) {
          state.travelSelected = new Set(service.travelLocations());
        }
        if (on) state.travelSelected.add(key);
        else state.travelSelected.delete(key);
        persistenceModule.saveState(['options'], true);
        service.renderTravelPicker();
        standardsViewModule.renderStandards();
        calendarModule.renderLocChips();
      }

      function selectAllTravel(on) {
        state.travelSelected = on ? null : new Set();
        persistenceModule.saveState(['options'], true);
        service.renderTravelPicker();
        standardsViewModule.renderStandards();
        calendarModule.renderLocChips();
      }

      function toggleTravelPicker(show) {
        const menu = sharedModule.$('#travel-picker-menu');
        if (menu) menu.hidden = !show;
      }

      Object.assign(service, {
        travelLocations,
        isTravelLocationSelected,
        renderTravelPicker,
        toggleTravelLocation,
        selectAllTravel,
        toggleTravelPicker,
      });

      return service;
    },
  });
})(window.BudgetModules || (window.BudgetModules = Object.create(null)));
