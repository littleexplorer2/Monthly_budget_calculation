'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { createApp, defaultMetaFixture } = require('./helpers/dom-stub.js');

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Only the test fixture adapter reads the legacy v1 aggregate shape.
// After initialization, all assertions use v2 monthsByKey and global records.
function defaultStateFixture() {
  return {
    version: 1,
    year: 2026,
    month: 9,
    itineraryByMonth: {},
    optionsByMonth: {},
    overridesByMonth: {},
    resultsByMonth: {},
    subscriptionsByMonth: {},
    annualBudgetsByYear: {},
    annualResultsByYear: {},
    assetPortfoliosById: {},
  };
}

function monthEntity(app, key = '2026-09') {
  return app.state.monthsByKey[key];
}

function subscription(id, overrides = {}) {
  return {
    id,
    name: id,
    currency: 'USD',
    cycle: 'monthly',
    amount: 10,
    included: true,
    includeByDefault: true,
    appliesTo: { Mainland: true, Overseas: true },
    ...overrides,
  };
}

test('Included subscriptions drive the fixed budget by currency and spread annual payments over 12 months', async () => {
  const state = defaultStateFixture();
  state.subscriptionsByMonth['2026-09'] = {
    items: [
      subscription('monthly-usd'),
      subscription('yearly-hkd', {
        currency: 'HKD', cycle: 'yearly', amount: 1200,
        included: false, includeByDefault: false,
      }),
    ],
  };
  const { doc, app } = createApp({ state });
  await app.init();

  assert.deepEqual(JSON.parse(JSON.stringify(app.subscriptionTotals())), { CNY: 0, HKD: 0, USD: 10 });
  assert.equal(app.state.standards.fixed.Mainland.USD, 10);
  assert.equal(app.state.standards.fixed.Overseas.USD, 10);
  assert.equal(app.state.standards.extra.USD, 0);
  assert.equal(doc.querySelectorAll('#fixed-standards-table input[data-cat="fixed"]').length, 0,
    'Keep the fixed budget read-only so subscriptions remain the amount source');
  assert.equal(doc.querySelectorAll('#subscription-list .subscription-currency-card').length, 3,
    'Show CNY, HKD, and USD in separate columns');

  const yearly = doc.querySelector('[data-subscription-id="yearly-hkd"] input[data-subscription-field="included"]');
  yearly.checked = true;
  yearly.dispatchEvent({ type: 'change', bubbles: true, target: yearly });

  assert.equal(app.state.standards.fixed.Mainland.HKD, 100);
  assert.equal(app.state.standards.fixed.Overseas.HKD, 100);
  assert.equal(Object.hasOwn(monthEntity(app).standards, 'fixed'), false);
  assert.equal(Object.hasOwn(monthEntity(app).standards, 'extra'), false);
});

test('Typing queues subscription names and amounts for saving immediately', async () => {
  const state = defaultStateFixture();
  state.subscriptionsByMonth['2026-09'] = {
    items: [subscription('annual', { name: 'Previous name', currency: 'HKD', cycle: 'yearly', amount: 1200 })],
  };
  const { doc, app, requests } = createApp({ state });
  await app.init();

  const name = doc.querySelector('[data-subscription-id="annual"] input[data-subscription-field="name"]');
  name.focus();
  name.value = 'Annual membership';
  name.dispatchEvent({ type: 'input', bubbles: true, target: name });
  assert.equal(doc.querySelector('[data-subscription-id="annual"] input[data-subscription-field="name"]'), name,
    'Keep the active input node while typing');
  assert.equal(monthEntity(app).subscriptions.items[0].name, 'Annual membership');

  const amount = doc.querySelector('[data-subscription-id="annual"] input[data-subscription-field="amount"]');
  amount.value = '2400';
  amount.dispatchEvent({ type: 'input', bubbles: true, target: amount });
  assert.equal(app.state.standards.fixed.Mainland.HKD, 200);

  await wait(360);
  const writes = requests.filter((request) => request.url === '/api/months/2026-09' && request.method === 'PUT');
  assert.ok(writes.length > 0);
  const saved = writes.at(-1).body.data.subscriptions.items[0];
  assert.equal(saved.name, 'Annual membership');
  assert.equal(saved.amount, 2400);
});

test('A new month inherits default subscriptions and edits stay within that month', async () => {
  const meta = defaultMetaFixture();
  meta.default_subscriptions_configured = true;
  meta.default_subscriptions = [
    { id: 'keep', name: 'keep', currency: 'USD', cycle: 'monthly', amount: 10, includeByDefault: true },
    { id: 'skip', name: 'skip', currency: 'USD', cycle: 'monthly', amount: 10, includeByDefault: false },
  ];
  const state = defaultStateFixture();
  state.subscriptionsByMonth['2026-09'] = {
    items: [
      subscription('keep', { included: false, includeByDefault: true }),
      subscription('skip', { included: true, includeByDefault: false }),
    ],
  };
  const { doc, app } = createApp({ meta, state });
  await app.init();
  assert.equal(await app.navigateToMonth(2026, 10), true);

  const october = monthEntity(app, '2026-10').subscriptions;
  assert.deepEqual(JSON.parse(JSON.stringify(october.items.map((item) => [item.id, item.included]))), [
    ['keep', true],
  ]);
  assert.deepEqual(JSON.parse(JSON.stringify(october.retiredIds)), ['skip']);

  const keep = doc.querySelector('[data-subscription-id="keep"] input[data-subscription-field="included"]');
  keep.checked = false;
  keep.dispatchEvent({ type: 'change', bubbles: true, target: keep });

  assert.equal(monthEntity(app, '2026-10').subscriptions.items[0].included, false);
  assert.equal(monthEntity(app).subscriptions.items[0].included, false,
    'Keep September’s original unchecked value');
  assert.equal(monthEntity(app).subscriptions.items[1].included, true,
    'October edits should preserve September’s other entries');
});

test('First-time default subscription setup migrates entries from the old month into the draft', async () => {
  const meta = defaultMetaFixture();
  meta.default_subscriptions_configured = false;
  meta.default_subscriptions = [];
  const state = defaultStateFixture();
  state.subscriptionsByMonth['2026-09'] = {
    items: [
      subscription('keep', { name: 'Previous default entry', includeByDefault: true }),
      subscription('skip', { name: 'Previous non-default entry', includeByDefault: false }),
    ],
  };
  const { doc, app } = createApp({ meta, state });
  await app.init();

  doc.querySelector('#btn-defaults-modal').click();
  const keep = doc.querySelector(
    '[data-default-subscription-id="keep"] input[data-default-subscription-field="includeByDefault"]',
  );
  const skip = doc.querySelector(
    '[data-default-subscription-id="skip"] input[data-default-subscription-field="includeByDefault"]',
  );
  assert.ok(keep, 'Bring forward legacy entries still included by default');
  assert.equal(skip, null, 'Hide entries excluded by default in the default settings dialog');
  assert.equal(keep.checked, true);
  assert.equal(app.state.defaultsDraft.subscriptions.length, 2,
    'Keep hidden entries in the draft and preserve historical snapshots when saving');

  assert.equal(await app.navigateToMonth(2026, 10), true);
  assert.deepEqual(JSON.parse(JSON.stringify(monthEntity(app, '2026-10').subscriptions.items.map((item) => (
    [item.id, item.included]
  )))), [['keep', true]], 'Omit non-default entries from the new month');
  assert.deepEqual(JSON.parse(JSON.stringify(monthEntity(app, '2026-10').subscriptions.retiredIds)), ['skip']);
});

test('Each monthly subscription has independent default and current-month selections', async () => {
  const meta = defaultMetaFixture();
  meta.default_subscriptions_configured = true;
  meta.default_subscriptions = [
    { id: 'keep', name: 'Kept subscription', currency: 'USD', cycle: 'monthly', amount: 20, includeByDefault: true },
    { id: 'skip', name: 'Excluded for now', currency: 'HKD', cycle: 'yearly', amount: 600, includeByDefault: false },
  ];
  const state = defaultStateFixture();
  state.subscriptionsByMonth['2026-09'] = {
    items: [
      subscription('keep', { amount: 10, included: false, includeByDefault: false }),
      subscription('skip', { included: true, includeByDefault: true }),
    ],
  };
  const { doc, app } = createApp({ meta, state });
  await app.init();

  const row = doc.querySelector('[data-subscription-id="keep"]');
  const includeByDefault = row.querySelector('input[data-subscription-field="includeByDefault"]');
  const included = row.querySelector('input[data-subscription-field="included"]');
  assert.ok(includeByDefault && included, 'Show both independent checkboxes on each monthly subscription card');
  assert.match(row.textContent, /Include by default/);
  assert.match(row.textContent, /Include this month/);
  assert.equal(includeByDefault.checked, false);
  assert.equal(included.checked, false);

  included.checked = true;
  included.dispatchEvent({ type: 'change', bubbles: true, target: included });
  assert.equal(monthEntity(app).subscriptions.items[0].included, true);
  assert.equal(monthEntity(app).subscriptions.items[0].includeByDefault, false,
    'Changing this month’s inclusion should preserve the default for next month');

  const rerenderedDefault = doc.querySelector(
    '[data-subscription-id="keep"] input[data-subscription-field="includeByDefault"]',
  );
  rerenderedDefault.checked = true;
  rerenderedDefault.dispatchEvent({ type: 'change', bubbles: true, target: rerenderedDefault });
  assert.equal(monthEntity(app).subscriptions.items[0].included, true);
  assert.equal(monthEntity(app).subscriptions.items[0].includeByDefault, true,
    'Changing the default should preserve the current-month selection');

  doc.querySelector('#btn-defaults-modal').click();
  const defaultCheckbox = doc.querySelector(
    '[data-default-subscription-id="keep"] input[data-default-subscription-field="includeByDefault"]',
  );
  assert.ok(defaultCheckbox, 'Place the default checkbox in the Default Settings subscription section');
  assert.ok(doc.querySelector('.defaults-budget-section'));
  assert.ok(doc.querySelector('.defaults-subscriptions-section'));
  const defaultsBudget = doc.querySelector('.defaults-budget-section');
  assert.doesNotMatch(defaultsBudget.textContent,
    /Maintain daily fixed budgets and travel standards for each location|Daily fixed budgets by location \/ currency|Former variable budget|Daily budget × travel days/i);
  const addSettlement = defaultsBudget.querySelector('[data-action="add-std"][data-cat="variable"]');
  assert.ok(addSettlement.closest('.defaults-section-head'), 'Place Add Residence Location in the main heading row');

  assert.equal(await app.navigateToMonth(2026, 10), true);
  assert.deepEqual(JSON.parse(JSON.stringify(monthEntity(app, '2026-10').subscriptions.items.map((item) => (
    [item.id, item.name, item.amount, item.included]
  )))), [
    ['keep', 'Kept subscription', 20, true],
  ]);
  assert.deepEqual(JSON.parse(JSON.stringify(monthEntity(app, '2026-10').subscriptions.retiredIds)), ['skip']);
  assert.equal(monthEntity(app).subscriptions.items[0].included, true,
    'Creating October should preserve September’s own selection');
  assert.equal(monthEntity(app).subscriptions.items[0].amount, 10,
    'Keep September’s custom amount and inherit October’s default amount of 20');
});

test('Permanent cancellation preserves earlier months and blocks the default from reappearing later', async () => {
  const meta = defaultMetaFixture();
  meta.default_subscriptions_configured = true;
  meta.default_subscriptions = [
    { id: 'cancelled', name: 'Canceled service', currency: 'USD', cycle: 'monthly', amount: 20, includeByDefault: true },
  ];
  const state = defaultStateFixture();
  state.subscriptionsByMonth['2026-08'] = {
    items: [subscription('cancelled', { amount: 8 })],
  };
  state.subscriptionsByMonth['2026-09'] = {
    items: [subscription('cancelled', { amount: 9, included: true })],
  };
  state.subscriptionsByMonth['2026-10'] = {
    items: [subscription('cancelled', { amount: 10 })],
  };
  state.subscriptionsByMonth['2026-11'] = {
    items: [subscription('cancelled', { amount: 11 })],
  };
  const { doc, app } = createApp({ meta, state });
  await app.init();

  const checkbox = doc.querySelector(
    '[data-subscription-id="cancelled"] input[data-subscription-field="includeByDefault"]',
  );
  checkbox.checked = false;
  checkbox.dispatchEvent({ type: 'change', bubbles: true, target: checkbox });

  assert.equal(monthEntity(app, '2026-08').subscriptions.items[0].amount, 8);
  assert.equal(monthEntity(app).subscriptions.items[0].amount, 9);
  assert.equal(monthEntity(app).subscriptions.items[0].includeByDefault, false);
  for (const month of ['2026-10', '2026-11']) {
    assert.equal(monthEntity(app, month).subscriptions.items.length, 0, `Canceled entry should be absent from ${month}`);
    assert.deepEqual(JSON.parse(JSON.stringify(monthEntity(app, month).subscriptions.retiredIds)), ['cancelled']);
  }

  assert.equal(await app.navigateToMonth(2026, 12), true);
  assert.equal(monthEntity(app, '2026-12').subscriptions.items.length, 0,
    'A cancellation marker should block December inheritance even when the default ID still exists');
  assert.deepEqual(JSON.parse(JSON.stringify(monthEntity(app, '2026-12').subscriptions.retiredIds)), ['cancelled']);

  doc.querySelector('#btn-defaults-modal').click();
  assert.equal(doc.querySelector('[data-default-subscription-id="cancelled"]'), null,
    'Hide permanently canceled entries in Default Settings');
});

test('New months omit subscriptions removed from the default catalog', async () => {
  const meta = defaultMetaFixture();
  meta.default_subscriptions_configured = true;
  meta.default_subscriptions = [
    { id: 'active', name: 'Current catalog subscription', currency: 'CNY', cycle: 'monthly', amount: 10, includeByDefault: true },
  ];
  const state = defaultStateFixture();
  state.subscriptionsByMonth['2026-09'] = {
    items: [subscription('ghost', { name: 'Removed catalog subscription', includeByDefault: true })],
    retiredIds: [],
  };
  const { app } = createApp({ meta, state });
  await app.init();

  assert.equal(await app.navigateToMonth(2026, 10), true);
  const october = monthEntity(app, '2026-10').subscriptions;
  assert.deepEqual(JSON.parse(JSON.stringify(october.items.map((item) => item.id))), ['active']);
  assert.deepEqual(JSON.parse(JSON.stringify(october.retiredIds)), ['ghost']);
});

test('Add monthly subscriptions per currency and keep currency fixed within each card', async () => {
  const { doc, app } = createApp();
  await app.init();

  assert.equal(doc.querySelector('#btn-add-subscription'), null,
    'Each Add button should be scoped to a currency');
  const buttons = doc.querySelectorAll('#subscription-list [data-action="add-subscription"]');
  assert.equal(buttons.length, 3);

  const hkdButton = doc.querySelector(
    '[data-subscription-currency="HKD"] [data-action="add-subscription"]',
  );
  hkdButton.click();
  const snapshot = monthEntity(app).subscriptions;
  assert.equal(snapshot.items.length, 1);
  assert.equal(snapshot.items[0].currency, 'HKD');
  const row = doc.querySelector(`[data-subscription-id="${snapshot.items[0].id}"]`);
  assert.equal(row.closest('[data-subscription-currency="HKD"]') !== null, true);
  assert.equal(row.querySelector('select[data-subscription-field="currency"]'), null);
  assert.equal(doc.querySelectorAll('#subscription-list select[data-subscription-field="currency"]').length, 0);
});

test('Subscription area choices independently control Mainland China and Overseas fixed budgets', async () => {
  const state = defaultStateFixture();
  state.optionsByMonth['2026-09'] = {
    region: 'Mainland', includeTravel: false, travelSelected: null,
  };
  state.subscriptionsByMonth['2026-09'] = {
    items: [
      subscription('mainland', {
        currency: 'CNY', amount: 10,
        appliesTo: { Mainland: true, Overseas: false },
      }),
      subscription('overseas', {
        currency: 'CNY', amount: 20,
        appliesTo: { Mainland: false, Overseas: true },
      }),
      subscription('both', { currency: 'CNY', amount: 5 }),
    ],
  };
  const { doc, app } = createApp({ state });
  await app.init();

  assert.ok(doc.querySelector('[data-subscription-id="mainland"]'));
  assert.equal(doc.querySelector('[data-subscription-id="overseas"]'), null);
  const both = doc.querySelector('[data-subscription-id="both"]');
  assert.ok(both.querySelector('details.subscription-region-picker'));
  const bothRegionToggles = both.querySelectorAll('input[data-subscription-field="appliesTo"]');
  assert.equal(bothRegionToggles.length, 2);
  assert.ok(bothRegionToggles.every((input) => input.checked));
  assert.deepEqual(JSON.parse(JSON.stringify(app.subscriptionTotals())), { CNY: 15, HKD: 0, USD: 0 });
  assert.equal(app.state.standards.fixed.Mainland.CNY, 15);
  assert.equal(app.state.standards.fixed.Overseas.CNY, 25);
  assert.match(doc.querySelector('#fixed-standards-table').textContent, /15\.00 CNY/);

  const overseasToggle = both.querySelector('input[data-region="Overseas"]');
  overseasToggle.checked = false;
  overseasToggle.dispatchEvent({ type: 'change', bubbles: true, target: overseasToggle });
  assert.deepEqual(
    JSON.parse(JSON.stringify(monthEntity(app).subscriptions.items[2].appliesTo)),
    { Mainland: true, Overseas: false },
  );
  assert.equal(app.state.standards.fixed.Overseas.CNY, 20);

  doc.querySelector('#region-seg .seg-btn[data-region="Overseas"]').click();
  assert.equal(doc.querySelector('[data-subscription-id="mainland"]'), null);
  assert.equal(doc.querySelector('[data-subscription-id="both"]'), null);
  assert.ok(doc.querySelector('[data-subscription-id="overseas"]'));
  assert.deepEqual(JSON.parse(JSON.stringify(app.subscriptionTotals())), { CNY: 20, HKD: 0, USD: 0 });
  assert.match(doc.querySelector('#fixed-standards-table').textContent, /20\.00 CNY/,
    'The fixed budget card should follow the active region');
  assert.doesNotMatch(doc.querySelector('#fixed-standards-table').textContent, /15\.00 CNY/);
});

test('Changing regions shows the matching Nomad amount in the USD fixed budget', async () => {
  const state = defaultStateFixture();
  state.optionsByMonth['2026-09'] = {
    region: 'Mainland', includeTravel: false, travelSelected: null,
  };
  state.subscriptionsByMonth['2026-09'] = {
    items: [
      subscription('nomad-mainland', {
        name: 'Nomad Mainland China', amount: 22,
        appliesTo: { Mainland: true, Overseas: false },
      }),
      subscription('nomad-overseas', {
        name: 'Nomad Overseas', amount: 10,
        appliesTo: { Mainland: false, Overseas: true },
      }),
      subscription('shared', { amount: 9.9 }),
    ],
  };
  const { doc, app } = createApp({ state });
  await app.init();

  assert.equal(app.state.standards.fixed.Mainland.USD, 31.9);
  assert.equal(app.state.standards.fixed.Overseas.USD, 19.9);
  assert.match(doc.querySelector('#fixed-standards-table').textContent, /31\.90 USD/);

  doc.querySelector('#region-seg .seg-btn[data-region="Overseas"]').click();
  assert.match(doc.querySelector('#fixed-standards-table').textContent, /19\.90 USD/);
  assert.doesNotMatch(doc.querySelector('#fixed-standards-table').textContent, /31\.90 USD/);
});

test('Sort default subscription cards by currency while preserving draft order and focus', async () => {
  const meta = defaultMetaFixture();
  meta.default_subscriptions_configured = true;
  meta.default_subscriptions = [
    { id: 'usd-a', name: 'USD A', currency: 'USD', cycle: 'monthly', amount: 1, includeByDefault: true },
    { id: 'cny-a', name: 'CNY A', currency: 'CNY', cycle: 'monthly', amount: 2, includeByDefault: true },
    { id: 'hkd-a', name: 'HKD A', currency: 'HKD', cycle: 'monthly', amount: 3, includeByDefault: true },
    { id: 'cny-b', name: 'CNY B', currency: 'CNY', cycle: 'monthly', amount: 4, includeByDefault: true },
  ];
  const originalOrder = meta.default_subscriptions.map((item) => item.id);
  const { doc, app } = createApp({ meta, state: defaultStateFixture() });
  await app.init();
  doc.querySelector('#btn-defaults-modal').click();

  const visibleIds = () => doc.querySelectorAll('[data-default-subscription-id]')
    .map((row) => row.dataset.defaultSubscriptionId);
  assert.deepEqual(visibleIds(), ['cny-a', 'cny-b', 'hkd-a', 'usd-a']);
  assert.deepEqual(app.state.defaultsDraft.subscriptions.map((item) => item.id), originalOrder,
    'Opening and sorting the dialog should preserve the draft order');
  assert.equal(doc.querySelector('#defaults-modal > .modal > p.lede'), null);
  assert.doesNotMatch(doc.querySelector('.defaults-subscriptions-section').textContent,
    /Only items included by default are shown here/);

  const currency = doc.querySelector(
    '[data-default-subscription-id="usd-a"] [data-default-subscription-field="currency"]',
  );
  currency.value = 'CNY';
  currency.dispatchEvent({ type: 'change', bubbles: true, target: currency });
  assert.deepEqual(visibleIds(), ['usd-a', 'cny-a', 'cny-b', 'hkd-a']);
  const rerendered = doc.querySelector(
    '[data-default-subscription-id="usd-a"] [data-default-subscription-field="currency"]',
  );
  assert.equal(doc.activeElement, rerendered);
});

test('Keep at least one area selected so the subscription stays accessible', async () => {
  const state = defaultStateFixture();
  state.subscriptionsByMonth['2026-09'] = {
    items: [subscription('mainland-only', {
      appliesTo: { Mainland: true, Overseas: false },
    })],
  };
  const { doc, app } = createApp({ state });
  await app.init();

  const toggle = doc.querySelector(
    '[data-subscription-id="mainland-only"] input[data-region="Mainland"]',
  );
  toggle.checked = false;
  toggle.dispatchEvent({ type: 'change', bubbles: true, target: toggle });
  assert.equal(toggle.checked, true);
  assert.deepEqual(
    JSON.parse(JSON.stringify(monthEntity(app).subscriptions.items[0].appliesTo)),
    { Mainland: true, Overseas: false },
  );
});

test('Legacy and new default subscriptions start with both areas selected', async () => {
  const meta = defaultMetaFixture();
  meta.default_subscriptions_configured = true;
  meta.default_subscriptions = [{
    id: 'legacy-default', name: 'Previous default entry', currency: 'CNY', cycle: 'monthly',
    amount: 8, includeByDefault: true,
  }];
  const { doc, app } = createApp({ meta });
  await app.init();

  doc.querySelector('#btn-defaults-modal').click();
  const legacy = doc.querySelector('[data-default-subscription-id="legacy-default"]');
  assert.match(legacy.textContent, /For Mainland China/);
  assert.match(legacy.textContent, /For Overseas/);
  assert.ok(legacy.querySelectorAll(
    'input[data-default-subscription-field="appliesTo"]',
  ).every((input) => input.checked));

  doc.querySelector('[data-action="add-default-subscription"]').click();
  const created = app.state.defaultsDraft.subscriptions.at(-1);
  assert.deepEqual(
    JSON.parse(JSON.stringify(created.appliesTo)),
    { Mainland: true, Overseas: true },
  );
  const createdToggles = doc.querySelectorAll(
    `[data-default-subscription-id="${created.id}"] input[data-default-subscription-field="appliesTo"]`,
  );
  assert.equal(createdToggles.length, 2);
  assert.ok(createdToggles.every((input) => input.checked));
});

test('Confirming recreation after deletion inherits defaults from the most recent earlier month', async () => {
  const meta = defaultMetaFixture();
  meta.default_subscriptions_configured = true;
  meta.default_subscriptions = [
    { id: 'keep', name: 'keep', currency: 'USD', cycle: 'monthly', amount: 10, includeByDefault: true },
  ];
  const state = defaultStateFixture();
  state.subscriptionsByMonth['2026-09'] = {
    items: [subscription('keep', { included: true, includeByDefault: true })],
  };
  state.subscriptionsByMonth['2026-10'] = {
    items: [subscription('keep', { included: false, includeByDefault: false })],
  };
  const { app } = createApp({ meta, state });
  await app.init();

  await app.deleteMonthData('2026-10');
  assert.equal(Object.hasOwn(app.state.monthsByKey, '2026-10'), false);
  assert.equal(await app.navigateToMonth(2026, 10), true);
  assert.equal(monthEntity(app, '2026-10').subscriptions.items[0].included, true);
  assert.equal(monthEntity(app).subscriptions.items[0].included, true);
});

test('Assets use trailing one-year rates for totals and shares and save only to global state', async () => {
  const { doc, app, requests } = createApp();
  await app.init();
  await app.loadAssetRates();

  app.addAsset('cash');
  let cash = doc.querySelector('#asset-cash-list .asset-row');
  assert.deepEqual(
    cash.querySelectorAll('[data-asset-field]').map((node) => node.dataset.assetField),
    ['name', 'amount', 'currency'],
    'The cash deposit card should show item, amount, and currency',
  );
  assert.equal(cash.querySelector('.asset-project > span').textContent, 'Item');
  const cashAmount = cash.querySelector('input[data-asset-field="amount"]');
  cashAmount.value = '1000';
  cashAmount.dispatchEvent({ type: 'change', bubbles: true, target: cashAmount });

  app.addAsset('term');
  let term = doc.querySelector('#asset-term-list .asset-row');
  assert.deepEqual(
    term.querySelectorAll('[data-asset-field]').map((node) => node.dataset.assetField),
    ['name', 'amount', 'currency'],
    'The time deposit card should use the same three fields',
  );
  const termCurrency = term.querySelector('select[data-asset-field="currency"]');
  termCurrency.value = 'USD';
  termCurrency.dispatchEvent({ type: 'change', bubbles: true, target: termCurrency });
  term = doc.querySelector('#asset-term-list .asset-row');
  const termAmount = term.querySelector('input[data-asset-field="amount"]');
  termAmount.value = '2000';
  termAmount.dispatchEvent({ type: 'change', bubbles: true, target: termAmount });

  const summary = app.assetSummary();
  assert.equal(summary.total, 15400);
  assert.equal(summary.cash, 1000);
  assert.equal(summary.term, 14400);
  assert.equal(summary.deposit, 15400);
  assert.equal(summary.investment, 14400);
  assert.equal(summary.complete, true);
  assert.match(doc.querySelector('#asset-current-total').textContent, /15,400\.00/);
  assert.match(doc.querySelector('#asset-base-total').textContent, /20,000\.00/);
  assert.equal(doc.querySelector('#asset-base-progress').textContent, '77.00%');
  assert.equal(doc.querySelector('#asset-cash-rate').textContent, '6.49%');
  assert.equal(doc.querySelector('#asset-deposit-rate').textContent, '100.00%');
  assert.equal(doc.querySelector('[data-asset-rate-output="USD"]').textContent, '7.200000');
  assert.match(doc.querySelector('#asset-rate-source-note').textContent, /Close observations by currency \(HKD: 250, USD: 250\)/);
  assert.equal(doc.querySelectorAll('[data-asset-rate]').length, 0, 'The trailing one-year averages should be read-only');
  const allocation = doc.querySelectorAll('#asset-currency-allocation .allocation-segment');
  assert.deepEqual(allocation.map((node) => node.getAttribute('data-allocation-currency')),
    ['CNY', 'HKD', 'USD']);
  const widths = allocation.map((node) => Number.parseFloat(node.getAttribute('style').match(/width:([\d.]+)%/)[1]));
  assert.ok(Math.abs(widths[0] - 6.4935) < 0.001);
  assert.equal(widths[1], 0);
  assert.ok(Math.abs(widths[2] - 93.5065) < 0.001);

  const baseValues = { CNY: '10000', HKD: '1000', USD: '1000' };
  for (const [currency, value] of Object.entries(baseValues)) {
    const baseInput = doc.querySelector(`[data-asset-base-currency="${currency}"]`);
    baseInput.value = value;
    baseInput.dispatchEvent({ type: 'change', bubbles: true, target: baseInput });
  }
  const rebased = app.assetSummary();
  assert.equal(rebased.baseTotal, 18120);
  assert.equal(rebased.baseComplete, true);
  assert.match(doc.querySelector('#asset-base-total').textContent, /18,120\.00/);
  assert.equal(doc.querySelector('#asset-base-progress').textContent, '84.99%');
  assert.match(doc.querySelector('#asset-base-note').textContent, /18,120\.00/);

  await wait(360);
  const writes = requests.filter((request) => request.url === '/api/global' && request.method === 'PUT');
  assert.ok(writes.length > 0);
  const payload = writes.at(-1).body.data;
  assert.ok(payload.assetPortfoliosById.current);
  assert.deepEqual(
    payload.assetPortfoliosById.current.items.map(({ kind, location, purpose }) => ({ kind, location, purpose })),
    [
      { kind: 'cash', location: '深圳', purpose: 'spending' },
      { kind: 'term', location: '香港', purpose: 'other' },
    ],
    'Keep legacy fields in saved assets even though the editor hides them',
  );
  assert.deepEqual(JSON.parse(JSON.stringify(payload.assetPortfoliosById.current.calculationBase)), {
    CNY: 10000, HKD: 1000, USD: 1000,
  });
  for (const field of ['year', 'month', 'itinerary', 'options', 'standards', 'subscriptions', 'result']) {
    assert.equal(Object.hasOwn(payload, field), false, `Asset edits should exclude ${field}`);
  }
});

test('Missing trailing averages mark the total incomplete and leave historical manual rates unused', async () => {
  const state = defaultStateFixture();
  state.assetPortfoliosById.current = {
    calculationBase: 20000,
    rates: { CNY: 1, HKD: 88, USD: 99 },
    items: [{
      id: 'usd-cash', kind: 'cash', location: '香港', name: '美元账户',
      purpose: 'reserve', currency: 'USD', amount: 100,
    }],
  };
  const { doc, app } = createApp({
    state,
    assetRates: {
      kind: 'trailing_365_day_close_average', window_days: 365,
      start_date: '2025-09-29', requested_through: '2026-09-28', observed_through: null,
      source: 'Yahoo Finance', price_field: 'Close', non_trading_days: 'excluded',
      stats: { HKD: { average: 0.92, observation_count: 250, first_date: '2025-09-29', last_date: '2026-09-25' } },
      errors: { USD: 'Test: no rates available' }, complete: false,
    },
  });
  await app.init();
  await app.loadAssetRates();

  const summary = app.assetSummary();
  assert.equal(summary.complete, false);
  assert.equal(summary.total, 0);
  assert.equal(doc.querySelector('#asset-base-progress').textContent, 'Missing rates');
  assert.match(doc.querySelector('#asset-total-note').textContent, /Missing 365-day averages for USD/);
  assert.equal(doc.querySelector('[data-asset-rate-output="USD"]').textContent, 'Unavailable');
  assert.deepEqual(JSON.parse(JSON.stringify(summary.baseByCurrency)), { CNY: 20000, HKD: 0, USD: 0 },
    'Read a legacy numeric baseline as a CNY-only amount');
});

test('Missing rates for a foreign-currency baseline affect only the baseline comparison', async () => {
  const state = defaultStateFixture();
  state.assetPortfoliosById.current = {
    calculationBase: { CNY: 10000, HKD: 0, USD: 100 },
    rates: { CNY: 1, HKD: 88, USD: 99 },
    items: [{
      id: 'cny-cash', kind: 'cash', location: '深圳', name: '人民币账户',
      purpose: 'reserve', currency: 'CNY', amount: 100,
    }],
  };
  const { doc, app } = createApp({
    state,
    assetRates: {
      kind: 'trailing_365_day_close_average', window_days: 365,
      start_date: '2025-09-29', requested_through: '2026-09-28', observed_through: null,
      source: 'Yahoo Finance', price_field: 'Close', non_trading_days: 'excluded',
      stats: { HKD: { average: 0.92, observation_count: 250, first_date: '2025-09-29', last_date: '2026-09-25' } },
      errors: { USD: 'Test: no rates available' }, complete: false,
    },
  });
  await app.init();
  await app.loadAssetRates();

  const summary = app.assetSummary();
  assert.equal(summary.complete, true, 'The CNY-only asset total stays complete');
  assert.equal(summary.baseComplete, false);
  assert.equal(summary.total, 100);
  assert.match(doc.querySelector('#asset-base-total').textContent, /Missing USD rates/);
  assert.equal(doc.querySelector('#asset-base-progress').textContent, 'Missing rates');
  assert.match(doc.querySelector('#asset-base-note').textContent, /USD rates/);
  assert.match(doc.querySelector('#asset-total-note').textContent, /Converted 1 asset\b/);
});
