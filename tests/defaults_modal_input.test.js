'use strict';

/**
 * Input regression tests for the default settings dialog.
 *
 * Every keystroke refreshes the indicator for values that differ from their defaults.
 * Rebuilding the whole dialog replaces the active input node, so later keystrokes
 * enter the old node and force the user to focus the new input again.
 * Dispatch input events through the DOM stub to exercise the same path as typing.
 */

const assert = require('node:assert/strict');
const test = require('node:test');
const { createApp, defaultMetaFixture } = require('./helpers/dom-stub.js');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function defaultSubscriptionInput(doc, field) {
  return doc.querySelector(`[data-default-subscription-id="default-one"] [data-default-subscription-field="${field}"]`);
}

/** Type one character at a time and record the input focus on each step. */
function typeInto(doc, input, text) {
  const steps = [];
  let value = '';
  for (const ch of text) {
    value += ch;
    input.value = value;
    input.dispatchEvent({ type: 'input', bubbles: true, target: input });
    steps.push({ ch, focused: doc.activeElement === input, value: input.value });
  }
  return steps;
}

async function openDefaultsWithAll(region) {
  const meta = defaultMetaFixture();
  meta.default_subscriptions_configured = true;
  meta.default_subscriptions = [{
    id: 'default-one', name: 'Default membership', currency: 'CNY', cycle: 'monthly',
    amount: 29, includeByDefault: true,
  }];
  const { doc, app } = createApp({ meta });
  await app.init();
  await sleep(50);
  app.state.region = region;
  app.state.year = 2026;
  app.state.month = 9;
  app.renderStandards();
  doc.querySelector('#btn-defaults-modal').click();
  const chk = doc.querySelector('#chk-defaults-show-all');
  chk.checked = true;
  chk.dispatchEvent({ type: 'change', bubbles: true });
  return { doc, app };
}

test('Typing keeps the active input node, all characters, and focus', async () => {
  const { doc, app } = await openDefaultsWithAll('Overseas');
  const input = defaultSubscriptionInput(doc, 'name');
  assert.ok(input, 'The dialog should show the default subscription');

  input.focus();
  const nodeIdentity = [];
  let value = '';
  for (const ch of '957') {
    value += ch;
    input.value = value;
    input.dispatchEvent({ type: 'input', bubbles: true, target: input });
    nodeIdentity.push({
      sameNode: defaultSubscriptionInput(doc, 'name') === input,
      focused: doc.activeElement === input,
    });
  }

  assert.deepEqual(nodeIdentity, [
    { sameNode: true, focused: true },
    { sameNode: true, focused: true },
    { sameNode: true, focused: true },
  ], 'Keep the same focused node through the entire input sequence');
  assert.equal(input.value, '957');
  assert.equal(app.state.defaultsDraft.subscriptions[0].name, '957');
});

test('Editing default amounts keeps the current month values intact', async () => {
  const { doc, app } = await openDefaultsWithAll('Overseas');
  const monthBefore = JSON.stringify(app.state.standards);
  const input = defaultSubscriptionInput(doc, 'amount');
  input.focus();
  const steps = typeInto(doc, input, '120');

  assert.equal(steps.every((s) => s.focused), true, 'Keep focus on each step');
  assert.equal(app.state.defaultsDraft.subscriptions[0].amount, 120);
  assert.equal(JSON.stringify(app.state.standards), monthBefore, 'Dialog edits should leave this month’s standards unchanged');
});

test('Daily, travel, and default subscription inputs keep their nodes and focus', async () => {
  const { doc, app } = await openDefaultsWithAll('Mainland');
  const cases = [
    { sel: '.defaults-editor input[data-cat="variable"][data-loc="Shenzhen"]', text: '123' },
    { sel: '.defaults-editor input[data-cat="travel"][data-loc="Shanghai"][data-curr="CNY"][data-field="daily"]', text: '199' },
    { sel: '.defaults-editor input[data-cat="travel"][data-loc="Shanghai"][data-curr="CNY"][data-field="once"]', text: '299' },
    { sel: '[data-default-subscription-id="default-one"] [data-default-subscription-field="name"]', text: 'Membership' },
    { sel: '[data-default-subscription-id="default-one"] [data-default-subscription-field="amount"]', text: '55' },
  ];
  for (const c of cases) {
    const input = doc.querySelector(c.sel);
    assert.ok(input, `Expected the input ${c.sel}`);
    input.focus();
    const steps = typeInto(doc, input, c.text);
    assert.equal(steps.every((s) => s.focused), true, `${c.sel} lost focus while typing`);
    assert.equal(doc.querySelector(c.sel), input, `${c.sel} was replaced while typing`);
    assert.equal(input.value, c.text, `Expected ${c.sel} to contain ${c.text}`);
  }
});

test('Update the difference marker as the user types and preserve other inputs', async () => {
  const { doc, app } = await openDefaultsWithAll('Mainland');
  const daily = doc.querySelector('.defaults-editor input[data-cat="variable"][data-loc="Shenzhen"]');
  const subscription = defaultSubscriptionInput(doc, 'name');
  assert.ok(daily && subscription);
  assert.equal(daily.closest('.budget-row').querySelector('.chip-diff'), null, 'The difference marker should start hidden');

  daily.focus();
  typeInto(doc, daily, '200');
  const chip = daily.closest('.budget-row').querySelector('.chip-diff');
  assert.ok(chip, 'Editing a value should show the saved-default difference marker');
  assert.match(chip.textContent, /Differs from saved default/);
  assert.equal(defaultSubscriptionInput(doc, 'name'), subscription, 'Keep the subscription input node when updating the budget marker');

  // Restoring the saved default removes the marker
  const row = daily.closest('.budget-row');
  const revert = row.querySelector('button[data-action="revert-row"]');
  assert.ok(revert, 'The marker should include a Restore button');
  revert.dispatchEvent({ type: 'click', bubbles: true, target: revert });
  assert.equal(doc.querySelector('.defaults-editor input[data-cat="variable"][data-loc="Shenzhen"]')
    .closest('.budget-row').querySelector('.chip-diff'), null,
    'Restoring the default should remove the marker');
});

test('Typing in this month’s panel also keeps the active input node', async () => {
  const { doc, app } = createApp();
  await app.init();
  await sleep(50);
  app.state.region = 'Mainland';
  app.state.year = 2026;
  app.state.month = 9;
  app.renderStandards();

  const sel = '#variable-standards-table input[data-cat="variable"][data-loc="Shenzhen"]';
  const input = doc.querySelector(sel);
  assert.ok(input, 'This month’s panel should include a Shenzhen row');
  input.focus();
  const steps = typeInto(doc, input, '130');
  assert.equal(steps.every((s) => s.focused), true, 'This month’s input lost focus while typing');
  assert.equal(doc.querySelector(sel), input, 'This month’s input node was replaced while typing');
  assert.equal(app.state.standards.variable.Shenzhen.CNY, 130);
});
