/* Location selection and calendar interactions.
 * Cross-module calls are injected by web/js/app.js. Each module exports its own interface.
 */
(function register(registry) {
  'use strict';
  registry.calendar = Object.freeze({
    dependencies: Object.freeze(["feedback","itinerary","locations","shared","state","travel"]),
    create({ feedback: feedbackModule, itinerary: itineraryModule, locations: locationsModule, shared: sharedModule, state: stateModule, travel: travelModule }, service = {}) {
      const { state } = stateModule;

      /* --------------------------------------------------------------------------
       * Location selection chips
       * ------------------------------------------------------------------------ */
      function renderLocChips() {
        const settleBox = sharedModule.$('#loc-chips-settle');
        const travelBox = sharedModule.$('#loc-chips-travel');
        const travelGroup = sharedModule.$('#loc-group-travel');
        if (!settleBox || !travelBox) return;
        settleBox.innerHTML = '';
        travelBox.innerHTML = '';

        const showTravel = !!state.includeTravel;
        if (state.activeLocation && locationsModule.locationCategory(state.activeLocation) === 'travel'
            && (!showTravel || !travelModule.isTravelLocationSelected(state.activeLocation))) {
          const firstSettle = locationsModule.allLocations().find((l) => l.category !== 'travel');
          if (firstSettle) state.activeLocation = firstSettle.key;
        }

        let travelCount = 0;
        for (const loc of locationsModule.allLocations()) {
          if (loc.category === 'travel') {
            if (!showTravel || !travelModule.isTravelLocationSelected(loc.key)) continue;
            travelCount += 1;
          }
          const el = document.createElement('button');
          el.type = 'button';
          el.className = 'chip' + (state.activeLocation === loc.key ? ' active' : '');
          el.dataset.location = loc.key;
          el.style.cssText = locationsModule.locColorVars(loc.key);
          const isCustom = locationsModule.activeCustomLocations().some((c) => c.key === loc.key);
          let sub;
          if (loc.category === 'travel') {
            const st = state.standards.travel[loc.key] && state.standards.travel[loc.key][loc.currency];
            sub = `Daily ${st ? st.daily : loc.daily} · Once ${st ? st.once : loc.once}`;
          } else {
            const v = state.standards.variable[loc.key] && state.standards.variable[loc.key][loc.currency];
            sub = `Daily ${v != null ? v : loc.default}`;
          }
          if (isCustom) sub += ' · Custom';
          el.innerHTML = `<i class="chip-dot"></i>${sharedModule.esc(locationsModule.displayLocationName(loc.key, loc.name))}<span class="chip-sub">${sharedModule.esc(sub)} ${sharedModule.esc(loc.currency)}</span>`;
          (loc.category === 'travel' ? travelBox : settleBox).appendChild(el);
        }

        if (showTravel && travelCount === 0) {
          travelBox.innerHTML = '<p class="empty">Choose a travel location above.</p>';
        }
        feedbackModule.setElVisible(travelGroup, showTravel);
      }

      function selectLocation(key) {
        state.activeLocation = key;
        state.calSel = { start: null, end: null };
        service.renderLocChips();
        service.renderCalendar();
      }

      /* --------------------------------------------------------------------------
       * Calendar with weeks starting on Monday and two-click date range selection.
       * ------------------------------------------------------------------------ */
      function buildBookedMap() {
        const map = new Map();
        const itin = itineraryModule.currentItinerary();
        const locs = Object.keys(itin);
        const ordered = [
          ...locs.filter((l) => l !== state.activeLocation),
          ...locs.filter((l) => l === state.activeLocation),
        ];
        for (const loc of ordered) {
          for (const r of itin[loc] || []) {
            for (const ds of sharedModule.iterDays(r.start, r.end)) map.set(ds, loc);
          }
        }
        return map;
      }

      function renderCalendar() {
        const y = state.year;
        const m = state.month;
        sharedModule.$('#cal-title').textContent = `${y}-${sharedModule.pad2(m)}`;

        const first = new Date(y, m - 1, 1);
        const daysInMonth = new Date(y, m, 0).getDate();
        const offset = (first.getDay() + 6) % 7; // The week starts on Monday.
        const booked = service.buildBookedMap();
        const now = new Date();
        const todayStr = sharedModule.dateStr(now.getFullYear(), now.getMonth() + 1, now.getDate());
        const { start: selStart, end: selEnd } = state.calSel;

        let html = '';
        for (const w of ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']) {
          html += `<div class="cal-dow">${w}</div>`;
        }
        for (let i = 0; i < offset; i++) html += '<div class="cal-cell empty"></div>';

        for (let d = 1; d <= daysInMonth; d++) {
          const ds = sharedModule.dateStr(y, m, d);
          const dow = new Date(y, m - 1, d).getDay();
          let cls = 'cal-cell';
          if (ds === todayStr) cls += ' today';
          if (dow === 0 || dow === 6) cls += ' weekend';

          let styleAttr = '';
          if (booked.has(ds)) {
            const loc = booked.get(ds);
            cls += ' booked' + (loc === state.activeLocation ? ' booked-active' : '');
            styleAttr = ` style="${locationsModule.locColorVars(loc)}"`; // Use the location color.
          }
          if (selStart) {
            if (selEnd) {
              const [a, b] = selStart <= selEnd ? [selStart, selEnd] : [selEnd, selStart];
              if (ds >= a && ds <= b) cls += ' sel-range';
            }
            if (ds === selStart) cls += ' sel-start';
            if (selEnd && ds === selEnd) cls += ' sel-end';
          }
          html += `<div class="${cls}" data-date="${ds}"${styleAttr}>${d}</div>`;
        }
        sharedModule.$('#cal-grid').innerHTML = html;
      }

      function updateManualDefaults() {
        const last = new Date(state.year, state.month, 0).getDate();
        sharedModule.$('#cal-manual-start').value = sharedModule.dateStr(state.year, state.month, 1);
        sharedModule.$('#cal-manual-end').value = sharedModule.dateStr(state.year, state.month, last);
      }

      Object.assign(service, {
        renderLocChips,
        selectLocation,
        buildBookedMap,
        renderCalendar,
        updateManualDefaults,
      });

      return service;
    },
  });
})(window.BudgetModules || (window.BudgetModules = Object.create(null)));
