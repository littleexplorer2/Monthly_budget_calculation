'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { createApp, defaultStateFixture } = require('./helpers/dom-stub.js');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const MONTH = '2026-09';

function savedResult() {
  return {
    summary: {
      '计算月份': '2026年9月',
      '居住区域': 'Overseas',
      '可变费用合计(人民币)': 800,
      '固定费用合计(人民币)': 200,
      '额外预算合计(人民币)': 0,
      '总预算(人民币)': 1000,
    },
    daily_details: [],
    fixed_details: [],
    extra_details: [],
    warnings: [],
    savedAt: '2026/9/20 10:00:00',
    region: 'Overseas',
    includeTravel: true,
    budgetModel: 'subscription-fixed-monthly-equivalent-v2',
    stale: false,
  };
}

function stateWithSavedMonth() {
  return {
    version: 1,
    year: 2026,
    month: 9,
    itineraryByMonth: {
      [MONTH]: { Shenzhen: [{ start: '2026-09-01', end: '2026-09-02' }] },
    },
    optionsByMonth: {
      [MONTH]: { region: 'Overseas', includeTravel: true, travelSelected: null },
    },
    overridesByMonth: {
      [MONTH]: { variable: { Shenzhen: { CNY: 90 } } },
    },
    resultsByMonth: { [MONTH]: savedResult() },
  };
}

async function initialized(options = {}) {
  const created = createApp({ state: stateWithSavedMonth(), ...options });
  await created.app.init();
  await sleep(20);
  return created;
}

function assertStaleResult(doc, app, reasonPattern) {
  const result = app.state.monthsByKey[MONTH].result;
  assert.equal(result.stale, true, 'Mark the saved result stale when inputs change');
  assert.match(result.staleReason, reasonPattern);
  assert.equal(app.state.calcResult, result, 'The results page should use the same stale result');

  app.renderResult();
  assert.match(doc.querySelector('#result-meta').textContent, /This result was saved before the inputs changed/);
  assert.match(doc.querySelector('#result-warnings').textContent, /Saved result needs recalculation/);
  assert.deepEqual(Array.from(app.collectAnalysisMonths()), [], 'Exclude stale results from month comparisons');
}

test('Changing a budget standard marks the current result stale and removes it from month comparisons', async () => {
  const { doc, app } = await initialized();
  assert.equal(app.collectAnalysisMonths().length, 1, 'The current month should appear in comparisons before the edit');

  const input = doc.querySelector('#variable-standards-table input[data-cat="variable"][data-loc="Shenzhen"]');
  assert.ok(input);
  input.value = '99';
  input.dispatchEvent({ type: 'input', bubbles: true, target: input });

  assertStaleResult(doc, app, /Budget standards|calculation options/);
});

test('Changing the itinerary marks the current result stale and removes it from month comparisons', async () => {
  const { doc, app } = await initialized();
  app.addRange('Shenzhen', '2026-09-03', '2026-09-04');

  assert.equal(app.state.monthsByKey[MONTH].itinerary.Shenzhen.length, 2);
  assert.deepEqual(
    JSON.parse(JSON.stringify(app.state.monthsByKey[MONTH].itinerary.Shenzhen[1])),
    { start: '2026-09-03', end: '2026-09-04' },
  );
  assertStaleResult(doc, app, /itinerary|calculation options/i);
});

test('A failed month DELETE with a revision preserves local records and the rendered result', async () => {
  const quietConsole = { log() {}, info() {}, warn() {}, error() {} };
  const { doc, app, requests, storage } = await initialized({ statePutFailure: true, console: quietConsole });
  const before = JSON.parse(JSON.stringify(app.snapshotBundle()));
  assert.match(doc.querySelector('#result-summary').textContent, /¥ 1,000\.00/);

  await app.deleteMonthData(MONTH);

  const after = JSON.parse(JSON.stringify(app.snapshotBundle()));
  assert.deepEqual(after.months, before.months, 'A failed DELETE should preserve local records');
  assert.equal(app.state.region, 'Overseas');
  assert.equal(app.state.includeTravel, true);
  assert.equal(app.state.standards.variable.Shenzhen.CNY, 90);
  assert.equal(app.state.calcResult.summary['总预算(人民币)'], 1000);
  assert.match(doc.querySelector('#result-summary').textContent, /¥ 1,000\.00/, 'The results page should keep the result shown before deletion');
  assert.match(doc.querySelector('#toast').textContent, /Could not delete/);

  const stateDelete = requests.find((item) => item.url === `/api/months/${MONTH}` && item.method === 'DELETE');
  assert.ok(stateDelete, 'Send a DELETE with the revision to the month endpoint');
  assert.equal(stateDelete.body.base_revision, 1);
  assert.equal(requests.some((item) => item.url === '/api/data/rates/delete'), false,
    'Keep the rate cache after a failed month deletion');

  const cached = JSON.parse(storage.get('budget-web-state-v2'));
  assert.deepEqual(cached.months, before.months, 'Keep the original v2 record in localStorage');
});

test('The date range list includes all saved months and marks pending or stale results', async () => {
  const state = {
    version: 1,
    year: 2026,
    month: 11,
    itineraryByMonth: {},
    optionsByMonth: {},
    overridesByMonth: {},
    resultsByMonth: {},
  };
  for (let month = 3; month <= 11; month += 1) {
    const key = `2026-${String(month).padStart(2, '0')}`;
    state.optionsByMonth[key] = { region: 'Mainland', includeTravel: false, travelSelected: null };
    if (month <= 8) {
      state.resultsByMonth[key] = {
        ...savedResult(),
        summary: { ...savedResult().summary, '总预算(人民币)': month * 100 },
        stale: false,
      };
    } else if (month === 9) {
      state.resultsByMonth[key] = { ...savedResult(), stale: true };
    }
  }
  const { doc, app } = createApp({ state });
  await app.init();

  const rangeMonths = app.collectAnalysisRangeMonths();
  assert.equal(rangeMonths.length, 9);
  assert.deepEqual(rangeMonths.map((row) => row.key), [
    '2026-03', '2026-04', '2026-05', '2026-06', '2026-07',
    '2026-08', '2026-09', '2026-10', '2026-11',
  ]);
  assert.equal(rangeMonths.find((row) => row.key === '2026-09').status, 'stale');
  assert.equal(rangeMonths.find((row) => row.key === '2026-10').status, 'pending');
  assert.equal(app.collectAnalysisMonths().length, 6, 'The chart uses only valid, current results');
  app.renderAnalysis();
  assert.equal(doc.querySelectorAll('[data-analysis-range-options="from"] .analysis-range-option').length, 9);
  assert.match(doc.querySelector('[data-analysis-range-label="to"]').textContent, /Nov 2026.*Pending/);

  assert.equal(app.selectAnalysisRange('from', '2026-10'), true);
  assert.equal(doc.querySelector('#analysis-from').value, '2026-10');
  assert.equal(doc.querySelector('#analysis-to').value, '2026-11');
  assert.equal(doc.querySelector('#analysis-month-count').textContent, '0');

  const options = doc.querySelector('[data-analysis-range-options="from"]');
  const first = options.querySelector('.analysis-range-option');
  first.focus();
  let prevented = false;
  app.handleAnalysisRangeKeydown({
    target: first, key: 'End', preventDefault() { prevented = true; },
  });
  assert.equal(doc.activeElement, options.querySelectorAll('.analysis-range-option').at(-1));
  assert.equal(prevented, true);
});
