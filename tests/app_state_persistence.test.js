'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const vm = require('node:vm');
const { loadFrontend } = require('./helpers/frontend-loader.js');

function loadAppForTest(storage = new Map(), tabId = 'test-tab') {
  const keepaliveCalls = [];
  const windowListeners = new Map();
  const context = {
    AbortController,
    Blob,
    clearTimeout,
    console,
    Date,
    fetch: async (...args) => {
      keepaliveCalls.push(args);
      return { ok: true, status: 200, json: async () => ({}) };
    },
    localStorage: {
      get length() { return storage.size; },
      key: (i) => [...storage.keys()][i] ?? null,
      getItem: (key) => storage.get(key) ?? null,
      removeItem: (key) => storage.delete(key),
      setItem: (key, value) => storage.set(key, String(value)),
    },
    navigator: {},
    setTimeout,
    window: {
      addEventListener: (type, handler) => {
        const handlers = windowListeners.get(type) || [];
        handlers.push(handler);
        windowListeners.set(type, handlers);
      },
      confirm: () => true,
      crypto: { randomUUID: () => tabId },
    },
    document: {
      addEventListener: () => {},
      querySelector: () => null,
      querySelectorAll: () => [],
    },
  };
  vm.createContext(context);
  loadFrontend(context);
  vm.runInContext(`
    const modules = window.BudgetApp.modules;
    const clone = (value) => JSON.parse(JSON.stringify(value));
    const monthEntity = (month, revision = 1) => ({
      schemaVersion: 2,
      month,
      revision,
      updatedAt: '2026-09-01T00:00:00Z',
      itinerary: { Shenzhen: [{ start: month + '-01', end: month + '-02' }] },
      options: { region: 'Mainland', includeTravel: false, travelSelected: null },
      standards: {
        _snapshot: true,
        variable: { Shenzhen: { CNY: 85 } },
        travel: {},
        custom_locations: [], custom_currencies: {},
        _locations: [{ key: 'Shenzhen', name: '深圳', category: 'variable', currency: 'CNY' }],
        _location_names: { Shenzhen: '深圳' }, _currency_names: { CNY: '人民币' },
      },
      subscriptions: { items: [], retiredIds: [] },
      result: null,
    });

    globalThis.testApi = {
      seed(month = '2026-09', revision = 1) {
        const entity = monthEntity(month, revision);
        modules.state.state.meta = {
          default_standards: { variable: { Shenzhen: { CNY: 85 } }, fixed: {}, travel: {}, extra: {} },
          default_subscriptions: [], default_subscriptions_configured: true,
          locations: entity.standards._locations,
          location_names: entity.standards._location_names,
          currency_names: entity.standards._currency_names,
        };
        modules.state.state.year = 2026;
        modules.state.state.month = 9;
        modules.state.state.monthsByKey = { [month]: clone(entity) };
        modules.state.state.globalRevision = 1;
        modules.state.state.annualBudgetsByYear = {};
        modules.state.state.annualResultsByYear = {};
        modules.state.state.assetPortfoliosById = {};
        modules.persistence.runtime.serverMonthBaselines = { [month]: clone(entity) };
        modules.persistence.runtime.globalBaseline = {
          schemaVersion: 2, revision: 1, selectedMonth: month,
          annualBudgetsByYear: {}, annualResultsByYear: {}, assetPortfoliosById: {},
        };
        modules.persistence.runtime.serverStateReady = true;
        modules.persistence.runtime.dirtyMonthFields = Object.create(null);
        modules.persistence.runtime.dirtyGlobalFields = new Set();
        return clone(entity);
      },
      entity(month = '2026-09') { return modules.state.state.monthsByKey[month]; },
      baseline(month = '2026-09') { return modules.persistence.runtime.serverMonthBaselines[month]; },
      dirty(month = '2026-09') {
        return Array.from(modules.persistence.runtime.dirtyMonthFields[month] || []);
      },
      mark(field, month = '2026-09') { modules.persistence.markMonthDirty(field, month); },
      recoveryDrafts: modules.persistence.recoveryDrafts,
      retireDraft: modules.persistence.retireRecoveryDraft,
      retryDrafts: modules.persistence.retryRecoveredDrafts,
      markGlobal(field) { modules.persistence.markGlobalDirty(field); },
      flush: modules.persistence.flushPersist,
      persist: modules.persistence.persist,
      ensureDraft: modules.persistence.ensureLocalMonthDraft,
      requestMonthCreation: modules.persistence.requestMonthCreation,
      snapshot: modules.persistence.snapshotBundle,
      applyOffline: modules.persistence.applyOfflineBundle,
      recover: modules.persistence.applyLocalRecovery,
      saveState: modules.persistence.saveState,
      finalBundle: modules.persistence.finalWriteBundle,
      deleteMonth: modules.persistence.deleteMonth,
      saveSelection: modules.persistence.saveSelection,
      unregister: modules.lifecycle.unregisterTab,
      register: modules.lifecycle.registerTab,
      heartbeat: modules.lifecycle.heartbeatTab,
      lifecycleRuntime: modules.lifecycle.runtime,
      runtime: modules.persistence.runtime,
      state: modules.state.state,
      setApi(mock) {
        modules.http.api = mock;
        modules.feedback.toast = () => {};
      },
      setBeacon(mock) { navigator.sendBeacon = mock; },
      poisonQueue() {
        modules.persistence.runtime.persistChain = Promise.reject(new Error('queue setup failed'));
        modules.persistence.runtime.persistChain.catch(() => {});
      },
    };
  `, context);
  return {
    ...context.testApi,
    storage,
    keepaliveCalls,
    dispatchWindow(type, event = {}) {
      for (const handler of windowListeners.get(type) || []) handler(event);
    },
  };
}

test('建月冲突后迟到的默认元数据不能覆盖本页刚保存的目录', async () => {
  const app = loadAppForTest();
  app.seed();
  const old = { ...app.state.meta, defaults_revision: 'old' };
  app.state.meta = old;
  let returnMetadata;
  const delayedMeta = new Promise((resolve) => { returnMetadata = resolve; });
  let started;
  const reading = new Promise((resolve) => { started = resolve; });
  app.setApi(async (url) => {
    if (url === '/api/meta') {
      started();
      return delayedMeta;
    }
    throw Object.assign(new Error('默认配置已更新'), { code: 'DEFAULTS_CONFLICT' });
  });
  const rejected = assert.rejects(app.requestMonthCreation('2026-10'), { code: 'DEFAULTS_CONFLICT' });
  await reading;
  const newest = { ...old, defaults_revision: 'new', default_subscriptions: [{ id: 'item', includeByDefault: true }] };
  app.state.meta = newest;
  returnMetadata({ ...old, defaults_revision: 'intermediate' });
  await rejected;
  assert.equal(app.state.meta, newest);
});

test('revision=0 draft is explicitly ensured before the first entity PUT', async () => {
  const app = loadAppForTest();
  app.seed();
  delete app.state.monthsByKey['2026-09'];
  delete app.runtime.serverMonthBaselines['2026-09'];
  const draft = app.ensureDraft('2026-09');
  draft.itinerary = { Shenzhen: [{ start: '2026-09-03', end: '2026-09-04' }] };
  app.mark('itinerary');
  const calls = [];
  app.setApi(async (url, options = {}) => {
    calls.push({ url, options });
    if (url.endsWith('/ensure')) return { created: true, month: { ...draft, revision: 1 } };
    if (url === '/api/months/2026-09' && options.method === 'PUT') {
      return { ...draft, revision: 2, ...options.body.data };
    }
    throw new Error(`unexpected ${url}`);
  });

  assert.equal(await app.flush(), true);
  assert.deepEqual(calls.map((call) => call.url), [
    '/api/months/2026-09/ensure', '/api/months/2026-09',
  ]);
  assert.equal(calls[1].options.body.base_revision, 1);
  assert.equal(app.entity().revision, 2);
  assert.equal(JSON.stringify(app.dirty()), '[]');
});

test('whole-entity CAS automatically merges non-overlapping field updates and retries', async () => {
  const app = loadAppForTest();
  const original = app.seed();
  app.entity().itinerary.Shenzhen[0].end = '2026-09-03';
  app.mark('itinerary');
  const latest = { ...original, revision: 2, options: { ...original.options, region: 'Overseas' } };
  let putCount = 0;
  app.setApi(async (url, options = {}) => {
    if (url === '/api/months/2026-09' && options.method === 'PUT') {
      putCount += 1;
      if (putCount === 1) {
        const error = new Error('conflict'); error.code = 'STATE_CONFLICT'; throw error;
      }
      return { ...latest, ...options.body.data, revision: 3 };
    }
    if (url === '/api/months/2026-09') return latest;
    throw new Error(`unexpected ${url}`);
  });

  assert.equal(await app.flush(), true);
  assert.equal(putCount, 2);
  assert.equal(app.entity().options.region, 'Overseas');
  assert.equal(app.entity().itinerary.Shenzhen[0].end, '2026-09-03');
});

test('same-field conflict keeps local edits dirty and never overwrites the newer server entity', async () => {
  const app = loadAppForTest();
  const original = app.seed();
  app.entity().options.region = 'Overseas';
  app.mark('options');
  const latest = { ...original, revision: 2, options: { ...original.options, includeTravel: true } };
  app.setApi(async (url, options = {}) => {
    if (options.method === 'PUT') { const error = new Error('conflict'); error.code = 'STATE_CONFLICT'; throw error; }
    return latest;
  });

  assert.equal(await app.flush(), false);
  assert.equal(app.entity().options.region, 'Overseas');
  assert.equal(app.entity().options.includeTravel, false, '冲突字段保留本机完整值供用户核对');
  assert.equal(JSON.stringify(app.dirty()), '["options"]');
  assert.equal(app.baseline().options.includeTravel, true);
  let sent = false;
  app.setApi(async () => { sent = true; });
  assert.equal(await app.persist('now'), false);
  assert.equal(sent, false);
  assert.equal(app.finalBundle().months.length, 0);
});

test('annual and asset writes use only global.json and carry its business revision', async () => {
  const app = loadAppForTest();
  app.seed();
  app.state.annualBudgetsByYear = { 2026: { USD: 100 } };
  app.markGlobal('annualBudgetsByYear');
  const calls = [];
  app.setApi(async (url, options = {}) => {
    calls.push({ url, options });
    return {
      schemaVersion: 2, revision: 2, selectedMonth: '2026-09',
      annualBudgetsByYear: options.body.data.annualBudgetsByYear,
      annualResultsByYear: {}, assetPortfoliosById: {},
    };
  });

  assert.equal(await app.flush(), true);
  assert.deepEqual(calls.map((call) => call.url), ['/api/global']);
  assert.equal(calls[0].options.body.base_revision, 1);
  assert.equal('months' in calls[0].options.body.data, false);
});

test('month selection is a separate last-write-wins request', async () => {
  const app = loadAppForTest();
  app.seed();
  const calls = [];
  app.setApi(async (url, options = {}) => {
    calls.push({ url, options });
    return { revision: 1, selectedMonth: options.body.month };
  });
  assert.equal(await app.saveSelection('2026-10'), true);
  assert.deepEqual(calls.map((call) => call.url), ['/api/global/selection']);
  assert.equal(JSON.stringify(calls[0].options.body), JSON.stringify({ month: '2026-10' }));
});

test('delete sends the entity revision before removing local state', async () => {
  const app = loadAppForTest();
  app.seed('2026-02', 7);
  const calls = [];
  app.setApi(async (url, options = {}) => {
    calls.push({ url, options });
    return { deleted: true };
  });
  assert.equal(await app.deleteMonth('2026-02'), true);
  assert.equal(calls[0].url, '/api/months/2026-02');
  assert.equal(calls[0].options.method, 'DELETE');
  assert.equal(calls[0].options.body.base_revision, 7);
  assert.equal(app.state.monthsByKey['2026-02'], undefined);
});

test('unregister sends only dirty v2 entities; oversized payload keeps the service alive', () => {
  const app = loadAppForTest();
  app.seed();
  app.entity().subscriptions.items = Array.from({ length: 420 }, (_, i) => ({
    id: 'sub-' + i, name: '示例项目 ' + i, currency: 'CNY', amount: 1, cycle: 'monthly',
    included: true, includeByDefault: false, appliesTo: { Mainland: true, Overseas: true },
  }));
  app.mark('subscriptions');
  let beaconBody = null;
  app.setBeacon((_url, blob) => {
    beaconBody = blob;
    return true;
  });
  app.unregister();
  assert.ok(beaconBody);
  return beaconBody.text().then((text) => {
    const payload = JSON.parse(text);
    assert.equal(payload.tab_id, 'test-tab');
    assert.equal(payload.state, undefined);
    assert.equal(payload.state_omitted, true);
    assert.equal(app.storage.has('budget-web-state-v2'), true);
  });
});

test('ordinary unregister carries a revision-guarded entity bundle', () => {
  const app = loadAppForTest();
  app.seed();
  app.entity().options.region = 'Overseas';
  app.mark('options');
  let beaconBody = null;
  app.setBeacon((_url, blob) => { beaconBody = blob; return true; });
  app.unregister();
  return beaconBody.text().then((text) => {
    const payload = JSON.parse(text);
    assert.equal(payload.state.schemaVersion, 2);
    assert.equal(payload.state.months.length, 1);
    assert.equal(payload.state.months[0].base_revision, 1);
    assert.equal(payload.state.months[0].data.options.region, 'Overseas');
  });
});

test('bfcache pagehide leaves the tab registered and later edits remain writable', async () => {
  const app = loadAppForTest();
  app.seed();
  app.register();
  app.dispatchWindow('pagehide', { persisted: true });
  app.entity().options.region = 'Overseas';
  app.mark('options');
  let writes = 0;
  app.setApi(async (_url, options = {}) => {
    if (options.method === 'PUT') writes += 1;
    return { ...app.entity(), revision: 2 };
  });
  assert.equal(await app.flush(), true);
  assert.equal(writes, 1);
});

test('missing heartbeat registration is restored only while the page is still active', async () => {
  const active = loadAppForTest();
  const activeCalls = [];
  active.setApi(async (url) => {
    activeCalls.push(url);
    if (url === '/api/tabs/heartbeat') return { open_tabs: 0, registered: false };
    if (url === '/api/tabs/register') return { open_tabs: 1 };
    throw new Error(`unexpected ${url}`);
  });
  await active.heartbeat();
  assert.deepEqual(activeCalls, ['/api/tabs/heartbeat', '/api/tabs/register']);
  clearTimeout(active.lifecycleRuntime.tabHeartbeatTimer);

  const closing = loadAppForTest();
  const closingCalls = [];
  let resolveHeartbeat;
  closing.setApi((url) => {
    closingCalls.push(url);
    if (url === '/api/tabs/heartbeat') {
      return new Promise((resolve) => { resolveHeartbeat = resolve; });
    }
    if (url === '/api/tabs/register') return Promise.resolve({ open_tabs: 1 });
    throw new Error(`unexpected ${url}`);
  });
  closing.setBeacon(() => true);
  const pendingHeartbeat = closing.heartbeat();
  closing.unregister();
  resolveHeartbeat({ open_tabs: 0, registered: false });
  await pendingHeartbeat;
  assert.deepEqual(closingCalls, ['/api/tabs/heartbeat'],
    '页面注销后返回的迟到心跳不得再次注册标签页');
  assert.equal(closing.lifecycleRuntime.tabUnregistered, true);
  assert.equal(closing.lifecycleRuntime.tabHeartbeatTimer, null);
});

test('a rejected persist chain is normalized so later writes are not poisoned', async () => {
  const app = loadAppForTest();
  app.seed();
  app.entity().options.region = 'Overseas';
  app.mark('options');
  app.poisonQueue();
  app.setApi(async (_url, options = {}) => ({ ...app.entity(), ...options.body.data, revision: 2 }));
  const first = app.persist('now');
  await assert.rejects(first, /queue setup failed/);
  // persist() always replaces the public queue with a settled continuation.
  assert.equal(await app.persist('now'), true);
});

test('edits during pending month and global PUTs survive the acknowledgement and reach disk', async () => {
  const app = loadAppForTest();
  const original = app.seed();
  const field = 'annualBudgetsByYear';
  app.entity().options.region = 'Overseas';
  app.mark('options');
  app.state[field] = { 2026: { CNY: 12 } };
  app.markGlobal(field);
  const requests = [];
  app.setApi(async (url, { body }) => {
    requests.push({ url, body });
    if (url.endsWith('/2026-09')) {
      if (body.base_revision === 1) {
        app.entity().options.includeTravel = true;
        app.mark('options');
      }
      return { ...original, ...body.data, revision: body.base_revision + 1 };
    }
    if (body.base_revision === 1) {
      app.state[field][2026].CNY = 123;
      app.markGlobal(field);
    }
    return { schemaVersion: 2, ...body.data, revision: body.base_revision + 1 };
  });
  assert.equal(await app.flush(), true);
  assert.equal(app.entity().options.includeTravel, true);
  assert.equal(app.state[field][2026].CNY, 123);
  assert.equal(requests.filter((r) => r.url.endsWith('/2026-09')).at(-1).body.data.options.includeTravel, true);
  assert.equal(requests.filter((r) => r.url === '/api/global').at(-1).body.data[field][2026].CNY, 123);
  assert.equal(app.dirty().length, 0);
  assert.equal(app.runtime.dirtyGlobalFields.size, 0);
});

test('global CAS merges remote assets and independently edited years into the retry', async () => {
  const app = loadAppForTest();
  app.seed();
  app.state.annualBudgetsByYear = { 2026: { CNY: 100 } };
  app.markGlobal('annualBudgetsByYear');
  const latest = { schemaVersion: 2, revision: 2, annualBudgetsByYear: { 2025: { CNY: 55 } },
    annualResultsByYear: {}, assetPortfoliosById: { current: { items: [] } } };
  let sent;
  app.setApi(async (_url, options) => {
    if (options.method !== 'PUT') return latest;
    if (options.body.base_revision === 1) throw Object.assign(new Error('conflict'), { code: 'STATE_CONFLICT' });
    sent = options.body.data;
    return { schemaVersion: 2, ...sent, revision: 3 };
  });
  assert.equal(await app.flush(), true);
  assert.deepEqual(JSON.parse(JSON.stringify(sent.annualBudgetsByYear)), { 2025: { CNY: 55 }, 2026: { CNY: 100 } });
  assert.deepEqual(JSON.parse(JSON.stringify(sent.assetPortfoliosById)), latest.assetPortfoliosById);
});

test('closing a clean tab preserves the other tabs’ unsaved drafts', async () => {
  const storage = new Map();
  for (const [tab, amount] of [['one', 1], ['two', 2]]) {
    const app = loadAppForTest(storage, tab);
    app.seed();
    app.state.annualBudgetsByYear = { 2026: { CNY: amount } };
    app.markGlobal('annualBudgetsByYear');
  }
  const clean = loadAppForTest(storage, 'clean');
  clean.seed();
  clean.setBeacon(() => true);
  clean.unregister();
  assert.deepEqual(Array.from(await clean.recoveryDrafts(), (draft) => draft.bundle.global.annualBudgetsByYear[2026].CNY).sort(), [1, 2]);
});

test('独立离线草稿恢复时只应用实际编辑的年份，并保留其它年份', async () => {
  const storage = new Map();
  const field = 'annualBudgetsByYear';
  const start = { 2025: { CNY: 1 }, 2026: { CNY: 1 } };
  for (const [year, amount] of [[2025, 11], [2026, 22]]) {
    const app = loadAppForTest(storage, String(year));
    app.seed();
    app.runtime.globalBaseline[field] = structuredClone(start);
    app.state[field] = structuredClone(start);
    app.state[field][year].CNY = amount;
    app.markGlobal(field);
  }
  const app = loadAppForTest(storage, 'recovered');
  app.seed();
  app.state[field] = { ...start, 2024: { CNY: 3 } };
  app.setApi(async (_url, { body }) => ({ schemaVersion: 2, ...body.data, revision: body.base_revision + 1 }));
  for (const { bundle } of await app.recoveryDrafts()) {
    assert.ok(app.recover(bundle));
    assert.ok(await app.persist('now'));
  }
  assert.deepEqual(JSON.parse(JSON.stringify(app.state[field])),
    { 2024: { CNY: 3 }, 2025: { CNY: 11 }, 2026: { CNY: 22 } });
});

test('另一页重算后，修改行程可以沿用新结果详情并将其标为待重算', async () => {
  const app = loadAppForTest();
  const month = app.seed();
  month.result = { summary: { total: 1 }, stale: false };
  app.entity().result = structuredClone(month.result);
  app.baseline().result = structuredClone(month.result);
  const latest = { ...month, revision: 2, result: { summary: { total: 2 }, stale: false } };
  app.entity().itinerary.Shenzhen[0].end = '2026-09-03';
  app.saveState(['itinerary']);
  assert.deepEqual(Array.from(app.dirty()), ['itinerary']);
  app.setApi(async (_url, options) => {
    if (options.method !== 'PUT') return latest;
    if (options.body.base_revision === 1) throw Object.assign(new Error('conflict'), { code: 'STATE_CONFLICT' });
    assert.equal(options.body.data.result.summary.total, 2);
    return { ...latest, ...options.body.data, revision: 3 };
  });
  assert.ok(await app.persist('now'));
  assert.ok(app.entity().result.stale);
  assert.equal(app.entity().itinerary.Shenzhen[0].end, '2026-09-03');
});

test('空的成功响应不能丢弃草稿或触发无限次保存', async () => {
  const app = loadAppForTest();
  app.seed();
  app.state.annualBudgetsByYear = { 2026: { CNY: 27 } };
  app.markGlobal('annualBudgetsByYear');
  app.entity().options.region = 'Overseas';
  app.mark('options');
  let calls = 0;
  app.setApi(async () => { calls += 1; assert.ok(calls <= 2); return {}; });
  assert.equal(await app.persist('now'), false);
  assert.equal(calls, 2);
  assert.deepEqual(Array.from(app.dirty()), ['options']);
  assert.ok(app.runtime.dirtyGlobalFields.has('annualBudgetsByYear'));
  assert.equal(app.state.annualBudgetsByYear[2026].CNY, 27);
});

test('旧格式首月订阅草稿可与另一标签已建立月份的订阅合并', () => {
  const app = loadAppForTest();
  const month = app.seed();
  app.entity().subscriptions = { items: [{ id: 'inherited' }], retiredIds: ['retired'] };
  const local = { ...month, revision: 0, subscriptions: { items: [{ id: 'local' }] } };
  assert.ok(app.recover({ schemaVersion: 2, months: { '2026-09': local },
    dirty: { months: { '2026-09': ['subscriptions'] }, global: [] } }));
  assert.deepEqual(Array.from(app.entity().subscriptions.items, (item) => item.id), ['inherited', 'local']);
  assert.deepEqual(Array.from(app.entity().subscriptions.retiredIds), ['retired']);
});

test('只有服务确认了对应旧标签页才清理已保存草稿，稍后心跳能补确认', async () => {
  const storage = new Map();
  const old = loadAppForTest(storage, 'previous');
  old.seed();
  old.state.annualBudgetsByYear = { 2025: { CNY: 7 } };
  old.markGlobal('annualBudgetsByYear');
  const page = loadAppForTest(storage, 'new');
  page.seed();
  const [draft] = await page.recoveryDrafts();
  const replies = [{}, { registered: true, recovered_tab_id: 'different' },
    { registered: true, recovered_tab_id: 'previous' }];
  page.setApi(async (_url, { body }) => {
    assert.equal(body.recovered_tab_id, 'previous');
    return replies.shift();
  });
  await page.retireDraft(draft);
  assert.ok(storage.has(draft.key));
  await page.retryDrafts();
  assert.ok(storage.has(draft.key));
  await page.retryDrafts();
  assert.equal(storage.has(draft.key), false);
});
