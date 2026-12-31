'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { createApp, defaultMetaFixture } = require('./helpers/dom-stub.js');

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// 旧聚合状态只作为测试输入交给夹具中的一次性 v1 -> v2 适配器；应用初始化后
// 所有断言均读取正式的 monthsByKey/global v2 实体，避免把兼容结构带回生产运行时。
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

test('勾选订阅按币种驱动固定预算，年付金额按十二个月平均计入', async () => {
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
    '固定预算必须只读，不能形成第二套手工金额来源');
  assert.equal(doc.querySelectorAll('#subscription-list .subscription-currency-card').length, 3,
    'CNY / HKD / USD 应分成三栏');

  const yearly = doc.querySelector('[data-subscription-id="yearly-hkd"] input[data-subscription-field="included"]');
  yearly.checked = true;
  yearly.dispatchEvent({ type: 'change', bubbles: true, target: yearly });

  assert.equal(app.state.standards.fixed.Mainland.HKD, 100);
  assert.equal(app.state.standards.fixed.Overseas.HKD, 100);
  assert.equal(Object.hasOwn(monthEntity(app).standards, 'fixed'), false);
  assert.equal(Object.hasOwn(monthEntity(app).standards, 'extra'), false);
});

test('订阅名称与金额在输入时进入保存队列，不依赖失焦或 change 事件', async () => {
  const state = defaultStateFixture();
  state.subscriptionsByMonth['2026-09'] = {
    items: [subscription('annual', { name: '旧名称', currency: 'HKD', cycle: 'yearly', amount: 1200 })],
  };
  const { doc, app, requests } = createApp({ state });
  await app.init();

  const name = doc.querySelector('[data-subscription-id="annual"] input[data-subscription-field="name"]');
  name.focus();
  name.value = '年度会员';
  name.dispatchEvent({ type: 'input', bubbles: true, target: name });
  assert.equal(doc.querySelector('[data-subscription-id="annual"] input[data-subscription-field="name"]'), name,
    '输入期间不能重建正在编辑的输入框');
  assert.equal(monthEntity(app).subscriptions.items[0].name, '年度会员');

  const amount = doc.querySelector('[data-subscription-id="annual"] input[data-subscription-field="amount"]');
  amount.value = '2400';
  amount.dispatchEvent({ type: 'input', bubbles: true, target: amount });
  assert.equal(app.state.standards.fixed.Mainland.HKD, 200);

  await wait(360);
  const writes = requests.filter((request) => request.url === '/api/months/2026-09' && request.method === 'PUT');
  assert.ok(writes.length > 0);
  const saved = writes.at(-1).body.data.subscriptions.items[0];
  assert.equal(saved.name, '年度会员');
  assert.equal(saved.amount, 2400);
});

test('新月份完全按默认订阅目录生成，且修改目标月不反写过去月份', async () => {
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
  assert.deepEqual(JSON.parse(JSON.stringify(october.retiredIds)), []);

  const keep = doc.querySelector('[data-subscription-id="keep"] input[data-subscription-field="included"]');
  keep.checked = false;
  keep.dispatchEvent({ type: 'change', bubbles: true, target: keep });

  assert.equal(monthEntity(app, '2026-10').subscriptions.items[0].included, false);
  assert.equal(monthEntity(app).subscriptions.items[0].included, false,
    '九月原快照应保持原来的未勾选值');
  assert.equal(monthEntity(app).subscriptions.items[1].included, true,
    '修改十月不能改变九月的其它项目');
});

test('首次启用默认订阅目录时把旧月份项目迁入弹窗草稿，未保存前新月份不隐式继承旧月份', async () => {
  const meta = defaultMetaFixture();
  meta.default_subscriptions_configured = false;
  meta.default_subscriptions = [];
  const state = defaultStateFixture();
  state.subscriptionsByMonth['2026-09'] = {
    items: [
      subscription('keep', { name: '旧默认项目', includeByDefault: true }),
      subscription('skip', { name: '旧非默认项目', includeByDefault: false }),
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
  assert.ok(keep, '旧月份中仍计入默认的项目应进入默认配置草稿');
  assert.equal(skip, null, '未计入默认的项目不应显示在默认预算标准中');
  assert.equal(keep.checked, true);
  assert.equal(app.state.defaultsDraft.subscriptions.length, 2,
    '隐藏的非默认项目仍留在草稿中，保存时不会误改历史快照');

  assert.equal(await app.navigateToMonth(2026, 10), true);
  assert.deepEqual(JSON.parse(JSON.stringify(monthEntity(app, '2026-10').subscriptions.items)), [],
    '默认目录尚未保存时，新月份不应隐式继承上一月份的订阅');
  assert.deepEqual(JSON.parse(JSON.stringify(monthEntity(app, '2026-10').subscriptions.retiredIds)), []);
});

test('新增订阅并勾选计入默认会同步到默认预算标准，仅影响之后新建的月份而不改写已有月份', async () => {
  const meta = defaultMetaFixture();
  meta.default_subscriptions_configured = true;
  meta.default_subscriptions = [
    { id: 'keep', name: '保留项目', currency: 'USD', cycle: 'monthly', amount: 20, includeByDefault: true },
  ];
  const state = defaultStateFixture();
  state.subscriptionsByMonth['2026-08'] = {
    items: [subscription('keep', { name: '保留项目', amount: 8 })],
  };
  state.subscriptionsByMonth['2026-09'] = {
    items: [subscription('keep', { name: '保留项目', amount: 10, included: false, includeByDefault: true })],
  };
  state.subscriptionsByMonth['2026-10'] = {
    items: [subscription('keep', { name: '保留项目', amount: 12 })],
  };
  const { doc, app, requests } = createApp({ meta, state });
  await app.init();

  const cnyAdd = doc.querySelector('[data-subscription-currency="CNY"] [data-action="add-subscription"]');
  cnyAdd.click();
  const created = monthEntity(app, '2026-09').subscriptions.items.at(-1);
  assert.equal(created.includeByDefault, false, '当月新增订阅初始不计入默认，避免空草稿误写入默认目录');
  assert.equal(created.included, true);

  const row = doc.querySelector(`[data-subscription-id="${created.id}"]`);
  const nameInput = row.querySelector('input[data-subscription-field="name"]');
  nameInput.value = '机场订阅';
  nameInput.dispatchEvent({ type: 'input', bubbles: true, target: nameInput });
  const amountInput = row.querySelector('input[data-subscription-field="amount"]');
  amountInput.value = '15';
  amountInput.dispatchEvent({ type: 'input', bubbles: true, target: amountInput });

  const defaultToggle = row.querySelector('input[data-subscription-field="includeByDefault"]');
  defaultToggle.checked = true;
  defaultToggle.dispatchEvent({ type: 'change', bubbles: true, target: defaultToggle });
  await wait(20);

  assert.equal(requests.some((r) => r.url === '/api/defaults' && r.method === 'POST'), true,
    '勾选计入默认必须同步保存到默认配置');
  assert.equal(monthEntity(app, '2026-08').subscriptions.items.length, 1, '过去月份不受影响');
  assert.equal(monthEntity(app, '2026-10').subscriptions.items.length, 1, '已生成的后续月份不受影响');

  doc.querySelector('#btn-defaults-modal').click();
  const syncedRow = doc.querySelector(`[data-default-subscription-id="${created.id}"]`);
  assert.ok(syncedRow, '勾选计入默认的新增订阅必须立即显示在默认预算标准的订阅项目管理中');
  assert.equal(syncedRow.querySelector('input[data-default-subscription-field="name"]').value, '机场订阅');
  assert.equal(syncedRow.querySelector('input[data-default-subscription-field="amount"]').value, '15');

  // 之后修改当月该项金额只影响当月，不改写默认目录
  amountInput.value = '25';
  amountInput.dispatchEvent({ type: 'input', bubbles: true, target: amountInput });
  assert.equal(app.state.meta.default_subscriptions.find((item) => item.id === created.id).amount, 15);

  assert.equal(await app.navigateToMonth(2026, 11), true);
  const nov = monthEntity(app, '2026-11').subscriptions;
  assert.deepEqual(JSON.parse(JSON.stringify(nov.items.map((item) => [item.id, item.name, item.amount, item.included]))), [
    ['keep', '保留项目', 20, true],
    [created.id, '机场订阅', 15, true],
  ]);
  assert.deepEqual(JSON.parse(JSON.stringify(nov.retiredIds)), []);
  assert.equal(monthEntity(app, '2026-09').subscriptions.items.find((i) => i.id === created.id).amount, 25);
});

test('旧月份卡片按已保存目录显示计入默认，勾选保存后在默认标准中可见', async () => {
  const meta = defaultMetaFixture();
  meta.default_subscriptions_configured = true;
  meta.default_subscriptions = [
    { id: 'other-id', name: '同名订阅', currency: 'USD', cycle: 'monthly', amount: 10, includeByDefault: true },
  ];
  const state = defaultStateFixture();
  state.subscriptionsByMonth['2026-09'] = { items: [subscription('legacy-id', {
    name: '同名订阅', currency: 'CNY', amount: 15,
    appliesTo: { Mainland: true, Overseas: false },
  })] };
  const { doc, app, requests } = createApp({ meta, state });
  await app.init();
  const monthBefore = JSON.stringify(monthEntity(app));
  const checkbox = doc.querySelector('[data-subscription-id="legacy-id"] input[data-subscription-field="includeByDefault"]');
  assert.equal(checkbox.checked, false, '同名条目和旧快照的勾选均不表示该 ID 已在目录中');
  checkbox.checked = true;
  checkbox.dispatchEvent({ type: 'change', bubbles: true, target: checkbox });
  await wait(20);
  assert.equal(checkbox.checked, true);
  doc.querySelector('#btn-defaults-modal').click();
  assert.ok(doc.querySelector('[data-default-subscription-id="legacy-id"]'));
  assert.equal(checkbox.disabled, true);
  const draft = app.state.defaultsDraft;
  checkbox.checked = false;
  checkbox.dispatchEvent({ type: 'change', bubbles: true, target: checkbox });
  await wait(20);
  assert.equal(checkbox.checked, true);
  assert.equal(app.state.defaultsDraft, draft);
  assert.equal(requests.filter((request) => request.method === 'POST' && request.url === '/api/defaults').length, 1);
  const synchronized = app.state.meta.default_subscriptions.find((item) => item.id === 'legacy-id');
  assert.equal(synchronized.amount, 15);
  assert.equal(synchronized.appliesTo.Mainland, true);
  assert.equal(synchronized.appliesTo.Overseas, false);
  assert.equal(JSON.stringify(monthEntity(app)), monthBefore);
  assert.equal(await app.navigateToMonth(2026, 10), true);
  assert.equal(monthEntity(app, '2026-10').subscriptions.items.find((item) => item.id === 'legacy-id').appliesTo.Overseas, false);
  assert.equal(requests.some((request) => request.method === 'PUT' && request.url === '/api/months/2026-09'), false);
});

test('取消计入默认同步移除默认目录项，不改写任何已生成月份，仅影响之后新建月份', async () => {
  const meta = defaultMetaFixture();
  meta.default_subscriptions_configured = true;
  meta.default_subscriptions = [
    { id: 'cancelled', name: '已取消服务', currency: 'USD', cycle: 'monthly', amount: 20, includeByDefault: true },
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
  await wait(20);

  assert.equal(monthEntity(app, '2026-08').subscriptions.items[0].amount, 8);
  assert.equal(monthEntity(app, '2026-09').subscriptions.items[0].amount, 9);
  assert.equal(monthEntity(app, '2026-09').subscriptions.items[0].includeByDefault, true);
  assert.equal(checkbox.checked, false);
  assert.equal(monthEntity(app, '2026-10').subscriptions.items[0].amount, 10, '已存在的后续月份保持原样');
  assert.equal(monthEntity(app, '2026-11').subscriptions.items[0].amount, 11, '已存在的后续月份保持原样');

  doc.querySelector('#btn-defaults-modal').click();
  assert.equal(doc.querySelector('[data-default-subscription-id="cancelled"]'), null,
    '取消计入默认后不再显示在默认预算标准中');

  assert.equal(await app.navigateToMonth(2026, 12), true);
  assert.equal(monthEntity(app, '2026-12').subscriptions.items.length, 0,
    '之后新建的月份不再包含已从默认目录取消的项目');
  assert.deepEqual(JSON.parse(JSON.stringify(monthEntity(app, '2026-12').subscriptions.retiredIds)), []);
});

test('同步默认订阅期间与失败后，卡片继续显示已保存状态', async () => {
  const meta = defaultMetaFixture();
  meta.default_subscriptions_configured = true;
  meta.default_subscriptions = [];
  const state = defaultStateFixture();
  state.subscriptionsByMonth['2026-09'] = {
    items: [subscription('local', { name: '新项目', includeByDefault: false })],
  };
  let rejectSave;
  const pendingSave = new Promise((resolve) => { rejectSave = resolve; });
  const { doc, app, requests } = createApp({ meta, state, defaultsFailure: () => pendingSave });
  await app.init();

  const checkbox = doc.querySelector(
    '[data-subscription-id="local"] input[data-subscription-field="includeByDefault"]',
  );
  checkbox.checked = true;
  checkbox.dispatchEvent({ type: 'change', bubbles: true, target: checkbox });
  assert.equal(checkbox.checked, false);
  assert.equal(checkbox.disabled, true);
  rejectSave({ status: 500 });
  await wait(20);

  assert.equal(monthEntity(app, '2026-09').subscriptions.items[0].includeByDefault, false);
  assert.equal(
    doc.querySelector('[data-subscription-id="local"] input[data-subscription-field="includeByDefault"]').checked,
    false,
  );
  assert.equal(checkbox.disabled, false);
  assert.equal(await app.navigateToMonth(2026, 10), true);
  assert.equal(requests.some((request) => request.method === 'PUT' && request.url === '/api/months/2026-09'), false);
});

test('默认订阅已保存但响应丢失时，按服务器实际状态显示', async () => {
  const meta = defaultMetaFixture();
  meta.default_subscriptions_configured = true;
  const state = defaultStateFixture();
  state.subscriptionsByMonth['2026-09'] = {
    items: [subscription('local', { includeByDefault: false })],
  };
  const fixture = createApp({ meta, state, defaultsFailure(request) {
    fixture.meta.default_subscriptions = request.body.subscriptions;
    fixture.meta.defaults_revision = 'b'.repeat(64);
    return { status: 502 };
  } });
  const { app, doc, requests } = fixture;
  await app.init();
  const checkbox = doc.querySelector('[data-subscription-id="local"] input[data-subscription-field="includeByDefault"]');
  checkbox.checked = true;
  checkbox.dispatchEvent({ type: 'change', bubbles: true, target: checkbox });
  await wait(20);

  assert.equal(requests.filter((request) => request.url === '/api/meta').length, 2);
  assert.equal(requests.filter((request) => request.url === '/api/defaults').length, 1);
  assert.equal(checkbox.checked, true);
  assert.equal(checkbox.disabled, false);
  assert.equal(monthEntity(app).subscriptions.items[0].includeByDefault, false);
});

test('已从默认目录移除的旧月份项目不会传播到新月份', async () => {
  const meta = defaultMetaFixture();
  meta.default_subscriptions_configured = true;
  meta.default_subscriptions = [
    { id: 'active', name: '当前目录项目', currency: 'CNY', cycle: 'monthly', amount: 10, includeByDefault: true },
  ];
  const state = defaultStateFixture();
  state.subscriptionsByMonth['2026-09'] = {
    items: [subscription('ghost', { name: '已删除目录项目', includeByDefault: true })],
    retiredIds: [],
  };
  const { app } = createApp({ meta, state });
  await app.init();

  assert.equal(await app.navigateToMonth(2026, 10), true);
  const october = monthEntity(app, '2026-10').subscriptions;
  assert.deepEqual(JSON.parse(JSON.stringify(october.items.map((item) => item.id))), ['active']);
  assert.deepEqual(JSON.parse(JSON.stringify(october.retiredIds)), []);
});

test('三种币种各自新增本月订阅，卡片内不提供改币种下拉框', async () => {
  const { doc, app } = createApp();
  await app.init();

  assert.equal(doc.querySelector('#btn-add-subscription'), null,
    '不应保留会默认写入 CNY 的全局新增按钮');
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

test('订阅地点下拉独立控制内地与海外显示和固定预算汇总', async () => {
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
    '固定预算卡必须跟随当前区域，而不能固定读取 Mainland 汇总');
  assert.doesNotMatch(doc.querySelector('#fixed-standards-table').textContent, /15\.00 CNY/);
});

test('Nomad 内外地区金额切换时固定预算 USD 卡跟随区域汇总', async () => {
  const state = defaultStateFixture();
  state.optionsByMonth['2026-09'] = {
    region: 'Mainland', includeTravel: false, travelSelected: null,
  };
  state.subscriptionsByMonth['2026-09'] = {
    items: [
      subscription('nomad-mainland', {
        name: 'Nomad 内地', amount: 22,
        appliesTo: { Mainland: true, Overseas: false },
      }),
      subscription('nomad-overseas', {
        name: 'Nomad 境外', amount: 10,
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

test('默认订阅只按显示副本稳定排序为 CNY、HKD、USD，改币种后重排并保留焦点', async () => {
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
    '打开弹窗和排序不得改写草稿或保存顺序');
  assert.equal(doc.querySelector('#defaults-modal > .modal > p.lede'), null);
  assert.doesNotMatch(doc.querySelector('.defaults-subscriptions-section').textContent,
    /这里只显示仍计入默认的项目/);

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

test('订阅地点至少保留一个，避免卡片在两个预算区域都不可访问', async () => {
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

test('默认订阅卡片的地点下拉兼容旧数据并让新卡片默认勾选两个区域', async () => {
  const meta = defaultMetaFixture();
  meta.default_subscriptions_configured = true;
  meta.default_subscriptions = [{
    id: 'legacy-default', name: '旧默认项目', currency: 'CNY', cycle: 'monthly',
    amount: 8, includeByDefault: true,
  }];
  const { doc, app } = createApp({ meta });
  await app.init();

  doc.querySelector('#btn-defaults-modal').click();
  const legacy = doc.querySelector('[data-default-subscription-id="legacy-default"]');
  assert.match(legacy.textContent, /对内地预算使用/);
  assert.match(legacy.textContent, /对海外预算使用/);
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

test('删除一个月份后再次确认创建，可重新按最近过去月份的默认勾选生成', async () => {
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

test('资产条目使用最近一年均值生成总额、现金率、存款率，并只写全局实体', async () => {
  const { doc, app, requests } = createApp();
  await app.init();
  await app.loadAssetRates();

  app.addAsset('cash');
  let cash = doc.querySelector('#asset-cash-list .asset-row');
  assert.deepEqual(
    cash.querySelectorAll('[data-asset-field]').map((node) => node.dataset.assetField),
    ['name', 'amount', 'currency'],
    '活期卡片只应显示项目、金额、币种三个字段',
  );
  assert.equal(cash.querySelector('.asset-project > span').textContent, '项目');
  const cashAmount = cash.querySelector('input[data-asset-field="amount"]');
  cashAmount.value = '1000';
  cashAmount.dispatchEvent({ type: 'change', bubbles: true, target: cashAmount });

  app.addAsset('term');
  let term = doc.querySelector('#asset-term-list .asset-row');
  assert.deepEqual(
    term.querySelectorAll('[data-asset-field]').map((node) => node.dataset.assetField),
    ['name', 'amount', 'currency'],
    '定期卡片应沿用同一三字段结构',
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
  assert.match(doc.querySelector('#asset-rate-source-note').textContent, /HKD 250 个交易日，USD 250 个交易日/);
  assert.equal(doc.querySelectorAll('[data-asset-rate]').length, 0, '最近一年均值必须只读');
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
    '隐藏旧字段只精简界面，保存时仍须兼容保留既有 schema',
  );
  assert.deepEqual(JSON.parse(JSON.stringify(payload.assetPortfoliosById.current.calculationBase)), {
    CNY: 10000, HKD: 1000, USD: 1000,
  });
  for (const field of ['year', 'month', 'itinerary', 'options', 'standards', 'subscriptions', 'result']) {
    assert.equal(Object.hasOwn(payload, field), false, `资产编辑不应夹带 ${field}`);
  }
});

test('最近一年外币均值缺失时明确标为不完整，且不使用旧手填值替代', async () => {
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
      errors: { USD: '测试：无可用行情' }, complete: false,
    },
  });
  await app.init();
  await app.loadAssetRates();

  const summary = app.assetSummary();
  assert.equal(summary.complete, false);
  assert.equal(summary.total, 0);
  assert.equal(doc.querySelector('#asset-base-progress').textContent, '待补汇率');
  assert.match(doc.querySelector('#asset-total-note').textContent, /USD 最近一年均值/);
  assert.equal(doc.querySelector('[data-asset-rate-output="USD"]').textContent, '不可用');
  assert.deepEqual(JSON.parse(JSON.stringify(summary.baseByCurrency)), { CNY: 20000, HKD: 0, USD: 0 },
    '旧数值计算基数应按纯 CNY 兼容读取');
});

test('外币计算基数缺少最近一年均值时只把相对基数标为待补汇率', async () => {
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
      errors: { USD: '测试：无可用行情' }, complete: false,
    },
  });
  await app.init();
  await app.loadAssetRates();

  const summary = app.assetSummary();
  assert.equal(summary.complete, true, '纯 CNY 资产总额仍然完整');
  assert.equal(summary.baseComplete, false);
  assert.equal(summary.total, 100);
  assert.match(doc.querySelector('#asset-base-total').textContent, /待补 USD 汇率/);
  assert.equal(doc.querySelector('#asset-base-progress').textContent, '待补汇率');
  assert.match(doc.querySelector('#asset-base-note').textContent, /USD 汇率/);
  assert.match(doc.querySelector('#asset-total-note').textContent, /1 个资产条目/);
});

test('当月订阅输入无效名称或清空金额时拒绝同步到默认目录，且同步期间阻止新建月份', async () => {
  const meta = defaultMetaFixture();
  meta.default_subscriptions_configured = true;
  meta.default_subscriptions = [];
  const state = defaultStateFixture();
  state.subscriptionsByMonth['2026-09'] = {
    items: [subscription('draft-sub', { name: '测试服务', amount: 15, includeByDefault: false })],
  };
  let releaseSave;
  const pendingSave = new Promise((resolve) => { releaseSave = resolve; });
  const { doc, app, requests } = createApp({ meta, state, defaultsFailure: () => pendingSave });
  await app.init();

  const row = doc.querySelector('[data-subscription-id="draft-sub"]');
  const nameInput = row.querySelector('input[data-subscription-field="name"]');
  nameInput.value = '   ';
  nameInput.dispatchEvent({ type: 'input', bubbles: true, target: nameInput });
  assert.equal(nameInput.classList.contains('invalid'), true);

  const toggle = row.querySelector('input[data-subscription-field="includeByDefault"]');
  toggle.checked = true;
  toggle.dispatchEvent({ type: 'change', bubbles: true, target: toggle });
  assert.equal(toggle.checked, false);
  assert.equal(requests.some((r) => r.url === '/api/defaults'), false, '无效输入时不得提交默认目录');
  assert.match(doc.querySelector('#toast').textContent, /修正/);

  nameInput.value = '测试服务';
  nameInput.dispatchEvent({ type: 'input', bubbles: true, target: nameInput });
  assert.equal(nameInput.classList.contains('invalid'), false);

  toggle.checked = true;
  toggle.dispatchEvent({ type: 'change', bubbles: true, target: toggle });
  assert.equal(await app.navigateToMonth(2026, 10), false, '同步默认订阅期间不得抢跑新建月份');
  assert.equal(requests.some((r) => r.url === '/api/months/2026-10/ensure'), false);

  releaseSave(null);
  await wait(30);
  assert.equal(await app.navigateToMonth(2026, 10), true);
  assert.equal(monthEntity(app, '2026-10').subscriptions.items[0].id, 'draft-sub');
});

test('当月新建自定义地点在 v2 快照模式下仍可删除，但若已被行程使用则阻止删除', async () => {
  const state = defaultStateFixture();
  state.itineraryByMonth['2026-09'] = { Shenzhen: [{ start: '2026-09-01', end: '2026-09-02' }] };
  const { doc, app } = createApp({ state });
  await app.init();

  doc.querySelector('#btn-add-variable').click();
  doc.querySelector('#af-name').value = '东京';
  doc.querySelector('#af-currency').value = 'JPY';
  doc.querySelector('#af-daily').value = '5000';
  doc.querySelector('#btn-add-ok').click();

  const added = app.state.customLocations.find((c) => c.name === '东京');
  assert.ok(added, '应成功新建当月地点');
  const delBtn = doc.querySelector(`#variable-standards-table button[data-action="del-custom"][data-loc="${added.key}"]`);
  assert.ok(delBtn, 'v2 快照模式下新建地点也必须显示删除按钮');

  app.addRange(added.key, '2026-09-03', '2026-09-04');
  delBtn.click();
  assert.ok(app.state.standards.variable[added.key], '行程仍引用该地点时不得删除标准');
  assert.match(doc.querySelector('#toast').textContent, /行程已包含该地点/);

  delete app.state.monthsByKey['2026-09'].itinerary[added.key];
  delBtn.click();
  assert.equal(app.state.standards.variable[added.key], undefined, '清理行程后应成功删除新建地点');
});
