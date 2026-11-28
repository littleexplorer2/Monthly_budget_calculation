/* Itinerary range normalization, editing, and lists.
 * Cross-module calls are injected by web/js/app.js. Each module exports its own interface.
 */
(function register(registry) {
  'use strict';
  registry.itinerary = Object.freeze({
    dependencies: Object.freeze(["calendar","feedback","locations","monthly","persistence","shared","state"]),
    create({ calendar: calendarModule, feedback: feedbackModule, locations: locationsModule, monthly: monthlyModule, persistence: persistenceModule, shared: sharedModule, state: stateModule }, service = {}) {
      const { state } = stateModule;

      /** Assign each day to one location. Shorter ranges take priority so a long Hong Kong stay does not cover shorter Shenzhen stays. */
      function exclusiveItineraryMonth(month) {
        if (!month || typeof month !== 'object') return {};
        const owners = new Map();
        for (const [loc, ranges] of Object.entries(month)) {
          if (!Array.isArray(ranges)) continue;
          for (const r of ranges) {
            if (!r || !r.start || !r.end) continue;
            const days = sharedModule.iterDays(r.start, r.end);
            const length = days.length;
            if (!length) continue;
            for (const day of days) {
              const prev = owners.get(day);
              if (!prev || length < prev.len) owners.set(day, { loc, len: length });
            }
          }
        }
        const byLoc = {};
        for (const [day, info] of owners) {
          if (!byLoc[info.loc]) byLoc[info.loc] = [];
          byLoc[info.loc].push(day);
        }
        const out = {};
        for (const loc of Object.keys(month)) {
          if (byLoc[loc] && byLoc[loc].length) {
            out[loc] = sharedModule.rangesFromDays(byLoc[loc]);
            delete byLoc[loc];
          }
        }
        for (const [loc, days] of Object.entries(byLoc)) {
          if (days.length) out[loc] = sharedModule.rangesFromDays(days);
        }
        return out;
      }

      function daysOwnedByOthers(exceptLoc) {
        const days = new Set();
        const itin = service.currentItinerary();
        for (const [loc, ranges] of Object.entries(itin)) {
          if (loc === exceptLoc || !Array.isArray(ranges)) continue;
          for (const r of ranges) {
            for (const day of sharedModule.iterDays(r.start, r.end)) days.add(day);
          }
        }
        return days;
      }

      /* --------------------------------------------------------------------------
       * Itineraries indexed by month
       * ------------------------------------------------------------------------ */
      function currentItinerary() {
        const entity = state.monthsByKey[monthlyModule.monthKey()];
        return entity && entity.itinerary ? entity.itinerary : {};
      }

      function ensureCurrentItinerary() {
        const entity = persistenceModule.ensureLocalMonthDraft(monthlyModule.monthKey());
        if (!entity.itinerary || typeof entity.itinerary !== 'object') entity.itinerary = {};
        return entity.itinerary;
      }

      function addRange(location, start, end) {
        const wanted = sharedModule.iterDays(start, end);
        if (!wanted.length) { feedbackModule.toast('Invalid dates', 'warn'); return; }
        const blocked = service.daysOwnedByOthers(location);
        const free = wanted.filter((day) => !blocked.has(day));
        if (!free.length) {
          feedbackModule.toast('These dates already belong to another location. Remove the existing dates first.', 'warn');
          return;
        }
        const pieces = sharedModule.rangesFromDays(free);
        const itin = service.ensureCurrentItinerary();
        if (!itin[location]) itin[location] = [];
        let added = 0;
        for (const piece of pieces) {
          const dup = itin[location].some((r) => r.start === piece.start && r.end === piece.end);
          if (dup) continue;
          itin[location].push(piece);
          added += 1;
        }
        if (!added) { feedbackModule.toast('This date range already exists.', 'warn'); return; }
        const skipped = wanted.length - free.length;
        persistenceModule.saveState(['itinerary']);
        calendarModule.renderCalendar();
        service.renderItinerary();
        const label = pieces.map((p) => `${p.start} ~ ${p.end}`).join('，');
        feedbackModule.toast(
          skipped
            ? `Added ${locationsModule.displayLocationName(location)} for ${label}. Days skipped because they belong to another location: ${skipped}.`
            : `Added ${locationsModule.displayLocationName(location)} for ${label}.`,
          'success'
        );
      }

      /* --------------------------------------------------------------------------
       * Itinerary list
       * ------------------------------------------------------------------------ */
      function renderItinerary() {
        const itin = service.currentItinerary();
        const container = sharedModule.$('#itinerary-list');
        const locs = Object.keys(itin).filter((loc) => itin[loc].length);

        if (!locs.length) {
          container.innerHTML = '<p class="empty">No itinerary for this month. Choose a location and select two dates on the calendar, or enter the dates below it.</p>';
        } else {
          let html = '';
          for (const loc of locs) {
            const meta = state.meta.locations.find((l) => l.key === loc) || {};
            const ranges = itin[loc];
            const totalDays = ranges.reduce((acc, r) => acc + sharedModule.daysBetween(r.start, r.end), 0);
            const typeLabel = (meta.category === 'travel') ? 'Travel' : 'Residence';
            html += `<div class="itin-group" data-loc="${sharedModule.esc(loc)}" style="${locationsModule.locColorVars(loc)}">
              <div class="itin-head">
                <i class="chip-dot"></i>
                <span class="itin-name">${sharedModule.esc(locationsModule.displayLocationName(loc, meta.name || loc))}</span>
                <span class="itin-sub">${sharedModule.esc(loc)} · ${sharedModule.esc(meta.currency || '')} · ${typeLabel}</span>
                <span class="itin-days">Days in total: ${totalDays}</span>
                <button class="link danger" data-action="clear-loc" data-loc="${sharedModule.esc(loc)}">Clear</button>
              </div>
              <ul class="itin-ranges">`;
            ranges.forEach((r, idx) => {
              html += `<li>
                <span>${sharedModule.esc(r.start)} ~ ${sharedModule.esc(r.end)}</span>
                <span class="range-days">${sharedModule.daysBetween(r.start, r.end)} days</span>
                <button class="link danger" data-action="del-range" data-loc="${sharedModule.esc(loc)}" data-idx="${idx}">Delete</button>
              </li>`;
            });
            html += '</ul></div>';
          }
          container.innerHTML = html;
        }

        const totalDays = locs.reduce(
          (acc, loc) => acc + itin[loc].reduce((a, r) => a + sharedModule.daysBetween(r.start, r.end), 0), 0
        );
        sharedModule.$('#itinerary-summary').innerHTML = locs.length
          ? `This month covers <b>${totalDays}</b> days across <b>${locs.length}</b> locations.`
          : '';
      }

      Object.assign(service, {
        exclusiveItineraryMonth,
        daysOwnedByOthers,
        currentItinerary,
        ensureCurrentItinerary,
        addRange,
        renderItinerary,
      });

      return service;
    },
  });
})(window.BudgetModules || (window.BudgetModules = Object.create(null)));
