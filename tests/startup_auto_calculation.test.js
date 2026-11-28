'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { createApp } = require('./helpers/dom-stub.js');

function currentMonthState() {
  const now = new Date();
  const key = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
  return {
    version: 1,
    year: now.getFullYear(),
    month: now.getMonth() + 1,
    itineraryByMonth: {
      [key]: { Shenzhen: [{ start: `${key}-01`, end: `${key}-02` }] },
    },
    optionsByMonth: {
      [key]: { region: 'Mainland', includeTravel: false, travelSelected: null },
    },
    annualBudgetsByYear: {
      [String(now.getFullYear())]: { CNY: 1000, HKD: 200, USD: 300, THB: 999 },
    },
    overridesByMonth: {},
    resultsByMonth: {},
    subscriptionsByMonth: {},
    annualResultsByYear: {},
    assetPortfoliosById: {},
  };
}

test('At startup, update annual and planned monthly budgets without confirmation or a tab change', async () => {
  const now = new Date();
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, '0');
  const { doc, app, requests } = createApp({
    autoCalculations: true,
    state: currentMonthState(),
    annualRates: {
      year,
      start_date: `${year}-01-01`,
      requested_through: `${year}-11-01`,
      observed_through: `${year}-10-30`,
      stats: {
        CNY: { average: 1, observation_count: 1 },
        HKD: { average: 0.92, observation_count: 210 },
        USD: { average: 7.1, observation_count: 210 },
      },
      errors: {}, complete: true,
    },
    annualBudget: ({ body }) => ({
      year: body.year,
      start_date: `${year}-01-01`,
      requested_through: `${year}-11-01`,
      observed_through: `${year}-10-30`,
      summary: { '全年预算合计(人民币)': 3314 },
      details: Object.entries(body.amounts).map(([currency, amount]) => ({
        currency, amount, average_rate: currency === 'CNY' ? 1 : (currency === 'HKD' ? 0.92 : 7.1),
        observation_count: currency === 'CNY' ? 1 : 210,
        cny_amount: currency === 'CNY' ? amount : amount * (currency === 'HKD' ? 0.92 : 7.1),
      })),
      errors: {},
    }),
    monthlyBudget: {
      summary: {
        '可变费用合计(人民币)': 200,
        '固定费用合计(人民币)': 100,
        '额外预算合计(人民币)': 0,
        '总预算(人民币)': 300,
      },
      daily_details: [], fixed_details: [], extra_details: [], warnings: [],
    },
  });

  await app.init();

  const annual = requests.find((item) => item.url === '/api/annual-budget');
  const monthly = requests.find((item) => item.url === `/api/months/${year}-${month}/calculate`);
  assert.ok(requests.some((item) => item.url.startsWith('/api/annual-rates?')));
  assert.ok(annual, 'Calculate the annual budget automatically at startup');
  assert.deepEqual(Object.keys(annual.body.amounts).sort(), ['CNY', 'HKD', 'USD']);
  assert.equal('THB' in annual.body.amounts, false, 'Exclude unsupported currencies from legacy annual data');
  assert.ok(monthly, 'Calculate the monthly budget automatically when there is an itinerary');
  assert.equal(doc.querySelector('#chk-standards-confirmed'), null, 'Standards confirmation should be absent from the UI');
  assert.equal(app.state.activeSection, 'budget');
  assert.equal(app.state.activeBudgetTab, 'standards', 'Automatic updates should keep the current tab');
  app.openSection('dashboard');
  assert.equal(doc.querySelector('.dashboard-nav-item[data-dashboard-tab="rates"]'), null);
  assert.equal(doc.querySelector('#tab-rates'), null);
  assert.equal(Object.prototype.hasOwnProperty.call(app.state, 'ratesData'), false);
});

test('The month comparison chart shows complete month data in its tooltip', async () => {
  const state = currentMonthState();
  state.resultsByMonth = {
    '2026-03': {
      summary: { '总预算(人民币)': 4335.81 }, region: 'Overseas', includeTravel: true,
    },
  };
  state.optionsByMonth = {
    ...state.optionsByMonth,
    '2026-03': { region: 'Overseas', includeTravel: true },
  };
  const { doc, app } = createApp({ state });
  await app.init();
  app.openSection('dashboard');

  assert.equal(doc.querySelector('#analysis-data-table'), null);
  const chart = doc.querySelector('#analysis-chart');
  const tooltip = chart.__chartOption.tooltip.formatter([{ dataIndex: 0 }]);
  assert.match(tooltip, /Mar 2026/);
  assert.match(tooltip, /4,335\.81/);
  assert.match(tooltip, /Overseas/);
  assert.match(tooltip, /With travel/);
});

test('Startup skips calculation and creation for empty months without an itinerary', async () => {
  const now = new Date();
  const state = {
    version: 1,
    year: now.getFullYear(),
    month: now.getMonth() + 1,
    itineraryByMonth: {},
    optionsByMonth: {},
    overridesByMonth: {},
    resultsByMonth: {},
    subscriptionsByMonth: {},
    annualBudgetsByYear: {},
    annualResultsByYear: {},
    assetPortfoliosById: {},
  };
  const { app, requests } = createApp({ autoCalculations: true, state });

  await app.init();

  assert.equal(requests.some((item) => /\/api\/months\/[^/]+\/calculate$/.test(item.url)), false);
  assert.equal(Object.keys(app.state.monthsByKey).length, 0);
  assert.equal(requests.some((item) => /\/api\/months\/[^/]+\/ensure$/.test(item.url)), false);
});
