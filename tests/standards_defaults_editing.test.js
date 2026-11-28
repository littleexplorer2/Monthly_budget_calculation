'use strict';

/**
 * Regression tests for current-month budget standards and the server defaults.
 * Default settings have an independent editor and save without changing this month.
 * Load app.js in a VM for logic tests and rendering smoke checks.
 */

const assert = require('node:assert/strict');
const test = require('node:test');
const vm = require('node:vm');
const { loadFrontend } = require('./helpers/frontend-loader.js');

function makeEl() {
  return {
    innerHTML: '', textContent: '', value: '', disabled: false, hidden: false, checked: false,
    dataset: {}, style: { cssText: '' },
    classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
    addEventListener() {}, appendChild() {}, remove() {},
    removeAttribute() {}, setAttribute() {},
    querySelector: () => null, querySelectorAll: () => [],
    closest: () => null, scrollIntoView() {}, insertAdjacentHTML() {},
  };
}

function loadAppForTest() {
  const storage = new Map();
  // Return the same element for each selector so tests can inspect what rendering writes.
  const elements = new Map();
  const elementFor = (sel) => {
    if (!elements.has(sel)) elements.set(sel, makeEl());
    return elements.get(sel);
  };
  const fetchCalls = [];
  const context = {
    AbortController,
    Blob,
    clearTimeout,
    confirm: () => true,
    console,
    Date,
    fetch: async (...args) => { fetchCalls.push(args[0]); return { ok: true, status: 200, json: async () => ({}) }; },
    localStorage: {
      getItem: (key) => storage.get(key) ?? null,
      removeItem: (key) => storage.delete(key),
      setItem: (key, value) => storage.set(key, String(value)),
    },
    navigator: {},
    setTimeout,
    window: {
      addEventListener: () => {},
      confirm: () => true,
      crypto: { randomUUID: () => 'test-tab' },
    },
    document: {
      addEventListener: () => {},
      createElement: () => makeEl(),
      querySelector: (sel) => elementFor(sel),
      querySelectorAll: () => [],
    },
  };
  vm.createContext(context);
  loadFrontend(context);
  vm.runInContext(`
    const modules = window.BudgetApp.modules;


    globalThis.testApi = {
      state: modules.state.state,
      countStandardsDiffs: modules.standardsEditor.countStandardsDiffs,
      monthDiffChip: modules.standardsEditor.monthDiffChip,
      defaultsDiffChip: modules.standardsEditor.defaultsDiffChip,
      rowInputHtml: modules.standardsView.rowInputHtml,
      defaultsDraftDirty: modules.standardsEditor.defaultsDraftDirty,
      defaultsScope: modules.standardsView.defaultsScope,
      monthItineraryTravelLocations: modules.standardsView.monthItineraryTravelLocations,
      renderDefaultsPanel: modules.standardsView.renderDefaultsPanel,
      updateDefaultsScopeHint: modules.standardsView.updateDefaultsScopeHint,
      openAddStandard: modules.standardsEditor.openAddStandard,
      confirmAddStandard: modules.standardsEditor.confirmAddStandard,
      openDefaultsModal: modules.standardsEditor.openDefaultsModal,
      beginDefaultsDraft: modules.standardsEditor.beginDefaultsDraft,
      closeDefaultsModal: modules.standardsEditor.closeDefaultsModal,
      applyMonthInput: modules.standardsEditor.applyMonthInput,
      applyDefaultsInput: modules.standardsEditor.applyDefaultsInput,
      refreshDefaultsAfterServerChange: modules.standardsEditor.refreshDefaultsAfterServerChange,
      saveDefaultStandardsToServer: modules.standardsEditor.saveDefaultStandardsToServer,
      persistNow: () => modules.persistence.persist('now'),
      markMonthDirty: modules.persistence.markMonthDirty,
      snapshotBundle: modules.persistence.snapshotBundle,
      applyBundle: modules.persistence.applyOfflineBundle,
      loadOverrides: modules.standards.loadOverrides,
      resetStandardsToDefault: modules.standards.resetStandardsToDefault,
      restoreDefaultEntry: modules.standardsEditor.restoreDefaultEntry,
      reconstructDefaultsDraft: modules.standardsEditor.reconstructDefaultsDraft,
      renderStandards: modules.standardsView.renderStandards,
      syncStandardsModeUI: modules.standardsEditor.syncStandardsModeUI,
      setApi(mock) { modules.http.api = mock; },
      setToast(mock) { modules.feedback.toast = mock; },
      seed() {
        // These tests skip asynchronous initialization. Simulate a successful v2 read
        // to leave the read-only startup state.
        modules.persistence.runtime.serverStateReady = true;
        modules.state.state.meta = {
          default_standards: {
            variable: { Shenzhen: { CNY: 80 } },
            fixed: { Mainland: { CNY: 64 }, Overseas: { USD: 10 } },
            travel: {
              Shanghai: { CNY: { daily: 175, once: 200 } },
              Taipei: { TWD: { daily: 1450, once: 1000 } },
            },
            extra: { CNY: 0, USD: 0, HKD: 0 },
          },
          locations: [
            { key: 'Shenzhen', name: '深圳', category: 'variable', currency: 'CNY' },
            // The real /api/meta registry includes every travel location, including existing ones.
            { key: 'Shanghai', name: '上海', category: 'travel', currency: 'CNY' },
            { key: 'Taipei', name: '台北', category: 'travel', currency: 'TWD' },
          ],
          location_names: { Shenzhen: '深圳', Shanghai: '上海', Taipei: '台北' },
          currency_names: { CNY: '人民币', TWD: '新台币' },
          currencies: ['CNY', 'USD', 'HKD'],
          regions: [{ key: 'Mainland', name: 'Mainland China' }, { key: 'Overseas', name: 'Overseas' }],
          defaults_customized: true,
          defaults_revision: '0'.repeat(64),
        };
        modules.state.state.year = 2026;
        modules.state.state.month = 9;
        modules.state.state.region = 'Mainland';
        modules.state.state.standards = JSON.parse(JSON.stringify(modules.state.state.meta.default_standards));
        modules.state.state.customLocations = [];
        modules.state.state.customCurrencies = {};
        modules.state.state.monthStandardsSnapshot = false;
        modules.state.state.editingDefaults = false;
        modules.state.state.defaultsDraft = null;
        modules.state.state.defaultsShowAll = false;
        const standards = {
          _snapshot: true,
          variable: JSON.parse(JSON.stringify(modules.state.state.standards.variable)),
          travel: JSON.parse(JSON.stringify(modules.state.state.standards.travel)),
          custom_locations: [], custom_currencies: {},
          _locations: JSON.parse(JSON.stringify(modules.state.state.meta.locations)),
          _location_names: JSON.parse(JSON.stringify(modules.state.state.meta.location_names)),
          _currency_names: JSON.parse(JSON.stringify(modules.state.state.meta.currency_names)),
        };
        const entity = {
          schemaVersion: 2, month: '2026-09', revision: 1,
          updatedAt: '2026-09-01T00:00:00Z', itinerary: {},
          options: { region: 'Mainland', includeTravel: false, travelSelected: null },
          standards, subscriptions: { items: [], retiredIds: [] }, result: null,
        };
        modules.state.state.monthsByKey = { '2026-09': JSON.parse(JSON.stringify(entity)) };
        modules.persistence.runtime.serverMonthBaselines = { '2026-09': JSON.parse(JSON.stringify(entity)) };
        modules.persistence.runtime.globalBaseline = {
          schemaVersion: 2, revision: 0, selectedMonth: '2026-09',
          annualBudgetsByYear: {}, annualResultsByYear: {}, assetPortfoliosById: {},
        };
        modules.persistence.runtime.dirtyMonthFields = Object.create(null);
        modules.persistence.runtime.dirtyGlobalFields = new Set();
        modules.state.state.includeTravel = false;
        modules.state.state.travelSelected = null;
      },
    };
  `, context);
  return {
    ...context.testApi,
    el: (sel) => elementFor(sel),
    fetchCalls,
  };
}

test('Opening default settings keeps temporary locations and currencies scoped to the current month', () => {
  const app = loadAppForTest();
  app.seed();
  app.state.customLocations = [
    { key: 'Temporary', name: 'Temporary location', category: 'variable', currency: 'EUR' },
  ];
  app.state.customCurrencies = { EUR: 'Euro' };
  app.state.standards.variable.Temporary = { EUR: 99 };
  app.beginDefaultsDraft();

  assert.equal(app.state.defaultsDraft.standards.variable.Temporary, undefined);
  assert.equal(app.state.defaultsDraft.locations.some((item) => item.key === 'Temporary'), false);
  assert.equal(app.state.defaultsDraft.currencyNames.EUR, undefined);
});

test('A changed current-month value shows a difference marker without edit actions', () => {
  const app = loadAppForTest();
  app.seed();
  assert.equal(app.monthDiffChip('variable', 'Shenzhen', 'CNY', ''), '');

  app.state.standards.variable.Shenzhen.CNY = 100;
  const chip = app.monthDiffChip('variable', 'Shenzhen', 'CNY', '');
  assert.match(chip, /Differs from default/);
  assert.match(chip, /Default 80/);
  assert.match(chip, /data-action="chip"/);
  assert.doesNotMatch(chip, /<button/, 'The current-month marker should be read-only');
});

test('Each amount input has a data-field for targeted updates', () => {
  const app = loadAppForTest();
  app.seed();
  for (const [cat, loc, curr, field] of [
    ['variable', 'Shenzhen', 'CNY', ''],
    ['fixed', 'Mainland', 'CNY', ''],
    ['extra', 'extra', 'CNY', ''],
    ['travel', 'Shanghai', 'CNY', 'daily'],
    ['travel', 'Shanghai', 'CNY', 'once'],
  ]) {
    const html = app.rowInputHtml(cat, loc, curr, field, 12);
    assert.match(html, new RegExp(`data-field="${field}"`), `${cat}.${loc}.${curr}.${field} is missing data-field`);
  }
});

test('Daily and one-time travel costs have independent difference markers', () => {
  const app = loadAppForTest();
  app.seed();
  app.state.standards.travel.Shanghai.CNY.once = 300;
  assert.equal(app.monthDiffChip('travel', 'Shanghai', 'CNY', 'daily'), '');
  assert.match(app.monthDiffChip('travel', 'Shanghai', 'CNY', 'once'), /Default 200/);
});

test('Default settings edits stay in their own draft', () => {
  const app = loadAppForTest();
  app.seed();
  assert.equal(app.state.editingDefaults, false, 'Default settings start closed');

  app.openDefaultsModal();
  assert.equal(app.state.editingDefaults, true);
  assert.equal(app.defaultsDraftDirty(), false, 'The initial draft should match the saved defaults');

  app.state.defaultsDraft.standards.variable.Shenzhen.CNY = 120;
  assert.equal(app.defaultsDraftDirty(), true);
  assert.equal(app.state.standards.variable.Shenzhen.CNY, 80, 'The defaults draft should leave this month’s amount intact');
  assert.equal(app.state.monthsByKey['2026-09'].standards.variable.Shenzhen.CNY, 80,
    'Keep the defaults draft out of the month record');

  const chip = app.defaultsDiffChip('variable', 'Shenzhen', 'CNY', '');
  assert.match(chip, /Differs from saved default/);
  assert.match(chip, /revert-row/, 'Default settings should offer Restore');
  assert.match(chip, /data-action="chip"/);
});

test('Saving defaults keeps the current-month amounts intact', () => {
  const app = loadAppForTest();
  app.seed();
  app.openDefaultsModal();
  const monthSnapshot = JSON.stringify(app.state.standards);
  app.state.defaultsDraft.standards.variable.Shenzhen.CNY = 120;

  // Simulate the server returning revised defaults.
  const meta = JSON.parse(JSON.stringify(app.state.meta));
  meta.default_standards.variable.Shenzhen.CNY = 120;
  app.refreshDefaultsAfterServerChange(meta);

  assert.equal(app.state.meta.default_standards.variable.Shenzhen.CNY, 120, 'The saved defaults should update');
  assert.equal(app.state.standards.variable.Shenzhen.CNY, 80, 'The month’s amounts should stay the same');
  assert.equal(JSON.stringify(app.state.standards), monthSnapshot, 'Keep the complete standards snapshot intact');
  assert.equal(app.defaultsDraftDirty(), false, 'The draft should match the defaults after saving');
  assert.equal(app.state.editingDefaults, true, 'Keep the editor open after saving');
});

test('Saving defaults leaves month records and their snapshots intact through reload', async () => {
  const app = loadAppForTest();
  app.seed();
  app.openDefaultsModal();
  const monthBeforeSave = JSON.parse(JSON.stringify(app.state.standards));
  app.state.defaultsDraft.standards.variable.Shenzhen.CNY = 120;

  const nextMeta = JSON.parse(JSON.stringify(app.state.meta));
  nextMeta.default_standards.variable.Shenzhen.CNY = 120;
  const calls = [];
  const persistedBundle = JSON.parse(JSON.stringify(app.state.monthsByKey['2026-09']));
  app.setToast(() => {});
  app.setApi(async (url, options = {}) => {
    calls.push(url);
    if (url === '/api/defaults') return nextMeta;
    throw new Error(`unexpected request: ${url}`);
  });

  await app.saveDefaultStandardsToServer();

  assert.deepEqual(calls, ['/api/defaults'], 'Saving defaults should access only the defaults endpoint');
  const savedMonth = persistedBundle.standards;
  assert.equal(savedMonth._snapshot, true, 'Save the month as a complete snapshot');
  assert.equal(savedMonth.variable.Shenzhen.CNY, 80);

  // Load a new page after the defaults change. The month still has its saved standards.
  const reloaded = loadAppForTest();
  reloaded.seed();
  reloaded.state.meta = JSON.parse(JSON.stringify(nextMeta));
  reloaded.resetStandardsToDefault();
  reloaded.state.monthsByKey['2026-09'] = JSON.parse(JSON.stringify(persistedBundle));
  reloaded.loadOverrides();

  assert.equal(
    JSON.stringify(reloaded.state.standards),
    JSON.stringify(monthBeforeSave),
    'Reload should preserve the month’s saved standards',
  );
});

test('A failed defaults save preserves month records and the local defaults baseline', async () => {
  const app = loadAppForTest();
  app.seed();
  app.openDefaultsModal();
  app.state.defaultsDraft.standards.variable.Shenzhen.CNY = 120;
  const oldDefault = app.state.meta.default_standards.variable.Shenzhen.CNY;
  const monthBefore = JSON.stringify(app.state.monthsByKey['2026-09']);
  const calls = [];
  const toasts = [];
  app.setToast((message, type) => toasts.push({ message, type }));
  app.setApi(async (url) => {
    calls.push(url);
    if (url === '/api/defaults') throw new Error('Could not write default settings');
    if (url === '/api/meta') return JSON.parse(JSON.stringify(app.state.meta));
    throw new Error(`unexpected request: ${url}`);
  });

  await app.saveDefaultStandardsToServer();

  assert.deepEqual(calls, ['/api/defaults', '/api/meta']);
  assert.equal(app.state.meta.default_standards.variable.Shenzhen.CNY, oldDefault);
  assert.equal(JSON.stringify(app.state.monthsByKey['2026-09']), monthBefore);
  assert.deepEqual(toasts.at(-1), { message: 'Could not write default settings', type: 'error' });
});

test('A defaults revision conflict reloads the baseline and keeps the local draft', async () => {
  const app = loadAppForTest();
  app.seed();
  app.openDefaultsModal();
  app.state.defaultsDraft.standards.variable.Shenzhen.CNY = 120;
  const latest = JSON.parse(JSON.stringify(app.state.meta));
  latest.defaults_revision = '1'.repeat(64);
  latest.default_standards.variable.Shenzhen.CNY = 90;
  const calls = [];
  const toasts = [];
  app.setToast((message, type) => toasts.push({ message, type }));
  app.setApi(async (url, options = {}) => {
    calls.push(url);
    if (url === '/api/defaults') {
      const err = new Error('revision conflict');
      err.code = 'DEFAULTS_CONFLICT';
      err.status = 409;
      throw err;
    }
    if (url === '/api/meta') return latest;
    throw new Error(`unexpected request: ${url}`);
  });

  await app.saveDefaultStandardsToServer();

  assert.deepEqual(calls, ['/api/defaults', '/api/meta']);
  assert.equal(app.state.meta.defaults_revision, '1'.repeat(64));
  assert.equal(app.state.defaultsDraft.standards.variable.Shenzhen.CNY, 120,
    'conflict refresh must not discard this tab draft');
  assert.equal(toasts.at(-1).type, 'warn');
});

test('Saving defaults freezes the request body and blocks duplicate submissions', async () => {
  const app = loadAppForTest();
  app.seed();
  app.openDefaultsModal();
  const draft = app.state.defaultsDraft;
  draft.standards.variable.Shenzhen.CNY = 120;
  draft.standards.variable.Custom = { EUR: 50 };
  draft.locations.push({ key: 'Custom', name: 'Original location name', category: 'variable', currency: 'EUR' });
  draft.locationNames.Custom = 'Original location name';
  draft.currencyNames.EUR = 'Original currency name';

  let releaseDefaultsWrite;
  let defaultsWriteStarted;
  const defaultsGate = new Promise((resolve) => { releaseDefaultsWrite = resolve; });
  const defaultsStarted = new Promise((resolve) => { defaultsWriteStarted = resolve; });
  const calls = [];
  let defaultsBody = null;
  app.setToast(() => {});
  app.setApi(async (url, options = {}) => {
    calls.push(url);
    if (url === '/api/defaults') {
      defaultsBody = JSON.parse(JSON.stringify(options.body));
      defaultsWriteStarted();
      await defaultsGate;
      return JSON.parse(JSON.stringify(app.state.meta));
    }
    throw new Error(`unexpected request: ${url}`);
  });

  const firstSave = app.saveDefaultStandardsToServer();
  await defaultsStarted;
  assert.equal(app.el('#btn-save-defaults').disabled, true, 'Disable Save as soon as the defaults request starts');

  // Continue editing while the POST is pending. Its request body should keep the values from the Save click.
  draft.standards.variable.Shenzhen.CNY = 999;
  draft.standards.variable.Custom.EUR = 888;
  draft.locations.find((item) => item.key === 'Custom').name = 'Later location name';
  draft.locationNames.Custom = 'Later location name';
  draft.currencyNames.EUR = 'Later currency name';
  await app.saveDefaultStandardsToServer();

  releaseDefaultsWrite();
  await firstSave;

  assert.deepEqual(calls, ['/api/defaults'], 'Repeated clicks should send only one save request');
  assert.equal(defaultsBody.variable.Shenzhen.CNY, 120);
  assert.equal(defaultsBody.variable.Custom.EUR, 50);
  assert.equal(defaultsBody.location_names.Custom, 'Original location name');
  assert.equal(defaultsBody.currency_names.EUR, 'Original currency name');
  assert.equal(app.el('#btn-save-defaults').disabled, false, 'Restore the Save button after the request finishes');
});

test('Ordinary state persistence writes only the current month’s full standards snapshot', async () => {
  const app = loadAppForTest();
  app.seed();
  app.state.monthsByKey['2026-09'].standards.variable.Shenzhen.CNY = 95;
  app.markMonthDirty('standards', '2026-09');
  let stateBody = null;
  app.setApi(async (url, options = {}) => {
    assert.equal(url, '/api/months/2026-09');
    stateBody = JSON.parse(JSON.stringify(options.body));
    return {
      ...JSON.parse(JSON.stringify(app.state.monthsByKey['2026-09'])),
      ...stateBody.data,
      revision: 2,
    };
  });

  assert.equal(await app.persistNow(), true);

  const saved = stateBody.data.standards;
  assert.equal(saved._snapshot, true);
  assert.equal(saved.variable.Shenzhen.CNY, 95);
  assert.equal(Object.hasOwn(saved, 'fixed'), false, 'Exclude fixed subscription budgets from month standards overrides');
  assert.equal(Object.hasOwn(saved, 'extra'), false, 'Exclude legacy extras from month standards overrides');

  const reloaded = loadAppForTest();
  reloaded.seed();
  reloaded.state.meta.default_standards.variable.Shenzhen.CNY = 777;
  reloaded.resetStandardsToDefault();
  reloaded.state.monthsByKey['2026-09'].standards = saved;
  reloaded.loadOverrides();
  assert.equal(reloaded.state.standards.variable.Shenzhen.CNY, 95,
    'Keep the month’s own snapshot after another tab changes the defaults');
});

test('Closing default settings discards the draft and reopening starts a clean draft', () => {
  const app = loadAppForTest();
  app.seed();
  app.openDefaultsModal();
  app.state.defaultsDraft.standards.variable.Shenzhen.CNY = 120;

  app.reconstructDefaultsDraft();
  app.closeDefaultsModal();
  assert.equal(app.state.editingDefaults, false);
  assert.equal(app.defaultsDraftDirty(), false, 'Closing should clear the unsaved state');
  assert.equal(app.state.standards.variable.Shenzhen.CNY, 80, 'Closing should leave the current month intact');

  app.openDefaultsModal();
  assert.equal(app.state.defaultsDraft.standards.variable.Shenzhen.CNY, 80, 'Reopening should show the saved defaults');
});

test('Current-month and default settings inputs edit their own values', () => {
  const app = loadAppForTest();
  app.seed();
  app.openDefaultsModal();

  // Edit this month’s standards and overrides.
  app.applyMonthInput('variable', 'Shenzhen', 'CNY', '', 95);
  assert.equal(app.state.standards.variable.Shenzhen.CNY, 95);
  assert.equal(app.state.defaultsDraft.standards.variable.Shenzhen.CNY, 80, 'Keep the defaults draft intact');
  assert.equal(app.state.monthsByKey['2026-09'].standards.variable.Shenzhen.CNY, 95, 'Persist the new value in the month snapshot');

  // Edit only the defaults draft.
  app.applyDefaultsInput('variable', 'Shenzhen', 'CNY', '', 130);
  assert.equal(app.state.defaultsDraft.standards.variable.Shenzhen.CNY, 130);
  assert.equal(app.state.standards.variable.Shenzhen.CNY, 95, 'Keep the current-month amount intact');
});

test('Restore resets a draft field to its saved default', () => {
  const app = loadAppForTest();
  app.seed();
  app.openDefaultsModal();
  app.state.defaultsDraft.standards.variable.Shenzhen.CNY = 120;
  assert.equal(app.defaultsDraftDirty(), true);

  app.restoreDefaultEntry('variable', 'Shenzhen', 'CNY', '');
  assert.equal(app.state.defaultsDraft.standards.variable.Shenzhen.CNY, 80);
  assert.equal(app.defaultsDraftDirty(), false);
});

test('Both editors render with travel enabled', () => {
  const app = loadAppForTest();
  app.seed();
  app.renderStandards();
  app.syncStandardsModeUI();

  app.state.includeTravel = true;
  app.renderStandards();
  app.openDefaultsModal();
  app.state.defaultsDraft.standards.travel.Shanghai.CNY.daily = 200;
  app.renderStandards();
  app.syncStandardsModeUI();
});

/* ---------- Travel visibility in Default Settings ---------- */

test('Default Settings shows only scheduled travel locations when the full list is off', () => {
  const app = loadAppForTest();
  app.seed();
  app.openDefaultsModal();
  app.state.monthsByKey['2026-09'].itinerary = { Shanghai: [{ start: '2026-09-01', end: '2026-09-03' }] };
  app.state.region = 'Overseas';

  const scope = app.defaultsScope();
  assert.deepEqual(Array.from(scope.travelLocs), ['Shanghai'], 'Show only travel locations on this month’s itinerary');
});

test('Enabling all travel budgets lists every travel location', () => {
  const app = loadAppForTest();
  app.seed();
  app.openDefaultsModal();
  app.state.defaultsShowAll = true;

  const scope = app.defaultsScope();
  assert.deepEqual(Array.from(scope.travelLocs), ['Shanghai', 'Taipei'], 'Include travel locations outside this month’s itinerary');
});

test('Default travel settings remain available regardless of the current month’s travel toggle or location selection', () => {
  const app = loadAppForTest();
  app.seed();
  assert.equal(app.state.includeTravel, false, 'Travel is disabled for this month');
  app.openDefaultsModal();
  app.renderStandards();

  const host = app.el('.defaults-editor');
  assert.match(host.innerHTML, /Travel Budget/, 'Keep the Travel Budget section in Default Settings when monthly travel is off');
  assert.match(
    host.innerHTML,
    /class="defaults-travel-block">[\s\S]*?class="sheet-head"[\s\S]*?data-table="travel"/,
    'Group the travel heading and list in one layout block',
  );
  assert.match(host.innerHTML, /data-table="travel"/);
  assert.doesNotMatch(host.innerHTML, /Taipei/, 'When the full list is off, show only scheduled travel locations');
  assert.match(host.innerHTML, /＋ Add Travel Location/, 'Allow adding a travel location even when none are editable');

  app.state.region = 'Overseas';
  app.state.defaultsShowAll = true;
  app.renderDefaultsPanel();
  assert.doesNotMatch(host.innerHTML, /data-table="fixed"/, 'Default Settings should hide manual fixed budget inputs');
  assert.doesNotMatch(host.innerHTML, /Legacy Extra Budget/);
  assert.match(host.innerHTML, /Taipei/, 'Show every travel location when enabled');
});

test('The display filter redraws the dialog without editing or saving', () => {
  const app = loadAppForTest();
  app.seed();
  app.openDefaultsModal();
  const monthSnapshot = JSON.stringify(app.state.standards);
  const draftSnapshot = JSON.stringify(app.state.defaultsDraft.standards);
  const callsBefore = app.fetchCalls.length;

  app.state.defaultsShowAll = true;
  app.renderDefaultsPanel();
  app.updateDefaultsScopeHint();
  app.syncStandardsModeUI();

  assert.equal(JSON.stringify(app.state.standards), monthSnapshot, 'The filter should preserve this month’s standards');
  assert.equal(JSON.stringify(app.state.defaultsDraft.standards), draftSnapshot, 'The filter should preserve the defaults draft');
  assert.equal(app.state.monthsByKey['2026-09'].standards.variable.Shenzhen.CNY, 80,
    'Keep the saved month record intact when using the filter');
  assert.equal(app.fetchCalls.length, callsBefore, 'The display filter should make no requests');
  assert.equal(app.defaultsDraftDirty(), false);
});

test('The month panel follows its own travel toggle and selection independently of Default Settings', () => {
  const app = loadAppForTest();
  app.seed();
  app.state.defaultsShowAll = true;
  app.renderStandards();
  assert.equal(app.el('#travel-standards-host').innerHTML, '', 'The current-month panel hides its travel section when travel is off');

  app.state.includeTravel = true;
  app.state.travelSelected = new Set(['Taipei']);
  app.renderStandards();
  const host = app.el('#travel-standards-host');
  assert.match(host.innerHTML, /Taipei/);
  assert.doesNotMatch(host.innerHTML, /Shanghai/, 'The month panel should show only selected travel locations');
});

test('The former fixed-budget add action opens subscription management', () => {
  const app = loadAppForTest();
  app.seed();
  app.openDefaultsModal();

  const before = JSON.stringify(app.state.defaultsDraft.standards.fixed);
  assert.equal(app.openAddStandard('fixed', 'Overseas'), false);
  assert.equal(JSON.stringify(app.state.defaultsDraft.standards.fixed), before);
  assert.equal(app.defaultsDraftDirty(), false);
});

test('Complete month snapshots preserve locations, standards, and historical names removed from the defaults', () => {
  const app = loadAppForTest();
  app.seed();
  const doc = app.state.monthsByKey['2026-09'].standards;
  doc.variable = { Archived: { HKD: 17 } };
  doc._locations = [{ key: 'Archived', name: '旧地点', category: 'variable', currency: 'HKD' }];
  doc._location_names = { Archived: '旧地点' };
  doc._currency_names = { HKD: '旧币种名' };
  app.resetStandardsToDefault();
  app.loadOverrides();
  assert.deepEqual(JSON.parse(JSON.stringify(app.state.standards.variable)), { Archived: { HKD: 17 } });
  assert.equal(app.state.monthLocationNames.Archived, '旧地点');
  assert.equal(app.state.monthCurrencyNames.HKD, '旧币种名');
});
