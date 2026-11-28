'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { createApp } = require('./helpers/dom-stub.js');

test('A Yahoo Finance timeout identifies the slow provider without blaming the network or VPN', async () => {
  const { doc, app } = createApp({
    networkCheck: {
      ok: false,
      reason: 'timeout',
      hint: 'Yahoo Finance timed out during the connection check. Exchange rate requests will still retry as usual.',
    },
  });
  await app.init();
  await new Promise((resolve) => setTimeout(resolve, 0));

  const banner = doc.querySelector('#network-banner');
  const message = doc.querySelector('#network-banner-text').textContent;
  assert.equal(banner.hidden, false);
  assert.match(message, /Yahoo Finance.*timed out/);
  assert.doesNotMatch(message, /network error|VPN/i);
});

test('An English exchange rate failure displays the Yahoo Finance banner', async () => {
  const { app, doc } = createApp({
    annualRates: () => { throw new Error('Exchange rate data unavailable'); },
  });
  await app.init();
  await app.loadAnnualRates(true);

  assert.equal(doc.querySelector('#network-banner').hidden, false);
  assert.match(doc.querySelector('#network-banner-text').textContent, /Yahoo Finance exchange rate request failed/);
});
