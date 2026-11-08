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
  assert.equal(result.stale, true, '输入变化后已保存结果必须标记为 stale');
  assert.match(result.staleReason, reasonPattern);
  assert.equal(app.state.calcResult, result, '结果页应指向同一份已过期结果');

  app.renderResult();
  assert.match(doc.querySelector('#result-meta').textContent, /旧结果/);
  assert.match(doc.querySelector('#result-warnings').textContent, /请重新计算/);
  assert.deepEqual(Array.from(app.collectAnalysisMonths()), [], '月度比较不得纳入 stale 结果');
}

test('当前月已有结果时，修改预算标准会标记旧结果并从月度比较排除', async () => {
  const { doc, app } = await initialized();
  assert.equal(app.collectAnalysisMonths().length, 1, '变更前当前月应可比较');

  const input = doc.querySelector('#variable-standards-table input[data-cat="variable"][data-loc="Shenzhen"]');
  assert.ok(input);
  input.value = '99';
  input.dispatchEvent({ type: 'input', bubbles: true, target: input });

  assertStaleResult(doc, app, /预算标准|计算选项/);
});

test('当前月已有结果时，修改行程会标记旧结果并从月度比较排除', async () => {
  const { doc, app } = await initialized();
  app.addRange('Shenzhen', '2026-09-03', '2026-09-04');

  assert.equal(app.state.monthsByKey[MONTH].itinerary.Shenzhen.length, 2);
  assert.deepEqual(
    JSON.parse(JSON.stringify(app.state.monthsByKey[MONTH].itinerary.Shenzhen[1])),
    { start: '2026-09-03', end: '2026-09-04' },
  );
  assertStaleResult(doc, app, /行程|计算选项/);
});

test('删除月份的 revision DELETE 失败时本地实体和页面保持不变', async () => {
  const quietConsole = { log() {}, info() {}, warn() {}, error() {} };
  const { doc, app, requests, storage } = await initialized({ statePutFailure: true, console: quietConsole });
  const before = JSON.parse(JSON.stringify(app.snapshotBundle()));
  assert.match(doc.querySelector('#result-summary').textContent, /¥ 1,000\.00/);

  await app.deleteMonthData(MONTH);

  const after = JSON.parse(JSON.stringify(app.snapshotBundle()));
  assert.deepEqual(after.months, before.months, 'DELETE 失败前不应先改动本地实体');
  assert.equal(app.state.region, 'Overseas');
  assert.equal(app.state.includeTravel, true);
  assert.equal(app.state.standards.variable.Shenzhen.CNY, 90);
  assert.equal(app.state.calcResult.summary['总预算(人民币)'], 1000);
  assert.match(doc.querySelector('#result-summary').textContent, /¥ 1,000\.00/, '结果页应恢复删除前内容');
  assert.match(doc.querySelector('#toast').textContent, /删除.*失败/);

  const stateDelete = requests.find((item) => item.url === `/api/months/${MONTH}` && item.method === 'DELETE');
  assert.ok(stateDelete, '应向月份实体端点提交带 revision 的 DELETE');
  assert.equal(stateDelete.body.base_revision, 1);
  assert.equal(requests.some((item) => item.url === '/api/data/rates/delete'), false,
    '状态删除失败后不应继续删汇率缓存');

  const cached = JSON.parse(storage.get('budget-web-state-v2'));
  assert.deepEqual(cached.months, before.months, 'localStorage v2 镜像也必须保持原实体');
});

test('时间段列出全部已保存月份并用滚动列表标记待计算与过期结果', async () => {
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
  assert.equal(app.collectAnalysisMonths().length, 6, '图表仍只消费有效且未过期的结果');
  app.renderAnalysis();
  assert.equal(doc.querySelectorAll('[data-analysis-range-options="from"] .analysis-range-option').length, 9);
  assert.match(doc.querySelector('[data-analysis-range-label="to"]').textContent, /2026年11月.*待计算/);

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
