/* 行程区间归一化、编辑与列表。 */
(function register(registry) {
  'use strict';
  registry.itinerary = Object.freeze({
    dependencies: Object.freeze(["calendar","feedback","locations","monthly","persistence","shared","state"]),
    create({ calendar, feedback, locations, monthly, persistence, shared, state: stateModule }, service = {}) {
      const { state } = stateModule;
      function exclusiveItineraryMonth(month) {
        if (!month || typeof month !== 'object') return {};
        const owners = new Map();
        for (const [loc, ranges] of Object.entries(month)) {
          if (!Array.isArray(ranges)) continue;
          for (const r of ranges) {
            const days = r?.start && r?.end ? shared.iterDays(r.start, r.end) : [];
            for (const day of days) {
              const prev = owners.get(day);
              if (!prev || days.length < prev.len) owners.set(day, { loc, len: days.length });
            }
          }
        }
        const byLoc = {}, out = {};
        for (const [day, info] of owners) (byLoc[info.loc] || (byLoc[info.loc] = [])).push(day);
        for (const loc of new Set([...Object.keys(month), ...Object.keys(byLoc)])) {
          if (byLoc[loc]?.length) out[loc] = shared.rangesFromDays(byLoc[loc]);
        }
        return out;
      }
      function daysOwnedByOthers(exceptLoc) {
        const days = new Set();
        for (const [loc, ranges] of Object.entries(service.currentItinerary())) {
          if (loc !== exceptLoc && Array.isArray(ranges)) {
            for (const r of ranges) for (const d of shared.iterDays(r.start, r.end)) days.add(d);
          }
        }
        return days;
      }
      const currentItinerary = () => state.monthsByKey[monthly.monthKey()]?.itinerary || {};
      function ensureCurrentItinerary() {
        const entity = persistence.ensureLocalMonthDraft(monthly.monthKey());
        if (!entity.itinerary || typeof entity.itinerary !== 'object') entity.itinerary = {};
        return entity.itinerary;
      }
      function addRange(location, start, end) {
        const wanted = shared.iterDays(start, end);
        if (!wanted.length) { feedback.toast('日期无效', 'warn'); return; }
        const blocked = service.daysOwnedByOthers(location);
        const free = wanted.filter((d) => !blocked.has(d));
        if (!free.length) { feedback.toast('这些日期已属于其他地点，请先删除原行程再改', 'warn'); return; }
        const pieces = shared.rangesFromDays(free), itin = service.ensureCurrentItinerary();
        if (!itin[location]) itin[location] = [];
        let added = 0;
        for (const piece of pieces) {
          if (!itin[location].some((r) => r.start === piece.start && r.end === piece.end)) { itin[location].push(piece); added += 1; }
        }
        if (!added) { feedback.toast('该时间段已存在', 'warn'); return; }
        persistence.saveState(['itinerary']); calendar.renderCalendar(); service.renderItinerary();
        const skipped = wanted.length - free.length, label = pieces.map((p) => `${p.start} ~ ${p.end}`).join('，');
        feedback.toast(skipped ? `已添加 ${locations.locName(location)}：${label}（已跳过 ${skipped} 天，那些日期属于其他地点）` : `已添加 ${locations.locName(location)}：${label}`, 'success');
      }
      function renderItinerary() {
        const itin = service.currentItinerary(), locs = Object.keys(itin).filter((l) => itin[l].length);
        let grandDays = 0;
        if (!locs.length) {
          shared.setHtml('#itinerary-list', '<p class="empty">本月暂无行程。请在左侧选择地点，然后在日历上点击两个日期添加时间段（也可使用下方的日期输入框）。</p>');
        } else {
          shared.setHtml('#itinerary-list', locs.map((loc) => {
            const ranges = itin[loc], days = ranges.reduce((a, r) => a + shared.daysBetween(r.start, r.end), 0);
            grandDays += days;
            const typeLabel = locations.locationCategory(loc) === 'travel' ? '旅居' : '定居';
            const rows = ranges.map((r, i) => `<li><span>${shared.esc(r.start)} ~ ${shared.esc(r.end)}</span><span class="range-days">${shared.daysBetween(r.start, r.end)} 天</span><button class="link danger" data-action="del-range" data-loc="${shared.esc(loc)}" data-idx="${i}">删除</button></li>`).join('');
            return `<div class="itin-group" data-loc="${shared.esc(loc)}" style="${locations.locColorVars(loc)}"><div class="itin-head"><i class="chip-dot"></i><span class="itin-name">${shared.esc(locations.locName(loc))}</span><span class="itin-sub">${shared.esc(loc)} · ${shared.esc(locations.locationCurrency(loc) || '')} · ${typeLabel}</span><span class="itin-days">共 ${days} 天</span><button class="link danger" data-action="clear-loc" data-loc="${shared.esc(loc)}">清空</button></div><ul class="itin-ranges">${rows}</ul></div>`;
          }).join(''));
        }
        shared.setHtml('#itinerary-summary', locs.length ? `本月共 <b>${grandDays}</b> 天行程，覆盖 <b>${locs.length}</b> 个地点` : '');
      }
      return Object.assign(service, { exclusiveItineraryMonth, daysOwnedByOthers, currentItinerary, ensureCurrentItinerary, addRange, renderItinerary });
    },
  });
})(window.BudgetModules || (window.BudgetModules = Object.create(null)));
