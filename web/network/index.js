/* 行情网络连接提示。 */
(function register(registry) {
  'use strict';
  registry.network = Object.freeze({
    dependencies: Object.freeze(["http","feedback","shared"]),
    create({ http, feedback, shared }, service = {}) {
      const DEFAULT_HINT = '暂时无法从 Yahoo Finance 获取汇率数据；请稍后重试，若持续失败再检查网络或代理设置。';
      function showNetworkWarning(msg) {
        const banner = shared.$('#network-banner');
        if (!banner) return;
        shared.$('#network-banner-text').textContent = msg || DEFAULT_HINT;
        feedback.setElVisible(banner, true);
      }
      const hideNetworkWarning = () => feedback.setElVisible(shared.$('#network-banner'), false);
      async function runNetworkCheck(manual = false) {
        try {
          const data = await http.api('/api/network-check', { timeout: 30000 });
          if (data && data.ok === true) {
            service.hideNetworkWarning();
            if (manual) feedback.toast('网络正常：Yahoo Finance 可正常访问', 'success');
          } else {
            const msg = (data && data.hint) || DEFAULT_HINT;
            service.showNetworkWarning(msg);
            if (manual) feedback.toast(msg, 'error');
          }
        } catch (err) { if (manual) feedback.toast(`检测失败：${err.message}`, 'error'); }
      }
      function maybeShowNetworkWarning(msg) {
        if (/汇率|下载|Yahoo/i.test(String(msg))) service.showNetworkWarning('Yahoo Finance 汇率请求失败；请重试，若持续失败再检查网络或代理设置。');
      }
      return Object.assign(service, { showNetworkWarning, hideNetworkWarning, runNetworkCheck, maybeShowNetworkWarning });
    },
  });
})(window.BudgetModules || (window.BudgetModules = Object.create(null)));
