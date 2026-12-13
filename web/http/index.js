/* HTTP 请求、超时及中文错误边界。 */
(function register(registry) {
  'use strict';
  registry.http = Object.freeze({
    dependencies: Object.freeze([]),
    create({}, service = {}) {
      async function api(path, options = {}) {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), options.timeout || 120000);
        try {
          const resp = await fetch(path, {
            method: options.method || 'GET',
            headers: options.body ? { 'Content-Type': 'application/json' } : undefined,
            body: options.body ? JSON.stringify(options.body) : undefined,
            signal: controller.signal,
          });
          let data = null;
          try { data = await resp.json(); } catch (_) {}
          if (!resp.ok) {
            const err = new Error((data && data.error && data.error.message) || `请求失败（HTTP ${resp.status}）`);
            err.code = data && data.error && data.error.code;
            err.status = resp.status;
            throw err;
          }
          return data;
        } catch (err) {
          if (err.name === 'AbortError') throw new Error('请求超时，请稍后重试');
          throw err;
        } finally { clearTimeout(timer); }
      }
      return Object.assign(service, { api });
    },
  });
})(window.BudgetModules || (window.BudgetModules = Object.create(null)));
