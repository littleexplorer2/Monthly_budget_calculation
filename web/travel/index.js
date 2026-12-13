/* 旅居选项及地点选择。 */
(function register(registry) {
  'use strict';
  registry.travel = Object.freeze({
    dependencies: Object.freeze(["calendar","locations","persistence","shared","standardsView","state"]),
    create({ calendar, locations, persistence, shared, standardsView, state: stateModule }, service = {}) {
      const { state } = stateModule;
      function travelLocations() {
        const defs = state.monthStandardsSnapshot ? state.standards : state.meta.default_standards;
        return Array.from(new Set([
          ...Object.keys(defs.travel),
          ...locations.activeCustomLocations().filter((c) => c.category === 'travel').map((c) => c.key),
        ]));
      }
      const isTravelLocationSelected = (loc) => !!state.includeTravel && (state.travelSelected === null || state.travelSelected.has(loc));
      function renderTravelPicker() {
        const wrap = shared.$('#travel-picker-wrap'), btn = shared.$('#travel-picker-btn'), list = shared.$('#tp-list');
        if (!wrap || !btn || !list || !state.includeTravel) return;
        const locs = service.travelLocations(), sel = state.travelSelected;
        const count = sel === null ? locs.length : locs.filter((k) => sel.has(k)).length;
        btn.textContent = !locs.length ? '旅居地点：无'
          : (sel === null || count === locs.length) ? `旅居地点：全部（${locs.length}）▾`
          : count === 0 ? '旅居地点：无 ▾' : `旅居地点：部分（${count}/${locs.length}）▾`;
        list.innerHTML = locs.map((k) => {
          const curr = locations.locationCurrency(k), sub = state.standards.travel[k]?.[curr];
          const amt = sub ? `每日 ${sub.daily} · 单次 ${sub.once} ${curr}` : curr;
          return `<label class="tp-item"><input type="checkbox" data-tp-loc="${shared.esc(k)}" ${sel === null || sel.has(k) ? 'checked' : ''}>`
            + `<span>${shared.esc(locations.locName(k))}</span><span class="tp-amt">${shared.esc(amt)}</span></label>`;
        }).join('');
      }
      function syncTravelChange() {
        persistence.saveState(['options'], true);
        service.renderTravelPicker(); standardsView.renderStandards(); calendar.renderLocChips();
      }
      function toggleTravelLocation(key, on) {
        if (state.travelSelected === null) state.travelSelected = new Set(service.travelLocations());
        if (on) state.travelSelected.add(key); else state.travelSelected.delete(key);
        syncTravelChange();
      }
      function selectAllTravel(on) { state.travelSelected = on ? null : new Set(); syncTravelChange(); }
      const toggleTravelPicker = (show) => { const m = shared.$('#travel-picker-menu'); if (m) m.hidden = !show; };
      return Object.assign(service, { travelLocations, isTravelLocationSelected, renderTravelPicker, toggleTravelLocation, selectAllTravel, toggleTravelPicker });
    },
  });
})(window.BudgetModules || (window.BudgetModules = Object.create(null)));
