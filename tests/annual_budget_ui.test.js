'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { createApp } = require('./helpers/dom-stub.js');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(predicate, message) {
  for (let i = 0; i < 50; i++) {
    if (predicate()) return;
    await sleep(5);
  }
  assert.fail(message);
}

function annualRatesFixture(year) {
  return {
    year,
    start_date: `${year}-01-01`,
    requested_through: `${year}-09-28`,
    observed_through: `${year}-09-25`,
    source: 'Yahoo Finance',
    price_field: 'Close',
    non_trading_days: 'excluded',
    stats: {
      CNY: { average: 1, observation_count: 190, first_date: `${year}-01-02`, last_date: `${year}-09-25` },
      HKD: { average: 0.912345, observation_count: 188, first_date: `${year}-01-02`, last_date: `${year}-09-25` },
      USD: { average: 7.123456, observation_count: 187, first_date: `${year}-01-02`, last_date: `${year}-09-25` },
      TWD: { average: 0.223344, observation_count: 186, first_date: `${year}-01-02`, last_date: `${year}-09-25` },
      THB: { average: 0.201234, observation_count: 185, first_date: `${year}-01-02`, last_date: `${year}-09-25` },
    },
    errors: {},
    complete: true,
  };
}

function annualRow(doc, currency) {
  return doc.querySelector(`#annual-budget-rows tr[data-annual-row="${currency}"]`);
}

function annualInput(doc, currency) {
  return doc.querySelector(`#annual-budget-rows input[data-annual-currency="${currency}"]`);
}

async function initializedApp(options = {}) {
  const created = createApp(options);
  await created.app.init();
  await sleep(20);
  return created;
}

test('Annual rates show the mean of trading-day closes, observation counts, and date range', async () => {
  const year = new Date().getFullYear();
  const fixture = annualRatesFixture(year);
  const { doc, app, requests } = await initializedApp({ annualRates: fixture });

  app.state.annualYear = year;
  app.renderAnnualBudget();
  const yearOptions = doc.querySelectorAll('#annual-year option').map((option) => option.getAttribute('value'));
  assert.ok(yearOptions.includes(String(year - 1)), 'New profiles can create a budget for a past year');
  assert.ok(yearOptions.includes('2000'), 'The year picker should include the earliest supported year');
  await app.loadAnnualRates();

  const usd = annualRow(doc, 'USD');
  assert.ok(usd, 'The currency registry includes a USD row');
  assert.equal(usd.querySelector('[data-annual-rate]').textContent, '7.123456');
  assert.match(usd.textContent, /187 days/, 'Count observed closes on trading days only');
  assert.match(doc.querySelector('#annual-budget-range').textContent, new RegExp(`${year}-01-01`));
  assert.match(doc.querySelector('#annual-budget-range').textContent, new RegExp(`${year}-09-25`));
  assert.match(doc.querySelector('#annual-budget-note').textContent, /closing rates from trading days only/);

  const request = requests.find((item) => item.url.startsWith('/api/annual-rates?'));
  assert.ok(request, 'Fetch annual closing rates');
  assert.equal(request.method, 'GET');
  assert.match(request.url, new RegExp(`year=${year}`));
  assert.match(decodeURIComponent(request.url), /currencies=CNY,HKD,USD/);
  assert.equal(doc.querySelectorAll('#annual-budget-rows tr').length, 3, 'The annual budget shows only CNY, HKD, and USD');
  assert.equal(annualRow(doc, 'THB'), null);
  assert.equal(annualRow(doc, 'TWD'), null);
});

test('Editing an annual amount keeps the focused input and invalidates the old result', async () => {
  const year = new Date().getFullYear();
  const { doc, app, requests } = await initializedApp({ annualRates: annualRatesFixture(year) });
  app.state.annualYear = year;
  app.state.annualResultsByYear[String(year)] = {
    summary: { '全年预算合计(人民币)': 100 },
    details: [{ currency: 'USD', amount: 10, average_rate: 7.123456, cny_amount: 71.23 }],
  };
  app.renderAnnualBudget();
  await app.loadAnnualRates();

  const input = annualInput(doc, 'USD');
  assert.ok(input);
  input.focus();
  let typed = '';
  for (const digit of '2500') {
    typed += digit;
    input.value = typed;
    input.dispatchEvent({ type: 'input', bubbles: true, target: input });
    assert.equal(annualInput(doc, 'USD'), input, 'Keep the same input node while typing');
    assert.equal(doc.activeElement, input, 'Keep the input focused while typing');
  }

  assert.equal(app.state.annualBudgetsByYear[String(year)].USD, 2500);
  assert.equal(app.state.annualResultsByYear[String(year)].stale, true,
    'Mark the result stale so an empty merge cannot restore the old total');
  assert.equal(doc.querySelector('#annual-budget-status').textContent, 'Recalculate');
  assert.equal(doc.querySelector('#annual-budget-total').textContent, '¥ —');

  await sleep(350);
  const stateWrite = [...requests].reverse()
    .find((item) => item.url === '/api/global' && item.method === 'PUT');
  assert.ok(stateWrite, 'An amount edit should trigger the shared state PUT');
  assert.equal(stateWrite.body.data.annualResultsByYear[String(year)].stale, true,
    'The state PUT must include the stale flag because an empty map keeps the previous result');
  const roundTrip = JSON.parse(JSON.stringify(app.snapshotBundle()));
  app.applyBundle(roundTrip);
  app.state.annualYear = year;
  app.renderAnnualBudget();
  assert.equal(doc.querySelector('#annual-budget-total').textContent, '¥ —', 'Reload should keep the old total hidden');
});

test('Display the legacy annual mismatch reason in English while preserving the saved text', async () => {
  const year = new Date().getFullYear();
  const { doc, app } = await initializedApp({ annualRates: annualRatesFixture(year) });
  const staleReason = '年度结果与当前三币种输入不一致，请重新计算';
  app.state.annualYear = year;
  app.state.annualResultsByYear[String(year)] = { stale: true, staleReason };

  app.renderAnnualBudget();

  assert.equal(
    doc.querySelector('#annual-budget-meta').textContent,
    'The annual result no longer matches the three currency amounts. Recalculate to update.',
  );
  assert.equal(app.snapshotBundle().global.annualResultsByYear[String(year)].staleReason, staleReason);
});

test('Render the calculated total after the POST and save the compact result through the state PUT', async () => {
  const year = new Date().getFullYear();
  const averages = { CNY: 1, HKD: 0.912345, USD: 7.123456, TWD: 0.223344, THB: 0.201234 };
  const { doc, app, requests } = await initializedApp({
    annualRates: annualRatesFixture(year),
    annualBudget: ({ body }) => {
      const details = Object.entries(body.amounts).sort().map(([currency, amount]) => ({
        currency,
        amount,
        average_rate: averages[currency],
        cny_amount: Math.round(amount * averages[currency] * 100) / 100,
      }));
      const total = details.reduce((sum, row) => sum + row.cny_amount, 0);
      return {
        year: body.year,
        start_date: `${year}-01-01`,
        requested_through: `${year}-09-28`,
        observed_through: `${year}-09-25`,
        summary: { '全年预算合计(人民币)': Math.round(total * 100) / 100 },
        details,
        errors: {},
        series: { USD: [7.1, 7.2] },
        rates: { USD: [7.1, 7.2] },
      };
    },
  });

  app.state.annualYear = year;
  app.renderAnnualBudget();
  await app.loadAnnualRates();

  const cny = annualInput(doc, 'CNY');
  const usd = annualInput(doc, 'USD');
  cny.value = '1000';
  cny.dispatchEvent({ type: 'input', bubbles: true, target: cny });
  usd.value = '1000';
  usd.dispatchEvent({ type: 'input', bubbles: true, target: usd });

  await app.calculateAnnualBudget();

  const calculateRequest = requests.find((item) => item.url === '/api/annual-budget');
  assert.ok(calculateRequest);
  assert.equal(calculateRequest.method, 'POST');
  assert.equal(calculateRequest.body.year, year);
  assert.equal(calculateRequest.body.amounts.CNY, 1000);
  assert.equal(calculateRequest.body.amounts.USD, 1000);
  assert.equal(calculateRequest.body.amounts.HKD, 0, 'Amounts omitted by the user default to zero in the normalized request');

  assert.equal(doc.querySelector('#annual-budget-total').textContent, '¥ 8,123.46');
  assert.equal(annualRow(doc, 'USD').querySelector('[data-annual-cny]').textContent, '¥ 7,123.46');
  assert.equal(app.state.annualBudgetsByYear[String(year)].USD, 1000);
  assert.equal(app.state.annualResultsByYear[String(year)].summary['全年预算合计(人民币)'], 8123.46);
  assert.equal('series' in app.state.annualResultsByYear[String(year)], false, 'Exclude raw quotes from saved state');
  assert.equal('rates' in app.state.annualResultsByYear[String(year)], false, 'Exclude raw rates from saved state');

  const stateWrites = requests.filter((item) => item.url === '/api/global' && item.method === 'PUT');
  assert.equal(stateWrites.length, 1, 'An explicit calculation should send one final state PUT');
  const saved = stateWrites[0].body.data;
  assert.equal(saved.annualBudgetsByYear[String(year)].USD, 1000);
  assert.equal(saved.annualResultsByYear[String(year)].summary['全年预算合计(人民币)'], 8123.46);
  assert.equal('series' in saved.annualResultsByYear[String(year)], false);
  assert.equal('rates' in saved.annualResultsByYear[String(year)], false);
  for (const field of ['itinerary', 'options', 'standards', 'subscriptions', 'result']) {
    assert.equal(field in saved, false, `Annual saves should exclude the monthly ${field} field`);
  }
  assert.deepEqual(JSON.parse(JSON.stringify(app.snapshotBundle().global.annualBudgetsByYear[String(year)])), saved.annualBudgetsByYear[String(year)]);
});

test('Changing the year requests new rates and ignores the previous in-flight response', async () => {
  const currentYear = new Date().getFullYear();
  const nextYear = currentYear - 1;
  const resolvers = new Map();
  const { doc, app, requests } = await initializedApp({
    annualRates: (request) => new Promise((resolve) => {
      const year = Number(new URL(`http://test${request.url}`).searchParams.get('year'));
      resolvers.set(year, resolve);
    }),
  });

  app.state.annualYear = currentYear;
  app.state.annualBudgetsByYear[String(nextYear)] = { USD: 0 };
  app.renderAnnualBudget();
  const oldRequest = app.loadAnnualRates();
  await waitFor(() => resolvers.has(currentYear), 'Expected a rate request for the current year');

  const yearSelect = doc.querySelector('#annual-year');
  yearSelect.value = String(nextYear);
  yearSelect.dispatchEvent({ type: 'change', bubbles: true, target: yearSelect });
  await waitFor(() => resolvers.has(nextYear), 'Expected a rate request for the newly selected year');

  resolvers.get(currentYear)(annualRatesFixture(currentYear));
  await oldRequest;
  assert.notEqual(app.state.annualRatesYear, String(currentYear), 'Ignore a previous year response after changing the selection');
  assert.equal(app.state.annualYear, nextYear);
  assert.equal(app.state.annualLoading, true, 'Keep loading while the new year request is pending');

  const newFixture = annualRatesFixture(nextYear);
  newFixture.stats.USD.average = 6.54321;
  resolvers.get(nextYear)(newFixture);
  await waitFor(() => !app.state.annualLoading, 'The new year rate request should finish');

  assert.equal(app.state.annualRatesYear, String(nextYear));
  assert.equal(app.state.annualRatesData.year, nextYear);
  assert.equal(annualRow(doc, 'USD').querySelector('[data-annual-rate]').textContent, '6.543210');
  const rateRequests = requests.filter((item) => item.url.startsWith('/api/annual-rates?'));
  assert.equal(rateRequests.length, 2);
  assert.match(rateRequests[0].url, new RegExp(`year=${currentYear}`));
  assert.match(rateRequests[1].url, new RegExp(`year=${nextYear}`));
});

test('Show the rates used for the total and mark that result stale after a manual refresh', async () => {
  const year = new Date().getFullYear();
  const fixture = annualRatesFixture(year);
  const { doc, app, requests } = await initializedApp({ annualRates: fixture });
  app.state.annualYear = year;
  app.state.annualResultsByYear[String(year)] = {
    year,
    start_date: fixture.start_date,
    requested_through: fixture.requested_through,
    observed_through: fixture.observed_through,
    summary: { '全年预算合计(人民币)': 700 },
    details: [{
      currency: 'USD', amount: 100, average_rate: 7,
      observation_count: 180, first_date: `${year}-01-02`,
      last_date: fixture.observed_through, cny_amount: 700,
    }],
    errors: {},
  };
  app.state.annualRatesData = fixture;
  app.state.annualRatesYear = String(year);
  app.renderAnnualBudget();

  assert.equal(annualRow(doc, 'USD').querySelector('[data-annual-rate]').textContent, '7.000000',
    'Show the rates from the calculation snapshot next to a valid total');
  assert.equal(doc.querySelector('#annual-budget-total').textContent, '¥ 700.00');

  await app.loadAnnualRates(true);
  assert.equal(app.state.annualResultsByYear[String(year)].stale, true);
  assert.equal(doc.querySelector('#annual-budget-total').textContent, '¥ —');
  assert.equal(doc.querySelector('#annual-budget-status').textContent, 'Recalculate');

  await sleep(350);
  const stateWrite = [...requests].reverse()
    .find((item) => item.url === '/api/global' && item.method === 'PUT');
  assert.ok(stateWrite);
  assert.equal(stateWrite.body.data.annualResultsByYear[String(year)].stale, true);
  assert.match(
    stateWrite.body.data.annualResultsByYear[String(year)].staleReason,
    /refreshed manually/,
  );
});

test('An annual rate refresh disables and blocks calculation', async () => {
  const year = new Date().getFullYear();
  const { doc, app, requests } = await initializedApp({ annualRates: annualRatesFixture(year) });
  app.state.annualYear = year;
  app.state.annualLoading = true;
  app.renderAnnualBudget();

  assert.equal(doc.querySelector('#btn-calculate-annual').disabled, true);
  await app.calculateAnnualBudget();
  assert.equal(requests.some((item) => item.url === '/api/annual-budget'), false);
  assert.match(doc.querySelector('#toast').textContent, /still refreshing/);
});

test('A partial forced refresh preserves the existing valid annual total', async () => {
  const year = new Date().getFullYear();
  const fixture = annualRatesFixture(year);
  const failedRefresh = {
    ...fixture,
    stats: { CNY: fixture.stats.CNY },
    errors: { USD: 'Network unreachable' },
    complete: false,
  };
  const { doc, app, requests } = await initializedApp({
    annualRates: (request) => (request.url.includes('refresh=true') ? failedRefresh : fixture),
  });
  app.state.annualYear = year;
  app.state.annualResultsByYear[String(year)] = {
    year,
    start_date: fixture.start_date,
    requested_through: fixture.requested_through,
    observed_through: fixture.observed_through,
    summary: { '全年预算合计(人民币)': 700 },
    details: [{
      currency: 'USD', amount: 100, average_rate: 7,
      observation_count: 180, first_date: `${year}-01-02`,
      last_date: fixture.observed_through, cny_amount: 700,
    }],
    errors: {},
  };
  app.renderAnnualBudget();

  await app.loadAnnualRates(true);

  assert.equal(app.state.annualResultsByYear[String(year)].stale, undefined);
  assert.equal(doc.querySelector('#annual-budget-total').textContent, '¥ 700.00');
  assert.match(doc.querySelector('#toast').textContent, /Rate refresh incomplete/);
  assert.equal(
    requests.filter((item) => item.url === '/api/global' && item.method === 'PUT').length,
    0,
    'A failed refresh should keep the saved annual result valid',
  );
});

test('Typing during an annual request keeps the new amounts and discards the outdated total', async () => {
  const year = new Date().getFullYear();
  let finish;
  const { app, doc } = await initializedApp({
    annualBudget: () => new Promise((resolve) => { finish = resolve; }),
  });
  app.renderAnnualBudget();
  const input = annualInput(doc, 'CNY');
  input.value = '10';
  input.dispatchEvent({ type: 'input', bubbles: true });
  const pending = app.calculateAnnualBudget({ automatic: true });
  await waitFor(() => !!finish, 'Expected an annual request');
  input.value = '20';
  input.dispatchEvent({ type: 'input', bubbles: true });
  finish({ year, summary: { '全年预算合计(人民币)': 10 }, details: [] });
  assert.equal(await pending, false);
  assert.equal(app.state.annualBudgetsByYear[year].CNY, 20);
  assert.equal(input.value, '20');
  assert.notEqual(doc.querySelector('#annual-budget-status').textContent, 'Calculated');
});
