'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createApp, defaultStateFixture, defaultMetaFixture } = require('./helpers/dom-stub');

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function cachedEntity(month) {
  const meta = defaultMetaFixture();
  return {
    schemaVersion: 2,
    month,
    revision: 0,
    updatedAt: '2026-09-01T00:00:00Z',
    itinerary: { Shenzhen: [{ start: `${month}-01`, end: `${month}-02` }] },
    options: { region: 'Mainland', includeTravel: false, travelSelected: null },
    standards: {
      _snapshot: true,
      variable: meta.default_standards.variable,
      travel: meta.default_standards.travel,
      custom_locations: [], custom_currencies: {},
      _locations: meta.locations,
      _location_names: meta.location_names,
      _currency_names: meta.currency_names,
    },
    subscriptions: { items: [], retiredIds: [] },
    result: null,
  };
}

test('Initializing and displaying a blank month keeps it unsaved', async () => {
  const { app, requests } = createApp();
  await app.init();

  assert.deepEqual(Object.keys(app.state.monthsByKey), []);
  assert.equal(requests.some((request) => (
    request.url.includes('/api/months/') && ['POST', 'PUT'].includes(request.method)
  )), false);
});

test('The first edit in a blank month requires confirmation and Cancel discards the revision 0 draft', async () => {
  const prompts = [];
  const { app, requests } = createApp({
    confirm: (message) => { prompts.push(message); return false; },
  });
  await app.init();

  app.addRange('Shenzhen', '2026-09-01', '2026-09-02');
  await wait(450);

  assert.deepEqual(prompts, ['Create budget data for 2026-09?']);
  assert.equal(app.state.monthsByKey['2026-09'], undefined);
  assert.equal(requests.some((request) => request.url === '/api/months/2026-09/ensure'), false);
  assert.equal(requests.some((request) => (
    request.url === '/api/months/2026-09' && request.method === 'PUT'
  )), false);
});

test('After the server returns, offer to sync v2 field edits saved in the browser during the outage', async () => {
  const local = defaultStateFixture();
  local.months['2026-09'] = cachedEntity('2026-09');
  local.dirty = { months: { '2026-09': ['itinerary'] }, global: [] };
  const { app, storage, requests } = createApp({ confirm: () => true });
  storage.set('budget-web-state-v2', JSON.stringify(local));
  storage.set('budget-web-state-v2-unsynced', '1');

  await app.init();

  assert.ok(app.state.monthsByKey['2026-09']);
  assert.equal(storage.has('budget-web-state-v2-unsynced'), false);
  assert.equal(requests.some((request) => (
    request.url === '/api/months/2026-09' && request.method === 'PUT'
      && request.body.data.itinerary.Shenzhen
  )), true);
});

test('Confirm before switching to an empty month and stay on the original month after Cancel', async () => {
  const prompts = [];
  const { app, requests } = createApp({
    confirm: (message) => { prompts.push(message); return false; },
  });
  await app.init();

  const changed = await app.changeMonth(1);

  assert.equal(changed, false);
  assert.deepEqual(prompts, ['Create budget data for 2026-10?']);
  assert.equal(app.state.year, 2026);
  assert.equal(app.state.month, 9);
  assert.deepEqual(Object.keys(app.state.monthsByKey), []);
  assert.equal(requests.some((request) => request.url.endsWith('/ensure')), false);
});

test('Call ensure after creation is confirmed and receive the complete target month record', async () => {
  const prompts = [];
  const { app, requests } = createApp({
    confirm: (message) => { prompts.push(message); return true; },
  });
  await app.init();

  const changed = await app.changeMonth(1);

  assert.equal(changed, true);
  assert.deepEqual(prompts, ['Create budget data for 2026-10?']);
  assert.equal(app.state.month, 10);
  assert.equal(app.state.monthsByKey['2026-10'].revision, 1);
  assert.equal(app.state.monthsByKey['2026-10'].standards._snapshot, true);
  assert.equal(app.state.monthsByKey['2026-09'], undefined, 'Leaving a blank month should keep it unsaved');
  assert.equal(requests.some((request) => (
    request.url === '/api/months/2026-10/ensure' && request.method === 'POST'
  )), true);
});

test('Switch directly to an existing month', async () => {
  const state = {
    version: 1, year: 2026, month: 9,
    resultsByMonth: { '2026-10': { summary: { '总预算(人民币)': 123 } } },
  };
  let confirmations = 0;
  const { app } = createApp({
    state,
    confirm: () => { confirmations += 1; return false; },
  });
  await app.init();

  assert.equal(await app.changeMonth(1), true);
  assert.equal(app.state.month, 10);
  assert.equal(confirmations, 0);
});
