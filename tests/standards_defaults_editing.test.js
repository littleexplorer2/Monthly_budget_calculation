'use strict';

/**
 * 预算标准页「当月预算」与「服务器默认预算标准」两个独立区域的回归测试。
 * 关键约定：保存默认标准绝不改动当月预算；默认标准编辑区是独立区域，可随时展开/收起。
 * 用 vm 加载 app.js（不依赖浏览器），只覆盖纯逻辑与渲染流程不抛异常。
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
  // 每个选择器返回同一个元素，便于断言渲染结果（浏览器里也是同一个节点）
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
      restoreFactoryDefaults: modules.standardsEditor.restoreFactoryDefaults,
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
        // 该逻辑测试不执行异步 init；显式模拟 v2 实体读取已成功，
        // 否则生产代码会正确地把初始化窗口视为只读。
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
            // 真实 /api/meta 的注册表里包含全部旅居地点，不能把它当成「新建」列表
            { key: 'Shanghai', name: '内地', category: 'travel', currency: 'CNY' },
            { key: 'Taipei', name: '台湾', category: 'travel', currency: 'TWD' },
          ],
          location_names: { Shenzhen: '深圳', Shanghai: '内地', Taipei: '台湾' },
          currency_names: { CNY: '人民币', TWD: '新台币' },
          currencies: ['CNY', 'USD', 'HKD'],
          regions: [{ key: 'Mainland', name: '内地' }, { key: 'Overseas', name: '境外' }],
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

test('恢复出厂默认后重新启用默认标准入口和保存状态', async () => {
  const app = loadAppForTest();
  app.seed();
  const button = app.el('#btn-defaults-modal');
  const savedMeta = { ...app.state.meta, defaults_revision: '1'.repeat(64), default_subscriptions: [] };
  app.setApi(async (url, request) => {
    assert.equal(url, '/api/defaults/reset');
    assert.equal(request.body.base_revision, '0'.repeat(64));
    assert.equal(button.disabled, true);
    return savedMeta;
  });
  await app.restoreFactoryDefaults();
  assert.equal(app.state.meta.defaults_revision, savedMeta.defaults_revision);
  assert.equal(button.disabled, false);
  app.openDefaultsModal();
  assert.equal(app.state.editingDefaults, true);
});

test('打开默认配置不会把当月临时地点或币种隐式提升为服务器默认值', () => {
  const app = loadAppForTest();
  app.seed();
  app.state.customLocations = [
    { key: 'Temporary', name: '临时地点', category: 'variable', currency: 'EUR' },
  ];
  app.state.customCurrencies = { EUR: '欧元' };
  app.state.standards.variable.Temporary = { EUR: 99 };
  app.beginDefaultsDraft();

  assert.equal(app.state.defaultsDraft.standards.variable.Temporary, undefined);
  assert.equal(app.state.defaultsDraft.locations.some((item) => item.key === 'Temporary'), false);
  assert.equal(app.state.defaultsDraft.currencyNames.EUR, undefined);
});

test('当月预算里与默认值不同的行会带「与默认值不同」标记，但不带任何改动按钮', () => {
  const app = loadAppForTest();
  app.seed();
  assert.equal(app.monthDiffChip('variable', 'Shenzhen', 'CNY', ''), '');

  app.state.standards.variable.Shenzhen.CNY = 100;
  const chip = app.monthDiffChip('variable', 'Shenzhen', 'CNY', '');
  assert.match(chip, /与默认值不同/);
  assert.match(chip, /默认 80/);
  assert.match(chip, /data-action="chip"/);
  assert.doesNotMatch(chip, /<button/, '当月标记不应带按钮，避免误改另一区域');
});

test('所有金额输入都带 data-field 属性，保证局部刷新能命中', () => {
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
    assert.match(html, new RegExp(`data-field="${field}"`), `${cat}.${loc}.${curr}.${field} 缺少 data-field`);
  }
});

test('旅居每日/单次按字段分别标记差异', () => {
  const app = loadAppForTest();
  app.seed();
  app.state.standards.travel.Shanghai.CNY.once = 300;
  assert.equal(app.monthDiffChip('travel', 'Shanghai', 'CNY', 'daily'), '');
  assert.match(app.monthDiffChip('travel', 'Shanghai', 'CNY', 'once'), /默认 200/);
});

test('默认标准是独立区域：改动只进草稿，不写当月覆盖', () => {
  const app = loadAppForTest();
  app.seed();
  assert.equal(app.state.editingDefaults, false, '默认收起');

  app.openDefaultsModal();
  assert.equal(app.state.editingDefaults, true);
  assert.equal(app.defaultsDraftDirty(), false, '刚展开时草稿应与已保存默认值一致');

  app.state.defaultsDraft.standards.variable.Shenzhen.CNY = 120;
  assert.equal(app.defaultsDraftDirty(), true);
  assert.equal(app.state.standards.variable.Shenzhen.CNY, 80, '当月数值不应被默认草稿改动');
  assert.equal(app.state.monthsByKey['2026-09'].standards.variable.Shenzhen.CNY, 80,
    '默认草稿不应写进当月实体');

  const chip = app.defaultsDiffChip('variable', 'Shenzhen', 'CNY', '');
  assert.match(chip, /与已保存默认值不同/);
  assert.match(chip, /revert-row/, '默认区域应提供还原');
  assert.match(chip, /data-action="chip"/);
});

test('保存默认标准后当月数值保持不变（不会被覆盖）', () => {
  const app = loadAppForTest();
  app.seed();
  app.openDefaultsModal();
  const monthSnapshot = JSON.stringify(app.state.standards);
  app.state.defaultsDraft.standards.variable.Shenzhen.CNY = 120;

  // 模拟服务端返回新默认标准
  const meta = JSON.parse(JSON.stringify(app.state.meta));
  meta.default_standards.variable.Shenzhen.CNY = 120;
  app.refreshDefaultsAfterServerChange(meta);

  assert.equal(app.state.meta.default_standards.variable.Shenzhen.CNY, 120, '默认标准已更新');
  assert.equal(app.state.standards.variable.Shenzhen.CNY, 80, '当月数值必须保持不变');
  assert.equal(JSON.stringify(app.state.standards), monthSnapshot, '当月标准结构整体不变');
  assert.equal(app.defaultsDraftDirty(), false, '保存后草稿与新的默认值一致');
  assert.equal(app.state.editingDefaults, true, '保存后编辑区保持展开');
});

test('保存默认标准不写任何月份实体，重载后既有快照仍保持旧值', async () => {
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

  assert.deepEqual(calls, ['/api/defaults'], '修改默认值不得打开或改写任何月份实体');
  const savedMonth = persistedBundle.standards;
  assert.equal(savedMonth._snapshot, true, '当月必须固化为完整快照');
  assert.equal(savedMonth.variable.Shenzhen.CNY, 80);

  // 模拟默认值已改变后的全新页面加载：月份实体仍携带旧标准快照。
  const reloaded = loadAppForTest();
  reloaded.seed();
  reloaded.state.meta = JSON.parse(JSON.stringify(nextMeta));
  reloaded.resetStandardsToDefault();
  reloaded.state.monthsByKey['2026-09'] = JSON.parse(JSON.stringify(persistedBundle));
  reloaded.loadOverrides();

  assert.equal(
    JSON.stringify(reloaded.state.standards),
    JSON.stringify(monthBeforeSave),
    '重载不得用新默认值覆盖当月旧标准',
  );
});

test('默认标准保存失败不改写任何月份实体或本地默认基线', async () => {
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
    if (url === '/api/defaults') throw new Error('默认标准写盘失败');
    if (url === '/api/meta') return JSON.parse(JSON.stringify(app.state.meta));
    throw new Error(`unexpected request: ${url}`);
  });

  await app.saveDefaultStandardsToServer();

  assert.deepEqual(calls, ['/api/defaults', '/api/meta']);
  assert.equal(app.state.meta.default_standards.variable.Shenzhen.CNY, oldDefault);
  assert.equal(JSON.stringify(app.state.monthsByKey['2026-09']), monthBefore);
  assert.deepEqual(toasts.at(-1), { message: '默认标准写盘失败', type: 'error' });
});

test('默认配置 revision 冲突后刷新基线并保留本页草稿', async () => {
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

test('默认标准保存开始后冻结提交体，并在请求期间阻止重复提交', async () => {
  const app = loadAppForTest();
  app.seed();
  app.openDefaultsModal();
  const draft = app.state.defaultsDraft;
  draft.standards.variable.Shenzhen.CNY = 120;
  draft.standards.variable.Custom = { EUR: 50 };
  draft.locations.push({ key: 'Custom', name: '原地点名', category: 'variable', currency: 'EUR' });
  draft.locationNames.Custom = '原地点名';
  draft.currencyNames.EUR = '原币种名';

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
  assert.equal(app.el('#btn-save-defaults').disabled, true, '等待默认标准写入时应立即禁用重复保存');

  // 模拟用户在慢速 defaults POST 期间继续编辑草稿；提交体必须仍使用点击保存时的值。
  draft.standards.variable.Shenzhen.CNY = 999;
  draft.standards.variable.Custom.EUR = 888;
  draft.locations.find((item) => item.key === 'Custom').name = '后来地点名';
  draft.locationNames.Custom = '后来地点名';
  draft.currencyNames.EUR = '后来币种名';
  await app.saveDefaultStandardsToServer();

  releaseDefaultsWrite();
  await firstSave;

  assert.deepEqual(calls, ['/api/defaults'], '重复点击不得启动第二条保存管线');
  assert.equal(defaultsBody.variable.Shenzhen.CNY, 120);
  assert.equal(defaultsBody.variable.Custom.EUR, 50);
  assert.equal(defaultsBody.location_names.Custom, '原地点名');
  assert.equal(defaultsBody.currency_names.EUR, '原币种名');
  assert.equal(app.el('#btn-save-defaults').disabled, false, '保存结束后应恢复按钮');
});

test('普通状态持久化只写当前月份完整标准快照', async () => {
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
  assert.equal(Object.hasOwn(saved, 'fixed'), false, '订阅固定预算不得写回月份标准覆盖');
  assert.equal(Object.hasOwn(saved, 'extra'), false, '旧额外预算不得写回月份标准覆盖');

  const reloaded = loadAppForTest();
  reloaded.seed();
  reloaded.state.meta.default_standards.variable.Shenzhen.CNY = 777;
  reloaded.resetStandardsToDefault();
  reloaded.state.monthsByKey['2026-09'].standards = saved;
  reloaded.loadOverrides();
  assert.equal(reloaded.state.standards.variable.Shenzhen.CNY, 95,
    '另一标签修改默认值后，已保存月份不得按新默认值重新解释');
});

test('收起编辑区会丢弃草稿；重新展开又能拿到干净的草稿', () => {
  const app = loadAppForTest();
  app.seed();
  app.openDefaultsModal();
  app.state.defaultsDraft.standards.variable.Shenzhen.CNY = 120;

  app.reconstructDefaultsDraft();
  app.closeDefaultsModal();
  assert.equal(app.state.editingDefaults, false);
  assert.equal(app.defaultsDraftDirty(), false, '收起后不再算作有未保存改动');
  assert.equal(app.state.standards.variable.Shenzhen.CNY, 80, '收起不应改动当月');

  app.openDefaultsModal();
  assert.equal(app.state.defaultsDraft.standards.variable.Shenzhen.CNY, 80, '重新展开应为已保存默认值');
});

test('两个区域的输入互不影响（当月改当月，默认改草稿）', () => {
  const app = loadAppForTest();
  app.seed();
  app.openDefaultsModal();

  // 当月输入：只改 state.standards 与当月覆盖
  app.applyMonthInput('variable', 'Shenzhen', 'CNY', '', 95);
  assert.equal(app.state.standards.variable.Shenzhen.CNY, 95);
  assert.equal(app.state.defaultsDraft.standards.variable.Shenzhen.CNY, 80, '默认草稿不受影响');
  assert.equal(app.state.monthsByKey['2026-09'].standards.variable.Shenzhen.CNY, 95, '当月改动应写入实体快照');

  // 默认区域输入：只改草稿
  app.applyDefaultsInput('variable', 'Shenzhen', 'CNY', '', 130);
  assert.equal(app.state.defaultsDraft.standards.variable.Shenzhen.CNY, 130);
  assert.equal(app.state.standards.variable.Shenzhen.CNY, 95, '当月数值不受默认草稿影响');
});

test('还原把草稿中的某项恢复为已保存默认值', () => {
  const app = loadAppForTest();
  app.seed();
  app.openDefaultsModal();
  app.state.defaultsDraft.standards.variable.Shenzhen.CNY = 120;
  assert.equal(app.defaultsDraftDirty(), true);

  app.restoreDefaultEntry('variable', 'Shenzhen', 'CNY', '');
  assert.equal(app.state.defaultsDraft.standards.variable.Shenzhen.CNY, 80);
  assert.equal(app.defaultsDraftDirty(), false);
});

test('渲染两个区域都不抛异常（含旅居开关）', () => {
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

/* ---------- 默认标准弹窗的显示范围（显示所有默认预算） ---------- */

test('未勾选「显示全部旅居预算」时只列本月行程里的旅居地点', () => {
  const app = loadAppForTest();
  app.seed();
  app.openDefaultsModal();
  app.state.monthsByKey['2026-09'].itinerary = { Shanghai: [{ start: '2026-09-01', end: '2026-09-03' }] };
  app.state.region = 'Overseas';

  const scope = app.defaultsScope();
  assert.deepEqual(Array.from(scope.travelLocs), ['Shanghai'], '只显示本月行程里的旅居地点');
});

test('勾选「显示全部旅居预算」时列出所有旅居地点', () => {
  const app = loadAppForTest();
  app.seed();
  app.openDefaultsModal();
  app.state.defaultsShowAll = true;

  const scope = app.defaultsScope();
  assert.deepEqual(Array.from(scope.travelLocs), ['Shanghai', 'Taipei'], '未出现在本月行程里的旅居地点也要显示');
});

test('默认标准弹窗的旅居预算不再依赖「包含旅居」开关，且不再只列已勾选地点', () => {
  const app = loadAppForTest();
  app.seed();
  assert.equal(app.state.includeTravel, false, '本月未勾选「包含旅居」');
  app.openDefaultsModal();
  app.renderStandards();

  const host = app.el('.defaults-editor');
  assert.match(host.innerHTML, /旅居预算/, '关掉旅居开关时默认标准弹窗仍应有旅居预算');
  assert.match(
    host.innerHTML,
    /class="defaults-travel-block">[\s\S]*?class="sheet-head"[\s\S]*?data-table="travel"/,
    '旅居标题和列表应属于同一布局块，避免二次分隔与多余纵向留白',
  );
  assert.match(host.innerHTML, /data-table="travel"/);
  assert.doesNotMatch(host.innerHTML, /Taipei/, '未勾选时只列本月行程里的旅居地点');
  assert.match(host.innerHTML, /＋ 新建旅居地点/, '没有可编辑地点时也要能新建');

  app.state.region = 'Overseas';
  app.state.defaultsShowAll = true;
  app.renderDefaultsPanel();
  assert.doesNotMatch(host.innerHTML, /data-table="fixed"/, '默认弹窗不再提供手工固定预算入口');
  assert.doesNotMatch(host.innerHTML, /兼容额外预算/);
  assert.match(host.innerHTML, /Taipei/, '勾选后显示全部旅居地点');
});

test('显示范围开关只影响展示：不改数值、不写覆盖、不发请求', () => {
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

  assert.equal(JSON.stringify(app.state.standards), monthSnapshot, '当月标准不应被显示范围影响');
  assert.equal(JSON.stringify(app.state.defaultsDraft.standards), draftSnapshot, '草稿不应被显示范围影响');
  assert.equal(app.state.monthsByKey['2026-09'].standards.variable.Shenzhen.CNY, 80,
    '显示范围不应改写当月标准实体');
  assert.equal(app.fetchCalls.length, callsBefore, '显示范围切换不应发任何请求');
  assert.equal(app.defaultsDraftDirty(), false);
});

test('当月预算面板仍按「包含旅居」与勾选过滤，不受默认标准弹窗影响', () => {
  const app = loadAppForTest();
  app.seed();
  app.state.defaultsShowAll = true;
  app.renderStandards();
  assert.equal(app.el('#travel-standards-host').innerHTML, '', '未勾选「包含旅居」时当月面板没有旅居小节');

  app.state.includeTravel = true;
  app.state.travelSelected = new Set(['Taipei']);
  app.renderStandards();
  const host = app.el('#travel-standards-host');
  assert.match(host.innerHTML, /Taipei/);
  assert.doesNotMatch(host.innerHTML, /Shanghai/, '当月面板只显示本次勾选的旅居地点');
});

test('手工固定预算新建入口已停用，统一引导到订阅管理', () => {
  const app = loadAppForTest();
  app.seed();
  app.openDefaultsModal();

  const before = JSON.stringify(app.state.defaultsDraft.standards.fixed);
  assert.equal(app.openAddStandard('fixed', 'Overseas'), false);
  assert.equal(JSON.stringify(app.state.defaultsDraft.standards.fixed), before);
  assert.equal(app.defaultsDraftDirty(), false);
});

test('完整月份保留已从默认目录移除的地点、标准和历史名称', () => {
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

test('countStandardsDiffs 能正确检测 extra 币种差异', () => {
  const app = loadAppForTest();
  app.seed();
  const a = JSON.parse(JSON.stringify(app.state.meta.default_standards));
  const b = JSON.parse(JSON.stringify(app.state.meta.default_standards));
  assert.equal(app.countStandardsDiffs(a, b), 0);
  a.extra.USD = 15;
  assert.equal(app.countStandardsDiffs(a, b), 1);
});

test('恢复出厂默认响应丢失但服务器已恢复时按最新元数据同步', async () => {
  const app = loadAppForTest();
  app.seed();
  const resetMeta = {
    ...JSON.parse(JSON.stringify(app.state.meta)),
    defaults_customized: false,
    defaults_revision: '9'.repeat(64),
    default_subscriptions: [],
    default_subscriptions_configured: false,
    warnings: [],
  };
  const toasts = [];
  app.setToast((message, type) => toasts.push({ message, type }));
  app.setApi(async (url) => {
    if (url === '/api/defaults/reset') throw new Error('502 Bad Gateway');
    if (url === '/api/meta') return resetMeta;
    throw new Error(`unexpected request: ${url}`);
  });
  await app.restoreFactoryDefaults();
  assert.equal(app.state.meta.defaults_revision, '9'.repeat(64));
  assert.equal(app.state.meta.defaults_customized, false);
  assert.match(toasts.at(-1).message, /已恢复出厂默认/);
});

test('打开默认标准弹窗新增并保存新地点时，不污染当月列表且不崩溃', async () => {
  const app = loadAppForTest();
  app.seed();
  app.state.monthStandardsSnapshot = false;
  app.openDefaultsModal();
  const varTableBefore = app.el('#variable-standards-table').innerHTML;
  assert.equal((varTableBefore.match(/data-loc="Shenzhen"/g) || []).length, 1,
    '打开默认标准弹窗不应在当月可变预算表中把默认地点重复渲染为新建项');

  app.state.defaultsDraft.standards.variable.Tokyo = { JPY: 5000 };
  app.state.defaultsDraft.locations.push({ key: 'Tokyo', name: '东京', category: 'variable', currency: 'JPY' });
  app.state.defaultsDraft.locationNames.Tokyo = '东京';
  app.renderStandards();
  assert.match(app.el('.defaults-editor').innerHTML, /data-action="del-custom" data-loc="Tokyo"/,
    '默认弹窗新建的地点应提供删除按钮');
  assert.doesNotMatch(app.el('#variable-standards-table').innerHTML, /Tokyo/,
    '默认弹窗草稿新建的地点不得泄漏到当月面板');

  const nextMeta = JSON.parse(JSON.stringify(app.state.meta));
  nextMeta.defaults_revision = '2'.repeat(64);
  nextMeta.default_standards.variable.Tokyo = { JPY: 5000 };
  nextMeta.locations.push({ key: 'Tokyo', name: '东京', category: 'variable', currency: 'JPY' });
  nextMeta.location_names.Tokyo = '东京';
  app.refreshDefaultsAfterServerChange(nextMeta);
  assert.equal(app.state.standards.variable.Tokyo, undefined, '保存新默认地点不应改写当月标准');
  assert.doesNotMatch(app.el('#variable-standards-table').innerHTML, /Tokyo/);
});
