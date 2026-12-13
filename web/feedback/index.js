/* 通知及加载状态展示。 */
(function register(registry) {
  'use strict';
  registry.feedback = Object.freeze({
    dependencies: Object.freeze(["shared"]),
    create({ shared }, service = {}) {
      const runtime = { toastTimer: null };
      function toast(msg, type = 'info') {
        const el = shared.$('#toast');
        el.textContent = msg;
        el.className = `toast show ${type}`;
        clearTimeout(runtime.toastTimer);
        runtime.toastTimer = setTimeout(() => { el.className = 'toast'; }, 3600);
      }
      function setElVisible(el, on) {
        if (!el) return;
        el.classList.toggle('hidden', !on);
        if (on) el.removeAttribute('hidden'); else el.setAttribute('hidden', '');
      }
      function setLoading(on, text) {
        service.setElVisible(shared.$('#loading-overlay'), !!on);
        const label = shared.$('#loading-text');
        if (label && (text || !on)) label.textContent = text || '加载中…';
      }
      return Object.assign(service, { runtime, toast, setElVisible, setLoading });
    },
  });
})(window.BudgetModules || (window.BudgetModules = Object.create(null)));
