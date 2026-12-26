'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { createApp } = require('./helpers/dom-stub.js');

test('OPEN-01: deleting a subscription only removes it from the current month without touching defaults', async () => {
  const { doc, app } = createApp({
    state: {
      version: 1, year: 2026, month: 6,
      subscriptionsByMonth: {
        '2026-06': {
          items: [{
            id: 'sub-cancelled', name: 'Old Plan', currency: 'USD', cycle: 'monthly', amount: 15,
            included: true, includeByDefault: false, appliesTo: { Mainland: true, Overseas: true },
          }],
          retiredIds: [],
        },
        '2026-07': {
          items: [{
            id: 'sub-cancelled', name: 'Old Plan', currency: 'USD', cycle: 'monthly', amount: 15,
            included: true, includeByDefault: true, appliesTo: { Mainland: true, Overseas: true },
          }],
          retiredIds: [],
        },
      },
    },
  });
  await app.init();
  const delBtn = doc.querySelector('[data-subscription-id="sub-cancelled"] [data-action="delete-subscription"]');
  assert.ok(delBtn);
  delBtn.click();
  const snap = app.state.monthsByKey['2026-06'].subscriptions;
  assert.equal(snap.items.length, 0);
  assert.equal(app.state.monthsByKey['2026-07'].subscriptions.items.length, 1, '删除当月订阅不得影响其它已生成月份');
});

test('BUG-NEW-03: markCurrentResultStale updates #result-warnings immediately without switching tabs', async () => {
  const { doc, app } = createApp({
    state: {
      version: 1, year: 2026, month: 6,
      resultsByMonth: {
        '2026-06': {
          summary: { '计算月份': '2026年6月', '居住区域': 'Mainland', '总预算(人民币)': 5000, '可变费用合计(人民币)': 4000, '固定费用合计(人民币)': 1000 },
          daily_details: [], fixed_details: [], extra_details: [], warnings: [],
          budgetModel: 'subscription-fixed-monthly-equivalent-v2', stale: false,
        },
      },
    },
  });
  await app.init();
  assert.equal(doc.querySelector('#result-warnings').innerHTML, '');
  assert.equal(app.markCurrentResultStale('行程变更'), true);
  assert.match(doc.querySelector('#result-warnings').innerHTML, /行程变更/);
});

test('BUG-NEW-04: travel row diff chips for daily and once update independently', async () => {
  const { doc, app } = createApp();
  await app.init();
  doc.querySelector('#btn-defaults-modal').click();
  const showAll = doc.querySelector('#chk-defaults-show-all');
  showAll.checked = true;
  showAll.dispatchEvent({ type: 'change', bubbles: true });
  const dailyInput = doc.querySelector('.defaults-editor input[data-cat="travel"][data-loc="Taipei"][data-field="daily"]');
  const onceInput = doc.querySelector('.defaults-editor input[data-cat="travel"][data-loc="Taipei"][data-field="once"]');
  assert.ok(dailyInput && onceInput);
  const origDaily = Number(dailyInput.value);
  const origOnce = Number(onceInput.value);
  const row = dailyInput.closest('.budget-row');

  dailyInput.value = String(origDaily + 100);
  dailyInput.dispatchEvent({ type: 'input', bubbles: true });
  onceInput.value = String(origOnce + 200);
  onceInput.dispatchEvent({ type: 'input', bubbles: true });
  assert.equal(row.querySelectorAll('.chip-diff').length, 2, 'both daily and once chips coexist');

  dailyInput.value = String(origDaily);
  dailyInput.dispatchEvent({ type: 'input', bubbles: true });
  assert.equal(row.querySelectorAll('.chip-diff').length, 1, 'reverting daily removes only the daily chip');
  assert.equal(row.querySelector('.chip-diff').dataset.field, 'once');
});

test('BUG-NEW-05: live asset amount input updates totals without destroying input DOM node', async () => {
  const { doc, app } = createApp({
    state: {
      version: 1, year: 2026, month: 6,
      assetPortfoliosById: {
        current: {
          calculationBase: { CNY: 10000, HKD: 0, USD: 0 },
          rates: { CNY: 1, HKD: null, USD: null },
          items: [{ id: 'a1', kind: 'cash', location: '深圳', name: '活期', purpose: 'spending', currency: 'CNY', amount: 1000 }],
        },
      },
    },
  });
  await app.init();
  const inputBefore = doc.querySelector('[data-asset-id="a1"] input[data-asset-field="amount"]');
  assert.ok(inputBefore);
  inputBefore.value = '2500';
  inputBefore.dispatchEvent({ type: 'input', bubbles: true });
  const inputAfter = doc.querySelector('[data-asset-id="a1"] input[data-asset-field="amount"]');
  assert.strictEqual(inputBefore, inputAfter, 'input node must not be replaced during typing');
  assert.match(doc.querySelector('#asset-current-total').textContent, /2,500\.00/);
});
