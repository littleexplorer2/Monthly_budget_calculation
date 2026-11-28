'use strict';

/**
 * Disposable headless browser probe using the Chrome DevTools Protocol (CDP).
 *
 * Closing existing browser processes can interrupt the user's workspace and
 * any local tools running in the browser.
 * This probe starts its own browser to exercise real rendering and keyboard input.
 *
 * Manage only the child process launched by this module.
 * Leave other browser processes outside the probe lifecycle.
 *
 * Example
 *   const { launchProbeBrowser } = require('./helpers/browser-probe.js');
 *   const probe = await launchProbeBrowser({ url: `http://127.0.0.1:${PORT}/` });
 *   try {
 *     const ws = new WebSocket(probe.target.webSocketDebuggerUrl);   // WebSocket is built into Node 22+
 *     // ... Use CDP commands like Input.dispatchKeyEvent or Runtime.evaluate ...
 *   } finally {
 *     await probe.close();   // Stop the probe's child process and delete its temporary profile
 *   }
 *
 * The sandbox may block the browser's Mojo named pipes.
 * Use tests/helpers/dom-stub.js when the probe cannot launch in that environment.
 */

const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { spawn } = require('node:child_process');

/** Search order. DSH_BROWSER can override it with an absolute path. */
const BROWSER_CANDIDATES = [
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  path.join(process.env.LOCALAPPDATA || '', 'Google\\Chrome\\Application\\chrome.exe'),
];

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Find a locally installed browser.
 * @returns {string} Absolute path to the executable.
 * @throws {Error} If no browser is found. Set DSH_BROWSER to override detection.
 */
function findBrowser() {
  const override = process.env.DSH_BROWSER;
  if (override) {
    if (!fs.existsSync(override)) throw new Error(`The file specified by DSH_BROWSER does not exist: ${override}`);
    return override;
  }
  const found = BROWSER_CANDIDATES.find((candidate) => candidate && fs.existsSync(candidate));
  if (!found) throw new Error('Edge or Chrome was not found. Set DSH_BROWSER to the absolute executable path.');
  return found;
}

/**
 * Let the OS allocate a free local port.
 * @returns {Promise<number>} Available port number.
 */
function findFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

/**
 * Launch a disposable browser and wait for the target page in its debugging endpoint.
 * @param {object} options - Launch options.
 * @param {string} options.url - Page URL to open.
 * @param {number} [options.timeoutMs] - Debugging endpoint timeout, default 30000 ms.
 * @param {string} [options.browserPath] - Browser executable override, defaults to findBrowser().
 * @param {boolean} [options.headless] - Whether to run headless, default true.
 * @returns {Promise<{child: import('node:child_process').ChildProcess, profile: string, debugPort: number, target: object, close: () => Promise<void>}>}
 *   `child` is the launched process, `profile` its temporary profile, and `target` the CDP page target.
 *   `close()` stops the process and removes its profile. It can be called multiple times.
 * @throws {Error} If the browser exits early or the endpoint times out. Both failures clean up the child process.
 */
async function launchProbeBrowser(options = {}) {
  const url = options.url;
  if (!url) throw new Error('launchProbeBrowser requires a URL');
  const timeoutMs = options.timeoutMs === undefined ? 30000 : options.timeoutMs;
  const browserPath = options.browserPath === undefined ? findBrowser() : options.browserPath;
  const headless = options.headless === undefined ? true : options.headless;
  const debugPort = options.debugPort === undefined ? await findFreePort() : options.debugPort;
  // Keep the temporary profile inside the test project.
  const profileRoot = path.resolve(__dirname, '..', '..', '.scratch', 'browser-profiles');
  fs.mkdirSync(profileRoot, { recursive: true });
  const profile = fs.mkdtempSync(path.join(profileRoot, 'budget-browser-probe-'));

  const args = [
    ...(headless ? ['--headless=new'] : []),
    `--remote-debugging-port=${debugPort}`,
    `--user-data-dir=${profile}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-gpu',
    '--hide-scrollbars',
    '--window-size=1280,900',
    url,
  ];
  const child = spawn(browserPath, args, { stdio: 'ignore' });
  let exited = null;
  child.on('exit', (code, signal) => {
    exited = { code, signal };
  });

  let closed = false;
  async function close() {
    if (closed) return;
    closed = true;
    if (exited === null) {
      child.kill();
      for (let i = 0; i < 20 && exited === null; i += 1) await sleep(150);
    }
    fs.rmSync(profile, { recursive: true, force: true });
  }

  const deadline = Date.now() + timeoutMs;
  let target = null;
  while (Date.now() < deadline) {
    if (exited !== null) {
      await close();
      throw new Error(
        `The browser exited before the debugging endpoint was ready (exit=${exited.code} signal=${exited.signal}): ${browserPath}. `
        + 'If the sandbox blocks named pipes, use tests/helpers/dom-stub.js for UI tests. '
        + 'Keep existing user browser processes running.',
      );
    }
    try {
      // Set an independent timeout for each probe. The debugging port can accept TCP
      // connections without returning HTTP, which would leave the test hanging.
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 1000);
      let response;
      try {
        response = await fetch(`http://127.0.0.1:${debugPort}/json/list`, {
          signal: controller.signal,
        });
      } finally {
        clearTimeout(timer);
      }
      const list = await response.json();
      target = list.find((entry) => entry.type === 'page' && entry.url.includes(url));
    } catch {
      /* The debugging endpoint is still starting */
    }
    if (target) break;
    await sleep(500);
  }
  if (!target) {
    await close();
    throw new Error(`No CDP page target after ${timeoutMs} ms (debugPort=${debugPort})`);
  }
  return { child, profile, debugPort, target, close };
}

module.exports = { launchProbeBrowser, findBrowser };
