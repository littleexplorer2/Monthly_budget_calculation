'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createApp, defaultMetaFixture, defaultStateFixture } = require('./helpers/dom-stub');

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

async function waitFor(predicate) {
  for (let i = 0; i < 50; i += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.fail('等待异步请求超时');
}

test('统计面板已删除月度汇率走势分区和独立月度汇率请求', async () => {
  const { app, doc, requests } = createApp();
  await app.init();

  app.openSection('dashboard');

  assert.equal(app.state.activeSection, 'dashboard');
  assert.equal(doc.querySelector('#tab-dashboard').classList.contains('active'), true);
  assert.equal(doc.querySelector('#tab-analysis').classList.contains('active'), true);
  assert.equal(doc.querySelector('.dashboard-nav-item[data-dashboard-tab="rates"]'), null);
  assert.equal(doc.querySelector('#tab-rates'), null);
  assert.equal(requests.some((request) => request.url.includes('/api/rates?')), false);
  assert.deepEqual(
    doc.querySelectorAll('.dashboard-nav-item').map((node) => node.dataset.dashboardTab),
    ['analysis', 'assets'],
  );
});

test('月度计算期间切月后，响应仍保存到发起月份且不污染当前月份结果', async () => {
  const calculation = deferred();
  const initialState = { version: 1, year: 2026, month: 9, itineraryByMonth: {
    '2026-09': { Shenzhen: [{ start: '2026-09-01', end: '2026-09-02' }] },
  } };
  const { app, doc, requests } = createApp({
    state: initialState,
    monthlyBudget: () => calculation.promise,
  });
  await app.init();
  const pending = app.calculate();
  await waitFor(() => requests.some((request) => request.url.endsWith('/calculate')));
  await app.changeMonth(1);
  calculation.resolve({
    summary: {
      '计算月份': '2026-09',
      '居住区域': 'Mainland',
      '总预算(人民币)': 321,
      '可变费用合计(人民币)': 321,
      '固定费用合计(人民币)': 0,
      '额外预算合计(人民币)': 0,
    },
    daily_details: [],
    fixed_details: [],
    extra_details: [],
    warnings: [],
  });
  await pending;

  const calculateRequest = requests.find((request) => request.url.endsWith('/calculate'));
  assert.equal(calculateRequest.url, '/api/months/2026-09/calculate');
  assert.equal(calculateRequest.body.base_revision, 1);
  assert.equal(app.state.month, 10);
  assert.equal(app.state.monthsByKey['2026-09'].result.summary['总预算(人民币)'], 321);
  assert.equal(app.state.monthsByKey['2026-10'].result, null);
  assert.equal(app.state.calcResult, null, '当前十月不应展示九月返回的结果');
  assert.equal(doc.querySelector('#tab-result').classList.contains('active'), false,
    '切到十月后，九月响应不应强制跳转到结果页');

  assert.equal(requests.some((request) => (
    request.url === '/api/months/2026-09' && request.method === 'PUT'
      && request.body.data.result
  )), false, '计算结果只由 calculate-and-save 端点落盘');
});

test('月度计算期间输入发生变化时，后端 revision CAS 拒绝保存旧结果', async () => {
  const calculation = deferred();
  const initialState = { version: 1, year: 2026, month: 9, itineraryByMonth: {
    '2026-09': { Shenzhen: [{ start: '2026-09-01', end: '2026-09-02' }] },
  } };
  const { app, requests } = createApp({
    state: initialState,
    monthlyBudget: () => calculation.promise,
  });
  await app.init();
  const pending = app.calculate();
  await waitFor(() => requests.some((request) => request.url.endsWith('/calculate')));
  app.state.region = 'Overseas';
  await app.saveMonthlyState();
  calculation.resolve({
    summary: {
      '计算月份': '2026-09',
      '居住区域': 'Mainland',
      '总预算(人民币)': 123,
      '可变费用合计(人民币)': 123,
      '固定费用合计(人民币)': 0,
      '额外预算合计(人民币)': 0,
    },
    daily_details: [], fixed_details: [], extra_details: [], warnings: [],
  });
  assert.equal(await pending, false);

  const saved = app.state.monthsByKey['2026-09'];
  assert.equal(saved.options.region, 'Overseas');
  assert.equal(saved.result, null);
});

test('订阅页恢复按钮接收服务器目录，同时保留响应前在同月编辑的其他字段', async () => {
  const resetResponse = deferred();
  const key = '2026-09';
  const regional = {
    id: 'regional', name: '海外项目', currency: 'HKD', cycle: 'monthly', amount: 48,
    included: true, includeByDefault: true, appliesTo: { Mainland: false, Overseas: true },
  };
  const state = {
    version: 1, year: 2026, month: 9,
    itineraryByMonth: { [key]: { Shenzhen: [{ start: `${key}-01`, end: `${key}-01` }] } },
    subscriptionsByMonth: { [key]: { items: [{ ...regional, amount: 60, appliesTo: {
      Mainland: true, Overseas: true,
    } }] } },
  };
  const fixture = createApp({ state, resetSubscriptions: async (request, current) => {
    assert.deepEqual(request.body, { base_revision: current.revision });
    await resetResponse.promise;
    const { included, ...catalogItem } = regional;
    fixture.meta.default_subscriptions = [catalogItem];
    fixture.meta.default_subscriptions_configured = true;
    return { ...current, revision: current.revision + 1,
      subscriptions: { items: [regional], retiredIds: [] } };
  } });
  const { app, doc, requests } = fixture;
  await app.init();
  assert.equal(app.state.meta.default_subscriptions.length, 0);
  const manualStart = doc.querySelector('#cal-manual-start');
  const manualEnd = doc.querySelector('#cal-manual-end');
  manualStart.value = `${key}-12`;
  manualEnd.value = `${key}-17`;
  const button = doc.querySelector('#btn-reset-subscriptions');
  assert.equal(button.disabled, false);
  assert.ok(doc.querySelector('[data-subscription-id="regional"]'));
  button.click();
  assert.equal(button.disabled, true);
  assert.equal(doc.querySelector('#subscription-list').inert, true);
  await waitFor(() => requests.some((request) => request.url.endsWith('/subscriptions/reset')));
  app.state.includeTravel = true;
  app.saveMonthlyState(['options']);
  resetResponse.resolve();
  await waitFor(() => !button.disabled);

  const current = app.state.monthsByKey[key];
  assert.equal(current.options.includeTravel, true);
  assert.equal(current.itinerary.Shenzhen.length, 1);
  assert.equal(manualStart.value, `${key}-12`);
  assert.equal(manualEnd.value, `${key}-17`);
  assert.equal(app.state.meta.default_subscriptions[0].id, regional.id, '恢复后重新读取服务器已保存的目录');
  assert.equal(app.state.standards.fixed.Mainland.HKD, 0);
  assert.equal(app.state.standards.fixed.Overseas.HKD, 48);
  assert.equal(doc.querySelector('[data-subscription-id="regional"]'), null);
  assert.equal(doc.querySelector('#subscription-list').inert, false);
  doc.querySelector('#region-seg [data-region="Overseas"]').click();
  assert.equal(doc.querySelector('[data-subscription-id="regional"] input[data-subscription-field="includeByDefault"]').checked, true);
  await app.navigateToMonth(2026, 8);
  const savedOptions = requests.find((request) => request.url === `/api/months/${key}` && request.method === 'PUT');
  assert.equal(savedOptions.body.base_revision, current.revision);
  assert.equal(savedOptions.body.data.options.includeTravel, true);
  assert.equal(savedOptions.body.data.options.region, 'Overseas');
  assert.equal(savedOptions.body.data.subscriptions.items[0].amount, 48);
});

test('恢复默认订阅失败时保留本月项目并重新启用按钮', async () => {
  const key = '2026-09';
  const state = { version: 1, year: 2026, month: 9, subscriptionsByMonth: { [key]: { items: [
    { id: 'monthly', name: '本月项目', currency: 'CNY', cycle: 'monthly', amount: 5,
      included: true, includeByDefault: false },
  ] } } };
  const { app, doc } = createApp({ state, resetSubscriptions: () => ({
    status: 400, error: { code: 'BAD_REQUEST', message: '尚未保存默认订阅目录' },
  }) });
  await app.init();
  const button = doc.querySelector('#btn-reset-subscriptions');
  button.click();
  await waitFor(() => !button.disabled);
  assert.equal(app.state.monthsByKey[key].subscriptions.items[0].id, 'monthly');
  assert.match(doc.querySelector('#toast').textContent, /尚未保存默认订阅目录/);
});

test('恢复发生跨标签冲突时保留行程草稿并核对服务器的新修订', async () => {
  const key = '2026-09';
  const state = { version: 1, year: 2026, month: 9,
    optionsByMonth: { [key]: { region: 'Mainland', includeTravel: false } },
  };
  const revisions = [];
  const { app, doc } = createApp({ state, resetSubscriptions: (request, current) => {
    revisions.push(request.body.base_revision);
    if (revisions.length === 1) return { status: 409,
      error: { code: 'STATE_CONFLICT', message: '核对后再恢复' },
      month: { ...current, revision: current.revision + 1, options: { ...current.options, includeTravel: true } },
    };
    assert.equal(request.body.base_revision, current.revision);
    return current;
  } });
  await app.init();
  const manualStart = doc.querySelector('#cal-manual-start');
  manualStart.value = `${key}-15`;
  const button = doc.querySelector('#btn-reset-subscriptions');
  button.click();
  await waitFor(() => !button.disabled);
  assert.match(doc.querySelector('#toast').textContent, /核对后再恢复/);
  assert.equal(app.state.includeTravel, true);
  assert.equal(manualStart.value, `${key}-15`);
  button.click();
  await waitFor(() => !button.disabled);
  assert.deepEqual(revisions, [1, 2]);
  assert.match(doc.querySelector('#toast').textContent, /已恢复/);
  assert.equal(manualStart.value, `${key}-15`);
});

test('取消计入默认保存期间禁用当月恢复，保存完成后使用新目录', async () => {
  const key = '2026-09';
  const meta = defaultMetaFixture();
  const item = { id: 'monthly', name: '默认项目', currency: 'CNY', cycle: 'monthly', amount: 5, includeByDefault: true };
  meta.default_subscriptions = [item];
  meta.default_subscriptions_configured = true;
  const state = { version: 1, year: 2026, month: 9, subscriptionsByMonth: { [key]: { items: [
    { ...item, included: true },
  ] } } };
  const save = deferred();
  const fixture = createApp({
    state, meta, defaultsFailure: () => save.promise,
    resetSubscriptions(request, current) {
      assert.equal(request.body.base_revision, current.revision);
      assert.equal(fixture.meta.default_subscriptions.find((entry) => entry.id === item.id).includeByDefault, false);
      return { ...current, revision: current.revision + 1, subscriptions: { items: [], retiredIds: [] } };
    },
  });
  const { app, doc, requests } = fixture;
  await app.init();
  const cancel = doc.querySelector('input[data-subscription-field="includeByDefault"]');
  const button = doc.querySelector('#btn-reset-subscriptions');
  const before = requests.length;
  cancel.checked = false;
  cancel.dispatchEvent({ type: 'change', bubbles: true, target: cancel });
  assert.equal(button.disabled, true);
  button.click();
  assert.equal(requests.some((request) => request.url.endsWith('/subscriptions/reset')), false);
  save.resolve(null);
  await waitFor(() => !button.disabled);
  assert.equal(app.state.monthsByKey[key].subscriptions.items[0].includeByDefault, true);
  button.click();
  await waitFor(() => !button.disabled);
  assert.deepEqual(requests.slice(before).map(({ method, url }) => [method, url]), [
    ['POST', '/api/defaults'], ['POST', `/api/months/${key}/subscriptions/reset`], ['GET', '/api/meta'],
  ]);
  assert.equal(app.state.monthsByKey[key].subscriptions.items.length, 0);
});

test('首次添加项目建立空目录月份后即可恢复为空目录', async () => {
  const { app, doc } = createApp({ state: { version: 1 }, resetSubscriptions: (request, current) => ({
    ...current, revision: current.revision + 1, subscriptions: { items: [], retiredIds: [] },
  }) });
  await app.init();
  const button = doc.querySelector('#btn-reset-subscriptions');
  assert.equal(button.disabled, true);
  app.addSubscription('CNY');
  const input = doc.querySelector('input[data-subscription-field="name"]');
  for (let attempt = 0; button.disabled && attempt < 20; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.equal(button.disabled, false);
  assert.equal(doc.querySelector('input[data-subscription-field="name"]'), input);
  button.click();
  await waitFor(() => !button.disabled);
  assert.equal(doc.querySelector('input[data-subscription-field="name"]'), null);
});
