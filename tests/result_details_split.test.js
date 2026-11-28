'use strict';

/** Results show daily budgets and monthly subscription equivalents in two detail cards. */

const assert = require('node:assert/strict');
const test = require('node:test');
const { createApp } = require('./helpers/dom-stub.js');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const VARIABLE_RMB = 810;
const FIXED_RMB = 420.2;
const TOTAL_RMB = 1230.2;
const LEGACY_EXTRA_RMB = 71;

function calcResult({ legacyExtra = false } = {}) {
  const fixedRows = [
    { location: 'Mainland', type: '固定预算', currency: 'CNY', avg_rate: 1, local_cost: 64, rmb_cost: 64 },
    { location: 'Mainland', type: '固定预算', currency: 'USD', avg_rate: 7.1, local_cost: 22, rmb_cost: 156.2 },
    { location: '上海', type: '旅居一次性费用', currency: 'CNY', avg_rate: 1, local_cost: 200, rmb_cost: 200 },
  ];
  if (legacyExtra) {
    fixedRows.splice(2, 0, {
      location: 'Extra', type: '额外预算', currency: 'USD',
      avg_rate: 7.1, local_cost: 10, rmb_cost: LEGACY_EXTRA_RMB,
    });
  }
  return {
    budgetModel: legacyExtra ? undefined : 'subscription-fixed-monthly-equivalent-v2',
    summary: {
      '计算月份': '2026年9月',
      '居住区域': 'Mainland',
      '可变费用合计(人民币)': VARIABLE_RMB,
      '固定费用合计(人民币)': FIXED_RMB + (legacyExtra ? LEGACY_EXTRA_RMB : 0),
      '额外预算合计(人民币)': legacyExtra ? LEGACY_EXTRA_RMB : 0,
      '总预算(人民币)': TOTAL_RMB + (legacyExtra ? LEGACY_EXTRA_RMB : 0),
    },
    daily_details: [
      { location: 'Shenzhen', type: '可变预算', currency: 'CNY', day_count: 3, daily_standard_local: 95, variable_cost_local: 285, variable_cost_rmb: 285 },
      { location: 'Shanghai', type: '旅居每日预算', currency: 'CNY', day_count: 3, daily_standard_local: 175, variable_cost_local: 525, variable_cost_rmb: 525 },
    ],
    fixed_details: fixedRows,
    extra_details: legacyExtra ? fixedRows.filter((row) => row.type === '额外预算') : [],
    warnings: [],
  };
}

function rowCells(doc, id) {
  return doc.querySelectorAll(`#${id} tbody tr`)
    .map((tr) => tr.querySelectorAll('td').map((td) => td.textContent));
}

function rowTypes(doc, id) {
  return rowCells(doc, id).map((cells) => cells[1]);
}

async function renderWith(result) {
  const { doc, app } = createApp();
  await app.init();
  await sleep(30);
  app.state.calcResult = result;
  app.renderResult();
  return { doc, app };
}

test('The results page shows only daily and subscription fixed budget details', async () => {
  const result = calcResult();
  const originalResult = JSON.stringify(result);
  const { doc } = await renderWith(result);

  assert.ok(doc.querySelector('.result-details .result-details-wide #daily-details-table'));
  assert.equal(doc.querySelectorAll('.result-details > .sheet').length, 2);
  assert.equal(doc.querySelector('#extra-details-table'), null);
  assert.deepEqual(rowTypes(doc, 'daily-details-table'), ['Variable Budget', 'Daily Travel Budget']);
  assert.deepEqual(rowTypes(doc, 'fixed-details-table'), ['Fixed Budget', 'Fixed Budget', 'One-Time Travel Cost']);
  assert.deepEqual(rowCells(doc, 'fixed-details-table')[0].slice(0, 4),
    ['Mainland China', 'Fixed Budget', 'CNY', '64.00']);
  assert.equal(doc.querySelector('#result-title').textContent, 'Results · 2026-09');
  assert.deepEqual(rowCells(doc, 'daily-details-table').map(([location]) => location),
    ['Shenzhen', 'Shanghai']);
  assert.equal(JSON.stringify(result), originalResult);
});

test('The variable and fixed subtotals add up to the full monthly budget', async () => {
  const { doc } = await renderWith(calcResult());

  assert.equal(doc.querySelector('#daily-details-total').textContent, '¥ 810.00');
  assert.equal(doc.querySelector('#fixed-details-total').textContent, '¥ 420.20');
  assert.equal(VARIABLE_RMB + FIXED_RMB, TOTAL_RMB);
  assert.match(doc.querySelector('#result-summary').textContent, /¥ 1,230\.20/);
});

test('Known historical warnings render in English and preserve the saved result', async () => {
  const result = calcResult();
  result.stale = true;
  result.staleReason = '月份输入已更新，请重新计算';
  result.warnings = [
    '旅居选择仅包含 2 个地点，已排除 3 天未选中的旅居行程',
    '未勾选「包含旅居」，已排除 4 天旅居行程及其单次费用',
    '已自动合并 5 天重复行程（同地点重叠日期只计一次）',
    '2026-09 月首日暂无可用行情，已使用 2026-08 月平均汇率计算',
    '原始备注',
  ];
  const originalResult = JSON.stringify(result);
  const { doc } = await renderWith(result);
  const visibleWarnings = doc.querySelectorAll('#result-warnings .warn-item').map((node) => node.textContent);

  assert.deepEqual(visibleWarnings, [
    '⚠ Saved result needs recalculation before it can be used for monthly comparison. Monthly inputs changed.',
    '⚠ Travel is limited to 2 selected locations. Excluded 3 days at unselected locations.',
    '⚠ Include travel is off. Excluded 4 travel days and their one-time costs.',
    '⚠ Combined 5 duplicate itinerary days. Overlapping dates at the same location count once.',
    '⚠ No exchange rates were available on the first day of 2026-09. This calculation uses the average rates for 2026-08.',
    '⚠ 原始备注',
  ]);
  assert.equal(JSON.stringify(result), originalResult);
});

test('The new budget total omits extra expenses', async () => {
  const { doc } = await renderWith(calcResult());
  const hero = doc.querySelector('#result-summary').textContent;
  assert.match(hero, /Variable ¥ 810\.00/);
  assert.match(hero, /Fixed ¥ 420\.20/);
  assert.doesNotMatch(hero, /extra/i);
});

test('Legacy extra expenses stay visible in the summary alone', async () => {
  const { doc } = await renderWith(calcResult({ legacyExtra: true }));
  assert.deepEqual(rowTypes(doc, 'fixed-details-table'), ['Fixed Budget', 'Fixed Budget', 'One-Time Travel Cost']);
  assert.equal(doc.querySelector('#fixed-details-total').textContent, '¥ 420.20');
  assert.match(doc.querySelector('#result-summary').textContent, /Legacy extra ¥ 71\.00/);
  assert.equal(doc.querySelector('#extra-details-table'), null);
});

test('Clearing a result resets both tables and subtotals', async () => {
  const { doc, app } = await renderWith(calcResult());
  app.clearResult();
  for (const id of ['daily-details-table', 'fixed-details-table']) {
    assert.equal(doc.querySelector(`#${id}`).textContent, '');
  }
  for (const id of ['daily-details-total', 'fixed-details-total']) {
    assert.equal(doc.querySelector(`#${id}`).textContent, '');
  }
});
