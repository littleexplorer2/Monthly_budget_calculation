/* DOM utilities, string and date helpers, and display constants.
 * Dependencies are injected by web/js/app.js.
 */
(function register(registry) {
  'use strict';
  registry.shared = Object.freeze({
    dependencies: Object.freeze([]),
    create({  }, service = {}) {

      // Distinct colors identify residence and travel locations across calendars, lists, and chips.
      // Dark backgrounds keep white text legible on selected chips and calendar cells.
      const LOC_COLORS = ['#2563eb', '#047857', '#b45309', '#7e22ce', '#0e7490', '#b91c1c'];

      const EXTRA_CURRENCIES = ['CNY', 'HKD', 'USD'];

      // Supported currencies for extra expenses. Each defaults to zero.

      const $ = (sel, root = document) => root.querySelector(sel);

      const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

      /* --------------------------------------------------------------------------
       * Utilities
       * ------------------------------------------------------------------------ */
      function esc(s) {
        return String(s).replace(/[&<>"']/g, (c) => (
          { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
        ));
      }

      function fmtMoney(n) {
        const v = Number(n);
        return Number.isFinite(v)
          ? v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
          : '-';
      }

      function pad2(n) { return String(n).padStart(2, '0'); }

      function dateStr(y, m, d) { return `${y}-${service.pad2(m)}-${service.pad2(d)}`; }

      function catLetter(name) {
        const s = String(name || '').trim();
        return s ? s.slice(0, 1) : '·';
      }

      function budgetRowHtml({ color, letter, title, sub, inputs, chip = '', action = '' }) {
        return `<div class="budget-row">
          <span class="cat-icon" style="background:${color}">${service.esc(letter)}</span>
          <div class="budget-row-text">
            <div class="budget-row-title">${title}${chip}</div>
            <div class="budget-row-sub">${sub}</div>
          </div>
          <div class="budget-row-actions">${action}</div>
          <div class="budget-row-amt">${inputs}</div>
        </div>`;
      }

      function parseDate(s) {
        const [y, m, d] = String(s).split('-').map(Number);
        return new Date(y, (m || 1) - 1, d || 1);
      }

      /** Enumerate local calendar days, inclusive, across daylight saving time changes. */
      function iterDays(start, end) {
        const days = [];
        if (!start || !end) return days;
        let cur = service.parseDate(start);
        const last = service.parseDate(end);
        if (Number.isNaN(cur.getTime()) || Number.isNaN(last.getTime()) || cur > last) return days;
        while (cur <= last) {
          days.push(service.dateStr(cur.getFullYear(), cur.getMonth() + 1, cur.getDate()));
          cur = new Date(cur.getFullYear(), cur.getMonth(), cur.getDate() + 1);
        }
        return days;
      }

      function rangesFromDays(days) {
        const sorted = Array.from(new Set(days)).sort();
        if (!sorted.length) return [];
        const ranges = [];
        let start = sorted[0];
        let prev = sorted[0];
        for (let i = 1; i < sorted.length; i++) {
          const d = service.parseDate(prev);
          const next = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1);
          const expected = service.dateStr(next.getFullYear(), next.getMonth() + 1, next.getDate());
          if (sorted[i] === expected) {
            prev = sorted[i];
          } else {
            ranges.push({ start, end: prev });
            start = prev = sorted[i];
          }
        }
        ranges.push({ start, end: prev });
        return ranges;
      }

      /** Count calendar days between two dates, inclusive. */
      function daysBetween(a, b) {
        return Math.round((service.parseDate(b) - service.parseDate(a)) / 86400000) + 1;
      }

      function deepClone(obj) { return JSON.parse(JSON.stringify(obj)); }

      Object.assign(service, {
        LOC_COLORS,
        EXTRA_CURRENCIES,
        $,
        $$,
        esc,
        fmtMoney,
        pad2,
        dateStr,
        catLetter,
        budgetRowHtml,
        parseDate,
        iterDays,
        rangesFromDays,
        daysBetween,
        deepClone,
      });

      return service;
    },
  });
})(window.BudgetModules || (window.BudgetModules = Object.create(null)));
