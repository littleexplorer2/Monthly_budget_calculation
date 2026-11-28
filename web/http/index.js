/* HTTP requests, timeouts, and user-facing errors.
 * Dependencies are injected by web/js/app.js.
 */
(function register(registry) {
  'use strict';
  registry.http = Object.freeze({
    dependencies: Object.freeze([]),
    create({  }, service = {}) {

      /* --------------------------------------------------------------------------
       * Shared API error and timeout handling
       * ------------------------------------------------------------------------ */
      async function api(path, options = {}) {
        const controller = new AbortController();
        const timeoutMs = options.timeout || 120000;
        const timer = setTimeout(() => controller.abort(), timeoutMs);
        try {
          const resp = await fetch(path, {
            method: options.method || 'GET',
            headers: options.body ? { 'Content-Type': 'application/json' } : undefined,
            body: options.body ? JSON.stringify(options.body) : undefined,
            signal: controller.signal,
          });
          let data = null;
          try { data = await resp.json(); } catch (_) { /* Response has no JSON body */ }
          if (!resp.ok) {
            const msg = (data && data.error && data.error.message) || `Request failed (HTTP ${resp.status})`;
            const error = new Error(msg);
            error.code = data && data.error && data.error.code;
            error.status = resp.status;
            throw error;
          }
          return data;
        } catch (err) {
          if (err.name === 'AbortError') throw new Error('The request timed out. Try again shortly.');
          throw err;
        } finally {
          clearTimeout(timer);
        }
      }

      Object.assign(service, {
        api,
      });

      return service;
    },
  });
})(window.BudgetModules || (window.BudgetModules = Object.create(null)));
