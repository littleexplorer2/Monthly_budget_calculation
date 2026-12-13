/* 地点选择及日历交互展示。 */
(function register(registry) {
  'use strict';
  registry.calendar = Object.freeze({
    dependencies: Object.freeze(["feedback","itinerary","locations","shared","state","travel"]),
    create({ feedback, itinerary, locations, shared, state: stateModule, travel }, service = {}) {
      const { state } = stateModule;
      function renderLocChips() {
        const settleBox = shared.$('#loc-chips-settle'), travelBox = shared.$('#loc-chips-travel'), travelGroup = shared.$('#loc-group-travel');
        if (!settleBox || !travelBox) return;
        settleBox.innerHTML = ''; travelBox.innerHTML = '';
        const showTravel = !!state.includeTravel, all = locations.allLocations();
        if (state.activeLocation && locations.locationCategory(state.activeLocation) === 'travel'
            && (!showTravel || !travel.isTravelLocationSelected(state.activeLocation))) {
          const first = all.find((l) => l.category !== 'travel');
          if (first) state.activeLocation = first.key;
        }
        const customKeys = new Set(locations.activeCustomLocations().map((c) => c.key));
        let travelCount = 0;
        for (const loc of all) {
          if (loc.category === 'travel') {
            if (!showTravel || !travel.isTravelLocationSelected(loc.key)) continue;
            travelCount += 1;
          }
          const el = document.createElement('button');
          el.type = 'button';
          el.className = 'chip' + (state.activeLocation === loc.key ? ' active' : '');
          el.dataset.location = loc.key;
          el.style.cssText = locations.locColorVars(loc.key);
          let sub;
          if (loc.category === 'travel') {
            const st = state.standards.travel[loc.key]?.[loc.currency];
            sub = `每日 ${st ? st.daily : loc.daily} · 单次 ${st ? st.once : loc.once}`;
          } else {
            const v = state.standards.variable[loc.key]?.[loc.currency];
            sub = `每日 ${v != null ? v : loc.default}`;
          }
          if (customKeys.has(loc.key)) sub += ' · 新建';
          el.innerHTML = `<i class="chip-dot"></i>${shared.esc(loc.name)}<span class="chip-sub">${shared.esc(sub)} ${shared.esc(loc.currency)}</span>`;
          (loc.category === 'travel' ? travelBox : settleBox).appendChild(el);
        }
        if (showTravel && travelCount === 0) travelBox.innerHTML = '<p class="empty">请先在上方选择旅居地点</p>';
        feedback.setElVisible(travelGroup, showTravel);
      }
      function selectLocation(key) {
        state.activeLocation = key; state.calSel = { start: null, end: null };
        service.renderLocChips(); service.renderCalendar();
      }
      function buildBookedMap() {
        const map = new Map(), itin = itinerary.currentItinerary(), locs = Object.keys(itin);
        for (const loc of [...locs.filter((l) => l !== state.activeLocation), ...locs.filter((l) => l === state.activeLocation)]) {
          for (const r of itin[loc] || []) for (const ds of shared.iterDays(r.start, r.end)) map.set(ds, loc);
        }
        return map;
      }
      function renderCalendar() {
        const { year: y, month: m } = state;
        shared.setText('#cal-title', `${y}年${m}月`);
        const offset = (new Date(y, m - 1, 1).getDay() + 6) % 7;
        const daysInMonth = new Date(y, m, 0).getDate();
        const booked = service.buildBookedMap(), now = new Date();
        const todayStr = shared.dateStr(now.getFullYear(), now.getMonth() + 1, now.getDate());
        const { start: selStart, end: selEnd } = state.calSel;
        let html = ['一', '二', '三', '四', '五', '六', '日'].map((w) => `<div class="cal-dow">${w}</div>`).join('')
          + '<div class="cal-cell empty"></div>'.repeat(offset);
        for (let d = 1; d <= daysInMonth; d++) {
          const ds = shared.dateStr(y, m, d), dow = new Date(y, m - 1, d).getDay();
          let cls = 'cal-cell' + (ds === todayStr ? ' today' : '') + (dow === 0 || dow === 6 ? ' weekend' : ''), styleAttr = '';
          if (booked.has(ds)) {
            const loc = booked.get(ds);
            cls += ' booked' + (loc === state.activeLocation ? ' booked-active' : '');
            styleAttr = ` style="${locations.locColorVars(loc)}"`;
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
        shared.setHtml('#cal-grid', html);
      }
      function updateManualDefaults() {
        const last = new Date(state.year, state.month, 0).getDate();
        shared.$('#cal-manual-start').value = shared.dateStr(state.year, state.month, 1);
        shared.$('#cal-manual-end').value = shared.dateStr(state.year, state.month, last);
      }
      return Object.assign(service, { renderLocChips, selectLocation, buildBookedMap, renderCalendar, updateManualDefaults });
    },
  });
})(window.BudgetModules || (window.BudgetModules = Object.create(null)));
