'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const test = require('node:test');
const { launchProbeBrowser } = require('./helpers/browser-probe.js');
const { defaultMetaFixture, stateFixtureV2 } = require('./helpers/dom-stub.js');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function annualRates(year) {
  const stats = {};
  for (const [currency, average] of Object.entries({ CNY: 1, HKD: 0.912345, USD: 7.123456, TWD: 0.223344, THB: 0.201234 })) {
    stats[currency] = {
      average,
      observation_count: 188,
      first_date: `${year}-01-02`,
      last_date: `${year}-09-25`,
    };
  }
  return {
    year,
    start_date: `${year}-01-01`,
    requested_through: `${year}-09-28`,
    observed_through: `${year}-09-25`,
    source: 'Yahoo Finance',
    price_field: 'Close',
    non_trading_days: 'excluded',
    stats,
    errors: {},
    complete: true,
  };
}

function assetRates(year) {
  return {
    kind: 'trailing_365_day_close_average',
    window_days: 365,
    start_date: `${year - 1}-09-29`,
    requested_through: `${year}-09-28`,
    observed_through: `${year}-09-25`,
    source: 'Yahoo Finance',
    price_field: 'Close',
    non_trading_days: 'excluded',
    stats: {
      HKD: { average: 0.92, observation_count: 250, first_date: `${year - 1}-09-29`, last_date: `${year}-09-25` },
      USD: { average: 7.2, observation_count: 250, first_date: `${year - 1}-09-29`, last_date: `${year}-09-25` },
    },
    errors: {},
    complete: true,
  };
}

function appState(year) {
  // Match the saved results to the observation counts so the totals are still current.
  const rateStats = annualRates(year).stats;
  const monthly = (month, total, region, includeTravel) => ({
    summary: {
      '计算月份': `${year}年${Number(month)}月`,
      '居住区域': region,
      '可变费用合计(人民币)': total - 1000,
      '固定费用合计(人民币)': 1000,
      '额外预算合计(人民币)': 0,
      '总预算(人民币)': total,
    },
    daily_details: [], fixed_details: [], extra_details: [], warnings: [],
    region, includeTravel, budgetModel: 'subscription-fixed-monthly-equivalent-v2', stale: false,
  });
  return {
    version: 1,
    year,
    month: 9,
    itineraryByMonth: {},
    optionsByMonth: {},
    overridesByMonth: {},
    resultsByMonth: {
      [`${year}-01`]: monthly(1, 12000, 'Mainland', false),
      [`${year}-02`]: monthly(2, 14500, 'Overseas', true),
    },
    subscriptionsByMonth: {
      [`${year}-09`]: {
        items: [
          { id: 'cny-monthly', name: 'Local membership', currency: 'CNY', cycle: 'monthly', amount: 29, included: true, includeByDefault: true },
          { id: 'hkd-yearly', name: 'Hong Kong annual fee', currency: 'HKD', cycle: 'yearly', amount: 1200, included: true, includeByDefault: true },
          { id: 'usd-monthly', name: 'Overseas service', currency: 'USD', cycle: 'monthly', amount: 10, included: true, includeByDefault: true },
        ],
      },
    },
    annualBudgetsByYear: { [year]: { CNY: 1000, USD: 500 } },
    annualResultsByYear: {
      [year]: {
        year,
        start_date: `${year}-01-01`,
        requested_through: `${year}-09-28`,
        observed_through: `${year}-09-25`,
        summary: { '全年预算合计(人民币)': 4561.73 },
        details: [
          { currency: 'CNY', amount: 1000, average_rate: 1, observation_count: rateStats.CNY.observation_count, cny_amount: 1000 },
          { currency: 'USD', amount: 500, average_rate: 7.123456, observation_count: rateStats.USD.observation_count, cny_amount: 3561.73 },
        ],
        errors: {},
      },
    },
    assetPortfoliosById: {
      current: {
        calculationBase: { CNY: 10000, HKD: 1000, USD: 1000 },
        rates: { CNY: 1, HKD: 999, USD: 999 },
        items: [
          { id: 'cash-cny', kind: 'cash', location: '深圳', name: 'Cash deposit', purpose: 'reserve', currency: 'CNY', amount: 1000 },
          { id: 'term-usd', kind: 'term', location: '香港', name: 'Time deposit', purpose: 'other', currency: 'USD', amount: 1000 },
          { id: 'invest-hkd', kind: 'investment', location: '香港', name: 'Investment', purpose: 'other', currency: 'HKD', amount: 1000 },
        ],
      },
    },
  };
}

function jsonResponse(res, value, status = 200) {
  const body = JSON.stringify(value);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

function startMockServer() {
  const root = path.join(__dirname, '..');
  const webRoot = path.join(root, 'web');
  const year = new Date().getFullYear();
  const meta = defaultMetaFixture();
  const state = stateFixtureV2(appState(year), meta);
  const mime = {
    '.html': 'text/html; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.ico': 'image/x-icon',
  };

  const server = http.createServer((req, res) => {
    const parsed = new URL(req.url, 'http://127.0.0.1');
    const pathname = decodeURIComponent(parsed.pathname);
    if (pathname === '/api/meta') return jsonResponse(res, meta);
    if (pathname === '/api/months') return jsonResponse(res, { schemaVersion: 2, months: state.months });
    if (pathname === '/api/global') return jsonResponse(res, state.global);
    if (pathname === '/api/network-check') return jsonResponse(res, { ok: true });
    if (pathname === '/api/tabs/register' || pathname === '/api/tabs/unregister') return jsonResponse(res, { ok: true });
    if (pathname === '/api/asset-rates') return jsonResponse(res, assetRates(year));
    if (pathname === '/api/annual-rates') return jsonResponse(res, annualRates(Number(parsed.searchParams.get('year')) || year));
    if (pathname === '/api/annual-budget') return jsonResponse(res, state.global.annualResultsByYear[year]);
    if (pathname.startsWith('/api/')) return jsonResponse(res, {});

    const relative = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
    const file = path.resolve(webRoot, relative);
    const allowedPrefix = `${path.resolve(webRoot)}${path.sep}`;
    if (file !== path.join(webRoot, 'index.html') && !file.startsWith(allowedPrefix)) {
      res.writeHead(403).end('forbidden');
      return;
    }
    if (!fs.existsSync(file) || !fs.statSync(file).isFile()) {
      res.writeHead(404).end('not found');
      return;
    }
    const body = fs.readFileSync(file);
    res.writeHead(200, {
      'Content-Type': mime[path.extname(file)] || 'application/octet-stream',
      'Content-Length': body.length,
      'Cache-Control': 'no-store',
    });
    res.end(body);
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      resolve({
        server,
        url: `http://127.0.0.1:${address.port}/`,
        close: () => new Promise((done) => server.close(done)),
      });
    });
  });
}

async function connectCdp(webSocketUrl) {
  const socket = new WebSocket(webSocketUrl);
  await new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve, { once: true });
    socket.addEventListener('error', () => reject(new Error('CDP WebSocket connection failed')), { once: true });
  });
  let nextId = 1;
  const pending = new Map();
  socket.addEventListener('message', (event) => {
    const message = JSON.parse(event.data);
    if (!message.id || !pending.has(message.id)) return;
    const { resolve, reject } = pending.get(message.id);
    pending.delete(message.id);
    if (message.error) reject(new Error(message.error.message));
    else resolve(message.result || {});
  });

  const call = (method, params = {}) => {
    const id = nextId++;
    socket.send(JSON.stringify({ id, method, params }));
    return new Promise((resolve, reject) => pending.set(id, { resolve, reject }));
  };
  const evaluate = async (expression) => {
    const result = await call('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (result.exceptionDetails) {
      throw new Error(`Page execution failed: ${result.exceptionDetails.text || 'unknown'}`);
    }
    return result.result && result.result.value;
  };
  const close = () => {
    if (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING) socket.close();
  };
  return { call, evaluate, close };
}

async function waitForPage(evaluate, expression, message) {
  for (let i = 0; i < 80; i++) {
    if (await evaluate(expression)) return;
    await sleep(100);
  }
  throw new Error(message);
}

test('The light theme preserves desktop and 390px budget layouts without horizontal overflow', async (t) => {
  const mock = await startMockServer();
  let probe = null;
  let cdp = null;
  try {
    try {
      probe = await launchProbeBrowser({ url: mock.url, timeoutMs: 30000 });
    } catch (error) {
      t.skip(`Browser did not launch: ${error.message}`);
      return;
    }
    cdp = await connectCdp(probe.target.webSocketDebuggerUrl);
    await cdp.call('Runtime.enable');
    await cdp.call('Page.enable');
    await cdp.call('Emulation.setDeviceMetricsOverride', {
      width: 1280, height: 900, deviceScaleFactor: 1, mobile: false,
    });
    await waitForPage(
      cdp.evaluate,
      `document.readyState === 'complete' && document.querySelector('#tab-dashboard') && document.querySelector('#annual-budget-rows')`,
      'The app did not finish loading',
    );
    const shell = await cdp.evaluate(`(() => {
      const header = document.querySelector('.site-header');
      const month = document.querySelector('.header-period');
      const context = document.querySelector('#options-panel');
      const options = document.querySelector('.context-options');
      const subnav = document.querySelector('.section-nav');
      const actions = document.querySelector('.context-actions');
      const sheet = document.querySelector('.sheet');
      const primaryButton = document.querySelector('.cta');
      const bodyStyle = getComputedStyle(document.body);
      const headerStyle = getComputedStyle(header);
      const rect = (el) => { const r = el.getBoundingClientRect(); return { left:r.left, right:r.right, top:r.top, bottom:r.bottom, width:r.width, height:r.height }; };
      return {
        bodyBackground: bodyStyle.backgroundColor,
        bodyColor: bodyStyle.color,
        headerBackground: headerStyle.backgroundColor,
        headerBackdrop: headerStyle.backdropFilter || headerStyle.webkitBackdropFilter,
        headerShadow: headerStyle.boxShadow,
        headerPosition: headerStyle.position,
        headerRadius: headerStyle.borderRadius,
        sheetBackground: getComputedStyle(sheet).backgroundColor,
        primaryButtonBackground: getComputedStyle(primaryButton).backgroundColor,
        primaryButtonColor: getComputedStyle(primaryButton).color,
        header: rect(header), month: rect(month), context: rect(context), options: rect(options), subnav: rect(subnav), actions: rect(actions),
      };
    })()`);
    assert.equal(shell.bodyBackground, 'rgb(244, 247, 250)', 'Use the light blue-gray page background');
    assert.equal(shell.bodyColor, 'rgb(50, 76, 91)', 'Use the blue-gray body text color');
    assert.equal(shell.headerBackground, 'rgb(255, 255, 255)', 'Use a white header surface');
    assert.ok(shell.headerBackdrop === 'none' || shell.headerBackdrop === '', 'The light header should be solid');
    assert.notEqual(shell.headerShadow, 'none', 'Keep a light shadow below the header');
    assert.equal(shell.sheetBackground, 'rgb(255, 255, 255)', 'Use a white surface for content cards');
    assert.equal(shell.primaryButtonBackground, 'rgb(0, 128, 95)', 'Primary actions should use dark green');
    assert.equal(shell.primaryButtonColor, 'rgb(255, 255, 255)', 'Primary actions should use white text');
    assert.equal(shell.headerPosition, 'sticky', 'Keep the header sticky at the top');
    assert.match(shell.headerRadius, /1[8-9]px|2[0-9]px/);
    assert.ok(shell.header.left > 0 && shell.header.right < 1280, 'Leave space on both sides of the floating header');
    assert.ok(shell.month.top >= shell.header.top && shell.month.bottom <= shell.header.bottom, 'Keep the month control inside the header');
    assert.ok(shell.options.right <= shell.subnav.left + 2, 'Budget options should sit left of the tabs');
    assert.ok(shell.subnav.right <= shell.actions.left + 2, 'Action buttons should sit right of the tabs');

    await cdp.evaluate(`document.querySelector('.section-nav-item[data-tab="subscriptions"]').click()`);
    await sleep(100);
    const subscriptions = await cdp.evaluate(`(() => {
      const cards = [...document.querySelectorAll('#subscription-list .subscription-currency-card')]
        .map((node) => { const r = node.getBoundingClientRect(); return { left:r.left, right:r.right, top:r.top, width:r.width }; });
      const option = document.querySelector('#subscription-list select option');
      const optionStyle = option ? getComputedStyle(option) : null;
      const rows = [...document.querySelectorAll('#subscription-list .subscription-row')];
      return {
        cards,
        rowRadii: rows.map((node) => Number.parseFloat(getComputedStyle(node).borderRadius)),
        rowBorders: rows.map((node) => Number.parseFloat(getComputedStyle(node).borderTopWidth)),
        listGaps: [...document.querySelectorAll('#subscription-list .subscription-currency-list')]
          .map((node) => Number.parseFloat(getComputedStyle(node).rowGap)),
        ledeCount: document.querySelectorAll('#tab-subscriptions > .view-head .lede').length,
        toggleTexts: [...document.querySelectorAll('#subscription-list .subscription-toggle span')]
          .slice(0, 2).map((node) => node.textContent),
        togglesFit: [...document.querySelectorAll('#subscription-list .subscription-toggle')]
          .every((node) => node.scrollWidth <= node.clientWidth + 1),
        addButtons: document.querySelectorAll('#subscription-list [data-action="add-subscription"]').length,
        globalAddButton: !!document.querySelector('#btn-add-subscription'),
        currencySelectors: document.querySelectorAll('#subscription-list select[data-subscription-field="currency"]').length,
        regionPickers: document.querySelectorAll('#subscription-list details.subscription-region-picker').length,
        regionLabels: [...document.querySelectorAll('#subscription-list .subscription-region-menu span')]
          .slice(0, 2).map((node) => node.textContent),
        optionColor: optionStyle && optionStyle.color,
        optionBackground: optionStyle && optionStyle.backgroundColor,
        horizontalOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      };
    })()`);
    assert.equal(subscriptions.cards.length, 3);
    assert.equal(subscriptions.ledeCount, 0, 'The subscription heading should have no introductory text');
    assert.deepEqual(subscriptions.toggleTexts, ['Include by default', 'Include this month']);
    assert.equal(subscriptions.togglesFit, true, 'Both subscription checkbox labels should fit');
    assert.equal(subscriptions.addButtons, 3);
    assert.equal(subscriptions.globalAddButton, false);
    assert.equal(subscriptions.currencySelectors, 0);
    assert.equal(subscriptions.regionPickers, 3);
    assert.deepEqual(subscriptions.regionLabels, ['For Mainland China', 'For Overseas']);
    assert.ok(subscriptions.rowRadii.every((value) => value >= 8),
      `Subscription entries should have separate rounded cards: ${JSON.stringify(subscriptions.rowRadii)}`);
    assert.ok(subscriptions.rowBorders.every((value) => value >= 1));
    assert.ok(subscriptions.listGaps.every((value) => value >= 6),
      `Subscription cards should have a visible gap: ${JSON.stringify(subscriptions.listGaps)}`);
    assert.ok(subscriptions.cards.every((card) => Math.abs(card.top - subscriptions.cards[0].top) <= 2),
      `On desktop, show CNY, HKD, and USD subscriptions side by side: ${JSON.stringify(subscriptions.cards)}`);
    assert.ok(subscriptions.cards[0].right < subscriptions.cards[1].left
      && subscriptions.cards[1].right < subscriptions.cards[2].left);
    assert.notEqual(subscriptions.optionColor, subscriptions.optionBackground,
      'Dropdown choices should have distinct text and background colors');
    assert.ok(subscriptions.horizontalOverflow <= 1);

    await cdp.evaluate(`document.querySelector('.section-nav-item[data-tab="standards"]').click()`);
    const fixed = await cdp.evaluate(`(() => ({
      rows: document.querySelectorAll('#fixed-standards-table .budget-row').length,
      inputs: document.querySelectorAll('#fixed-standards-table input').length,
      addButton: !!document.querySelector('#btn-add-fixed'),
      text: document.querySelector('#fixed-standards-table').textContent,
    }))()`);
    assert.equal(fixed.rows, 3);
    assert.equal(fixed.inputs, 0);
    assert.equal(fixed.addButton, false);
    assert.match(fixed.text, /29\.00 CNY/);
    assert.match(fixed.text, /100\.00 HKD/);

    await cdp.call('Emulation.setDeviceMetricsOverride', {
      width: 1191, height: 668, deviceScaleFactor: 1, mobile: false,
    });
    await cdp.evaluate(`document.querySelector('.section-nav-item[data-tab="itinerary"]').click()`);
    await sleep(100);
    const calendar = await cdp.evaluate(`(() => {
      const card = document.querySelector('.calendar-sheet').getBoundingClientRect();
      const cells = [...document.querySelectorAll('#cal-grid .cal-cell:not(.empty)')];
      const first = cells[0].getBoundingClientRect();
      return {
        height: card.height,
        cellRatio: first.width / first.height,
        ledeCount: document.querySelectorAll('#tab-itinerary > .view-head .lede').length,
      };
    })()`);
    assert.equal(calendar.ledeCount, 0, 'The itinerary heading should have no introductory text');
    assert.ok(Math.abs(calendar.cellRatio - 1.2) <= 0.03,
      `Calendar day cells should keep their 1.2 aspect ratio: ${JSON.stringify(calendar)}`);

    await cdp.call('Emulation.setDeviceMetricsOverride', {
      width: 1280, height: 900, deviceScaleFactor: 1, mobile: false,
    });
    await cdp.evaluate(`document.querySelector('.primary-nav-item[data-section="dashboard"]').click()`);
    await waitForPage(
      cdp.evaluate,
      `document.querySelectorAll('#annual-budget-rows tr').length === 3
        && document.querySelector('#annual-budget-status').textContent !== 'Fetching rates…'`,
      'The annual data did not render',
    );

    const dashboardNavigation = await cdp.evaluate(`(() => {
      const bar = document.querySelector('#options-panel').getBoundingClientRect();
      const nav = document.querySelector('.dashboard-nav').getBoundingClientRect();
      const order = [...document.querySelectorAll('.dashboard-nav-item')]
        .map((node) => node.dataset.dashboardTab);
      return {
        barCenter: (bar.left + bar.right) / 2,
        navCenter: (nav.left + nav.right) / 2,
        order,
        headingPresent: !!document.querySelector('.dashboard-heading'),
      };
    })()`);
    assert.ok(Math.abs(dashboardNavigation.barCenter - dashboardNavigation.navCenter) <= 2,
      'Center the dashboard tabs in the contextual header');
    assert.deepEqual(dashboardNavigation.order, ['analysis', 'assets'],
      'The dashboard should contain annual overview and asset tabs only');
    assert.equal(dashboardNavigation.headingPresent, false, 'The dashboard should have no generic heading');

    const desktop = await cdp.evaluate(`(() => {
      const annual = document.querySelector('.annual-budget-card').getBoundingClientRect();
      const monthly = document.querySelector('.monthly-comparison-card').getBoundingClientRect();
      const input = document.querySelector('#annual-budget-rows input[data-annual-currency="CNY"]').getBoundingClientRect();
      const total = document.querySelector('#annual-budget-total').getBoundingClientRect();
      const visible = (r) => r.width > 0 && r.height > 0 && r.right > 0 && r.left < innerWidth && r.bottom > 0 && r.top < innerHeight;
      return {
        innerWidth,
        clientWidth: document.documentElement.clientWidth,
        htmlScrollWidth: document.documentElement.scrollWidth,
        bodyScrollWidth: document.body.scrollWidth,
        annual: { left: annual.left, right: annual.right, top: annual.top, bottom: annual.bottom, width: annual.width },
        monthly: { left: monthly.left, right: monthly.right, top: monthly.top, bottom: monthly.bottom, width: monthly.width },
        inputVisible: visible(input),
        totalVisible: visible(total),
        totalText: document.querySelector('#annual-budget-total').textContent,
      };
    })()`);
    assert.equal(desktop.innerWidth, 1280);
    assert.ok(Math.abs(desktop.annual.top - desktop.monthly.top) <= 2, 'On desktop, align the two main cards at the top');
    assert.ok(desktop.annual.right < desktop.monthly.left, 'On desktop, show the annual budget and month comparisons side by side');
    assert.ok(desktop.annual.width >= 360 && desktop.monthly.width > desktop.annual.width);
    assert.equal(desktop.inputVisible, true, 'The amount input should be visible on desktop');
    assert.equal(desktop.totalVisible, true, 'The annual total should be visible on desktop');
    assert.match(desktop.totalText, /4,561\.73/);
    assert.ok(desktop.htmlScrollWidth <= desktop.innerWidth + 1, 'The desktop page should fit horizontally');
    assert.ok(desktop.bodyScrollWidth <= desktop.innerWidth + 1, 'The desktop body should fit horizontally');

    await cdp.call('Emulation.setDeviceMetricsOverride', {
      width: 390, height: 844, deviceScaleFactor: 1, mobile: true,
    });
    await sleep(250);
    const mobile = await cdp.evaluate(`(() => {
      const annual = document.querySelector('.annual-budget-card').getBoundingClientRect();
      const monthly = document.querySelector('.monthly-comparison-card').getBoundingClientRect();
      const wrapper = document.querySelector('.annual-budget-table-wrap');
      const wrapperRect = wrapper.getBoundingClientRect();
      const clientWidth = document.documentElement.clientWidth;
      const cardInsideViewport = (r) => r.left >= -1 && r.right <= clientWidth + 1 && r.width > 0;
      return {
        innerWidth,
        clientWidth,
        htmlScrollWidth: document.documentElement.scrollWidth,
        bodyScrollWidth: document.body.scrollWidth,
        annual: { left: annual.left, right: annual.right, top: annual.top, bottom: annual.bottom, width: annual.width },
        monthly: { left: monthly.left, right: monthly.right, top: monthly.top, bottom: monthly.bottom, width: monthly.width },
        annualInside: cardInsideViewport(annual),
        monthlyInside: cardInsideViewport(monthly),
        periodControlsInside: [...document.querySelectorAll('.analysis-period summary')]
          .every((control) => cardInsideViewport(control.getBoundingClientRect())),
        wrapper: {
          left: wrapperRect.left, right: wrapperRect.right,
          clientWidth: wrapper.clientWidth, scrollWidth: wrapper.scrollWidth,
          overflowX: getComputedStyle(wrapper).overflowX,
        },
      };
    })()`);
    assert.equal(mobile.clientWidth, 390);
    assert.equal(mobile.innerWidth, 390);
    assert.ok(mobile.monthly.top >= mobile.annual.bottom + 10, 'The two main cards should stack on narrow screens');
    assert.equal(mobile.annualInside, true);
    assert.equal(mobile.monthlyInside, true);
    assert.equal(mobile.periodControlsInside, true);
    const menu = await cdp.evaluate(`(() => {
      const picker = document.querySelector('[data-analysis-range="to"]');
      picker.querySelector('summary').click();
      const rect = picker.querySelector('.analysis-range-options').getBoundingClientRect();
      const inside = picker.open && rect.width > 0 && rect.left >= 0 && rect.right <= 391;
      picker.querySelector('summary').click();
      return inside;
    })()`);
    assert.equal(menu, true, 'Keep the open end-month menu within the 390px viewport');
    assert.ok(mobile.wrapper.scrollWidth > mobile.wrapper.clientWidth, 'The annual table should scroll horizontally inside its container on narrow screens');
    assert.match(mobile.wrapper.overflowX, /auto|scroll/);
    assert.ok(mobile.wrapper.left >= -1 && mobile.wrapper.right <= mobile.clientWidth + 1,
      'The table scroll container should fit within the viewport');
    assert.ok(mobile.htmlScrollWidth <= mobile.clientWidth + 1, 'The narrow page should fit horizontally');
    assert.ok(mobile.bodyScrollWidth <= mobile.clientWidth + 1, 'The narrow body should fit horizontally');

    for (const tab of ['subscriptions', 'standards', 'itinerary', 'result']) {
      await cdp.evaluate(`document.querySelector('.section-nav-item[data-tab="${tab}"]').click()`);
      await sleep(100);
      const page = await cdp.evaluate(`(() => ({
        clientWidth: document.documentElement.clientWidth,
        innerWidth,
        htmlScrollWidth: document.documentElement.scrollWidth,
        bodyScrollWidth: document.body.scrollWidth,
      }))()`);
      assert.equal(page.clientWidth, 390, `${tab} should keep the 390px viewport width`);
      assert.ok(page.htmlScrollWidth <= page.clientWidth + 1,
        `The ${tab} page should fit horizontally: ${JSON.stringify(page)}`);
      assert.ok(page.bodyScrollWidth <= page.clientWidth + 1,
        `The ${tab} page body should fit horizontally: ${JSON.stringify(page)}`);
    }

    await cdp.call('Emulation.setDeviceMetricsOverride', {
      width: 1280, height: 900, deviceScaleFactor: 1, mobile: false,
    });
    await cdp.evaluate(`document.querySelector('.primary-nav-item[data-section="dashboard"]').click()`);
    await cdp.evaluate(`document.querySelector('.dashboard-nav-item[data-dashboard-tab="assets"]').click()`);
    await sleep(120);
    const assets = await cdp.evaluate(`(() => ({
      active: document.querySelector('#tab-assets').classList.contains('active'),
      kpis: document.querySelectorAll('.asset-kpis article').length,
      kpiSlots: [...document.querySelectorAll('.asset-kpi-values')].map((node) => node.children.length),
      kpiCards: [...document.querySelectorAll('.asset-kpi-card')].map((node) => {
        const r = node.getBoundingClientRect(); return { left:r.left, right:r.right, top:r.top, width:r.width };
      }),
      kpiValueGaps: [...document.querySelectorAll('.asset-kpi-values')].map((node) => {
        const items = [...node.children].map((child) => child.getBoundingClientRect());
        return items.slice(1).map((item, index) => item.left - items[index].right);
      }),
      kpiAreaRight: document.querySelector('.asset-kpis').getBoundingClientRect().right,
      placeholders: document.querySelectorAll('.asset-kpi-placeholder').length,
      baseInputs: [...document.querySelectorAll('[data-asset-base-currency]')]
        .map((node) => ({ currency: node.dataset.assetBaseCurrency, value: node.value })),
      baseProgress: document.querySelector('#asset-base-progress').textContent,
      baseTotal: document.querySelector('#asset-base-total').textContent,
      rateCardWidths: [...document.querySelectorAll('.asset-rate-readout')]
        .map((node) => node.getBoundingClientRect().width),
      allocationCurrencies: [...document.querySelectorAll('.allocation-segment')]
        .map((node) => node.dataset.allocationCurrency),
      allocationWidths: [...document.querySelectorAll('.allocation-segment')]
        .map((node) => Number.parseFloat(node.style.width)),
      allocationLegends: [...document.querySelectorAll('.allocation-legend-item')]
        .map((node) => node.dataset.allocationLegend),
      rateInputs: document.querySelectorAll('[data-asset-rate]').length,
      rateOutputs: [...document.querySelectorAll('[data-asset-rate-output]')].map((node) => node.textContent),
      currentTotal: document.querySelector('#asset-current-total').textContent,
      depositRate: document.querySelector('#asset-deposit-rate').textContent,
      addButtons: document.querySelectorAll('#tab-assets [data-action="add-asset"]').length,
      sections: [...document.querySelectorAll('.asset-sections-grid .asset-section')].map((node) => {
        const r = node.getBoundingClientRect();
        return { left: r.left, right: r.right, top: r.top, width: r.width };
      }),
      assetRowRadii: [...document.querySelectorAll('.asset-row')]
        .map((node) => Number.parseFloat(getComputedStyle(node).borderRadius)),
      assetRowBorders: [...document.querySelectorAll('.asset-row')]
        .map((node) => Number.parseFloat(getComputedStyle(node).borderTopWidth)),
      assetListGaps: [...document.querySelectorAll('.asset-list')]
        .map((node) => Number.parseFloat(getComputedStyle(node).rowGap)),
      assetRows: [...document.querySelectorAll('.asset-row')].map((node) => {
        const project = node.querySelector('[data-asset-field="name"]').getBoundingClientRect();
        const amount = node.querySelector('[data-asset-field="amount"]').getBoundingClientRect();
        const currency = node.querySelector('[data-asset-field="currency"]').getBoundingClientRect();
        return {
          fields: [...node.querySelectorAll('[data-asset-field]')].map((field) => field.dataset.assetField),
          project: { top: project.top, bottom: project.bottom },
          amount: { left: amount.left, right: amount.right, top: amount.top, width: amount.width },
          currency: { left: currency.left, right: currency.right, top: currency.top, width: currency.width },
        };
      }),
      removedAssetControls: document.querySelectorAll(
        '[data-asset-field="kind"], [data-asset-field="location"], [data-asset-field="purpose"]',
      ).length,
      clientWidth: document.documentElement.clientWidth,
      htmlScrollWidth: document.documentElement.scrollWidth,
      bodyScrollWidth: document.body.scrollWidth,
    }))()`);
    assert.equal(assets.active, true);
    assert.equal(assets.kpis, 2);
    assert.deepEqual(assets.kpiSlots, [2, 3]);
    assert.equal(assets.placeholders, 0);
    assert.deepEqual(assets.baseInputs, [
      { currency: 'CNY', value: '10000' },
      { currency: 'HKD', value: '1000' },
      { currency: 'USD', value: '1000' },
    ]);
    assert.equal(assets.baseProgress, '50.33%');
    assert.match(assets.baseTotal, /18,120\.00/);
    assert.ok(assets.rateCardWidths.every((width) => width <= 130),
      `The read-only exchange rate cards should stay compact: ${JSON.stringify(assets.rateCardWidths)}`);
    assert.deepEqual(assets.allocationCurrencies, ['CNY', 'HKD', 'USD']);
    assert.deepEqual(assets.allocationLegends, ['CNY', 'HKD', 'USD']);
    assert.ok(Math.abs(assets.allocationWidths.reduce((sum, value) => sum + value, 0) - 100) <= 0.01,
      `The three currencies should share one stacked bar totaling 100%: ${JSON.stringify(assets.allocationWidths)}`);
    assert.equal(assets.rateInputs, 0);
    assert.deepEqual(assets.rateOutputs, ['0.920000', '7.200000']);
    assert.match(assets.currentTotal, /9,120\.00/);
    assert.equal(assets.depositRate, '89.91%');
    assert.ok(assets.kpiCards[0].right < assets.kpiCards[1].left,
      `Show the two portfolio metric cards side by side: ${JSON.stringify(assets.kpiCards)}`);
    assert.ok(assets.kpiValueGaps.flat().every((value) => value >= 6 && value <= 20),
      `Keep spacing compact between metric values: ${JSON.stringify(assets.kpiValueGaps)}`);
    assert.ok(assets.kpiAreaRight - assets.kpiCards[1].right >= 120,
      `Keep the empty space to the right of the metric cards outside them: ${JSON.stringify(assets.kpiCards)}`);
    assert.equal(assets.addButtons, 3);
    assert.equal(assets.sections.length, 3);
    assert.ok(assets.assetRowRadii.every((value) => value >= 8),
      `Asset entries should have separate rounded cards: ${JSON.stringify(assets.assetRowRadii)}`);
    assert.ok(assets.assetRowBorders.every((value) => value >= 1));
    assert.ok(assets.assetListGaps.every((value) => value >= 6),
      `Asset cards should have a visible gap: ${JSON.stringify(assets.assetListGaps)}`);
    assert.equal(assets.removedAssetControls, 0);
    assert.ok(assets.assetRows.every((row) => (
      JSON.stringify(row.fields) === JSON.stringify(['name', 'amount', 'currency'])
      && row.project.bottom < row.amount.top
      && Math.abs(row.amount.top - row.currency.top) <= 2
      && row.amount.right < row.currency.left
      && row.amount.width < row.currency.width
    )), `Asset cards should show three fields in two rows, with Amount on the left and a wider Currency field on the right: ${JSON.stringify(assets.assetRows)}`);
    assert.ok(assets.sections.every((section) => Math.abs(section.top - assets.sections[0].top) <= 2),
      `Align the tops of the three asset sections on desktop: ${JSON.stringify(assets.sections)}`);
    assert.ok(assets.sections[0].right < assets.sections[1].left && assets.sections[1].right < assets.sections[2].left,
      `On desktop, use separate columns for cash deposits, time deposits, and investments: ${JSON.stringify(assets.sections)}`);
    assert.ok(assets.htmlScrollWidth <= assets.clientWidth + 1,
      `The assets page should fit horizontally: ${JSON.stringify(assets)}`);
    assert.ok(assets.bodyScrollWidth <= assets.clientWidth + 1,
      `The assets page body should fit horizontally: ${JSON.stringify(assets)}`);

    await cdp.call('Emulation.setDeviceMetricsOverride', {
      width: 390, height: 844, deviceScaleFactor: 1, mobile: true,
    });
    await sleep(120);
    const mobileAssets = await cdp.evaluate(`(() => ({
      rows: [...document.querySelectorAll('.asset-row')].map((node) => {
        const project = node.querySelector('[data-asset-field="name"]').getBoundingClientRect();
        const amount = node.querySelector('[data-asset-field="amount"]').getBoundingClientRect();
        const currency = node.querySelector('[data-asset-field="currency"]').getBoundingClientRect();
        return {
          project: { bottom: project.bottom },
          amount: { left: amount.left, right: amount.right, top: amount.top, width: amount.width },
          currency: { left: currency.left, top: currency.top, width: currency.width },
        };
      }),
      clientWidth: document.documentElement.clientWidth,
      htmlScrollWidth: document.documentElement.scrollWidth,
      bodyScrollWidth: document.body.scrollWidth,
    }))()`);
    assert.ok(mobileAssets.rows.every((row) => (
      row.project.bottom < row.amount.top
      && Math.abs(row.amount.top - row.currency.top) <= 2
      && row.amount.right < row.currency.left
      && row.amount.width < row.currency.width
    )), `Narrow asset cards should keep Item on one row and Amount and Currency together below: ${JSON.stringify(mobileAssets.rows)}`);
    assert.ok(mobileAssets.htmlScrollWidth <= mobileAssets.clientWidth + 1,
      `The narrow assets page should fit horizontally: ${JSON.stringify(mobileAssets)}`);
    assert.ok(mobileAssets.bodyScrollWidth <= mobileAssets.clientWidth + 1,
      `The narrow assets page body should fit horizontally: ${JSON.stringify(mobileAssets)}`);

    await cdp.call('Emulation.setDeviceMetricsOverride', {
      width: 1280, height: 900, deviceScaleFactor: 1, mobile: false,
    });
    await sleep(120);
    await cdp.evaluate(`window.scrollTo(0, document.documentElement.scrollHeight)`);
    await sleep(100);
    const stickyHeader = await cdp.evaluate(`(() => {
      const header = document.querySelector('.site-header');
      return { top: header.getBoundingClientRect().top, position: getComputedStyle(header).position, scrollY: window.scrollY };
    })()`);
    assert.ok(stickyHeader.scrollY > 0, `The assets page should scroll far enough to verify sticky navigation: ${JSON.stringify(stickyHeader)}`);
    assert.equal(stickyHeader.position, 'sticky');
    assert.ok(Math.abs(stickyHeader.top - 12) <= 1,
      `Keep the header at the top while scrolling: ${JSON.stringify(stickyHeader)}`);
  } catch (error) {
    // Restricted Windows environments can terminate the renderer after briefly connecting to CDP.
    // Skip for an unavailable renderer. Layout assertion failures still fail the test.
    if (/Target crashed|target closed|WebSocket.*connection failed/i.test(String(error && error.message))) {
      t.skip(`Browser renderer unavailable: ${error.message}`);
      return;
    }
    throw error;
  } finally {
    if (cdp) cdp.close();
    if (probe) await probe.close();
    await mock.close();
  }
});
