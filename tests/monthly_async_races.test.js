'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createApp, defaultStateFixture } = require('./helpers/dom-stub');

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

async function waitFor(predicate) {
  for (let i = 0; i < 50; i += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.fail('Timed out waiting for the asynchronous request');
}

test('The dashboard omits a separate monthly exchange rate chart and request', async () => {
  const { app, doc, requests } = createApp();
  await app.init();

  app.openSection('dashboard');

  assert.equal(app.state.activeSection, 'dashboard');
  assert.equal(doc.querySelector('#tab-dashboard').classList.contains('active'), true);
  assert.equal(doc.querySelector('#tab-analysis').classList.contains('active'), true);
  assert.equal(doc.querySelector('.dashboard-nav-item[data-dashboard-tab="rates"]'), null);
  assert.equal(doc.querySelector('#tab-rates'), null);
  assert.equal(requests.some((request) => request.url.includes('/api/rates?')), false);
  assert.deepEqual(
    doc.querySelectorAll('.dashboard-nav-item').map((node) => node.dataset.dashboardTab),
    ['analysis', 'assets'],
  );
});

test('Changing months during calculation saves the response to the originating month', async () => {
  const calculation = deferred();
  const initialState = { version: 1, year: 2026, month: 9, itineraryByMonth: {
    '2026-09': { Shenzhen: [{ start: '2026-09-01', end: '2026-09-02' }] },
  } };
  const { app, doc, requests } = createApp({
    state: initialState,
    monthlyBudget: () => calculation.promise,
  });
  await app.init();
  const pending = app.calculate();
  await waitFor(() => requests.some((request) => request.url.endsWith('/calculate')));
  await app.changeMonth(1);
  calculation.resolve({
    summary: {
      '计算月份': '2026-09',
      '居住区域': 'Mainland',
      '总预算(人民币)': 321,
      '可变费用合计(人民币)': 321,
      '固定费用合计(人民币)': 0,
      '额外预算合计(人民币)': 0,
    },
    daily_details: [],
    fixed_details: [],
    extra_details: [],
    warnings: [],
  });
  await pending;

  const calculateRequest = requests.find((request) => request.url.endsWith('/calculate'));
  assert.equal(calculateRequest.url, '/api/months/2026-09/calculate');
  assert.equal(calculateRequest.body.base_revision, 1);
  assert.equal(app.state.month, 10);
  assert.equal(app.state.monthsByKey['2026-09'].result.summary['总预算(人民币)'], 321);
  assert.equal(app.state.monthsByKey['2026-10'].result, null);
  assert.equal(app.state.calcResult, null, 'October should stay clear of the September result');
  assert.equal(doc.querySelector('#tab-result').classList.contains('active'), false,
    'Keep the selected tab when the September response arrives in October');

  assert.equal(requests.some((request) => (
    request.url === '/api/months/2026-09' && request.method === 'PUT'
      && request.body.data.result
  )), false, 'Only the calculate-and-save endpoint persists the result');
});

test('The server revision check rejects a stale result after an input changes', async () => {
  const calculation = deferred();
  const initialState = { version: 1, year: 2026, month: 9, itineraryByMonth: {
    '2026-09': { Shenzhen: [{ start: '2026-09-01', end: '2026-09-02' }] },
  } };
  const { app, requests } = createApp({
    state: initialState,
    monthlyBudget: () => calculation.promise,
  });
  await app.init();
  const pending = app.calculate();
  await waitFor(() => requests.some((request) => request.url.endsWith('/calculate')));
  app.state.region = 'Overseas';
  await app.saveMonthlyState();
  calculation.resolve({
    summary: {
      '计算月份': '2026-09',
      '居住区域': 'Mainland',
      '总预算(人民币)': 123,
      '可变费用合计(人民币)': 123,
      '固定费用合计(人民币)': 0,
      '额外预算合计(人民币)': 0,
    },
    daily_details: [], fixed_details: [], extra_details: [], warnings: [],
  });
  assert.equal(await pending, false);

  const saved = app.state.monthsByKey['2026-09'];
  assert.equal(saved.options.region, 'Overseas');
  assert.equal(saved.result, null);
});
