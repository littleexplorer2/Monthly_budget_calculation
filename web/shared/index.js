/* DOM、字符串、日期与展示常量。 */
(function register(registry) {
  'use strict';
  registry.shared = Object.freeze({
    dependencies: Object.freeze([]),
    create({}, service = {}) {
      const LOC_COLORS = ['#2563eb', '#047857', '#b45309', '#7e22ce', '#0e7490', '#b91c1c', '#4d7c0f'];
      const EXTRA_CURRENCIES = ['CNY', 'HKD', 'USD'];
      const $ = (sel, root = document) => root.querySelector(sel);
      const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));
      const ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
      const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ESC[c]);
      const fmtMoney = (n) => {
        const v = Number(n);
        return Number.isFinite(v) ? v.toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : '-';
      };
      const pad2 = (n) => String(n).padStart(2, '0');
      const dateStr = (y, m, d) => `${y}-${pad2(m)}-${pad2(d)}`;
      const catLetter = (name) => String(name || '').trim().slice(0, 1) || '·';
      const opt = (v, l, sel) => `<option value="${esc(v)}"${sel ? ' selected' : ''}>${esc(l)}</option>`;
      const setText = (sel, v) => { const el = $(sel); if (el) el.textContent = v; };
      const setHtml = (sel, v) => { const el = $(sel); if (el) el.innerHTML = v; };
      const budgetRowHtml = ({ color, letter, title, sub, inputs, chip = '', action = '' }) =>
        `<div class="budget-row"><span class="cat-icon" style="background:${color}">${esc(letter)}</span>`
        + `<div class="budget-row-text"><div class="budget-row-title">${title}${chip}</div><div class="budget-row-sub">${sub}</div></div>`
        + `<div class="budget-row-actions">${action}</div><div class="budget-row-amt">${inputs}</div></div>`;
      const parseDate = (s) => { const [y, m, d] = String(s).split('-').map(Number); return new Date(y, (m || 1) - 1, d || 1); };
      function iterDays(start, end) {
        if (!start || !end) return [];
        let cur = parseDate(start);
        const last = parseDate(end);
        if (Number.isNaN(cur.getTime()) || Number.isNaN(last.getTime()) || cur > last) return [];
        const days = [];
        while (cur <= last) {
          days.push(dateStr(cur.getFullYear(), cur.getMonth() + 1, cur.getDate()));
          cur = new Date(cur.getFullYear(), cur.getMonth(), cur.getDate() + 1);
        }
        return days;
      }
      function rangesFromDays(days) {
        const sorted = Array.from(new Set(days)).sort();
        if (!sorted.length) return [];
        const out = [];
        let start = sorted[0], prev = sorted[0];
        for (let i = 1; i < sorted.length; i++) {
          const d = parseDate(prev);
          const n = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1);
          if (sorted[i] === dateStr(n.getFullYear(), n.getMonth() + 1, n.getDate())) prev = sorted[i];
          else { out.push({ start, end: prev }); start = prev = sorted[i]; }
        }
        out.push({ start, end: prev });
        return out;
      }
      const daysBetween = (a, b) => Math.round((parseDate(b) - parseDate(a)) / 86400000) + 1;
      const deepClone = (obj) => {
        if (obj == null || typeof obj !== 'object') return obj;
        try { return typeof structuredClone === 'function' ? structuredClone(obj) : JSON.parse(JSON.stringify(obj)); }
        catch (_) { return JSON.parse(JSON.stringify(obj)); }
      };
      let uidSeq = 0;
      function makeId(prefix, used) {
        uidSeq += 1;
        const uuid = window.crypto && typeof window.crypto.randomUUID === 'function' ? window.crypto.randomUUID() : `${Date.now()}-${uidSeq}`;
        let id = `${prefix}-${uuid}`.slice(0, 64);
        while (used.has(id)) id = `${prefix}-${String(uuid).slice(0, 50)}-${++uidSeq}`.slice(0, 64);
        return id;
      }
      return Object.assign(service, {
        LOC_COLORS, EXTRA_CURRENCIES, $, $$, esc, fmtMoney, pad2, dateStr, catLetter, opt, setText, setHtml,
        budgetRowHtml, parseDate, iterDays, rangesFromDays, daysBetween, deepClone, makeId,
      });
    },
  });
})(window.BudgetModules || (window.BudgetModules = Object.create(null)));
