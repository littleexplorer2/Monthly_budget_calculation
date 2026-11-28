/* Exchange rate connection status.
 * Dependencies are injected by web/js/app.js.
 */
(function register(registry) {
  'use strict';
  registry.network = Object.freeze({
    dependencies: Object.freeze(["http","feedback","shared"]),
    create({ http: apiModule, feedback: feedbackModule, shared: sharedModule }, service = {}) {

      /* --------------------------------------------------------------------------
       * Check the Yahoo Finance connection at startup.
       * ------------------------------------------------------------------------ */
      function showNetworkWarning(message) {
        const banner = sharedModule.$('#network-banner');
        if (!banner) return;
        sharedModule.$('#network-banner-text').textContent = message
          || 'Could not load exchange rates from Yahoo Finance. Try again shortly. If it keeps failing, check your network or proxy settings.';
        feedbackModule.setElVisible(banner, true);
      }

      function hideNetworkWarning() {
        feedbackModule.setElVisible(sharedModule.$('#network-banner'), false);
      }

      async function runNetworkCheck(manual = false) {
        try {
          const data = await apiModule.api('/api/network-check', { timeout: 30000 });
          if (data && data.ok === true) {
            service.hideNetworkWarning();
            if (manual) feedbackModule.toast('Yahoo Finance is reachable.', 'success');
          } else {
            const msg = (data && data.hint)
              || 'Could not load exchange rates from Yahoo Finance. Try again shortly. If it keeps failing, check your network or proxy settings.';
            service.showNetworkWarning(msg);
            if (manual) feedbackModule.toast(msg, 'error');
          }
        } catch (err) {
          // A failure to reach the local server is separate from a Yahoo Finance failure.
          if (manual) feedbackModule.toast(`Connection check failed. ${err.message}`, 'error');
        }
      }

      /** Show the network banner when a request for exchange rates fails. */
      function maybeShowNetworkWarning(errorMessage) {
        if (/exchange[\s-]+rates?|download|Yahoo|汇率|下载/i.test(String(errorMessage))) {
          service.showNetworkWarning(
            'Yahoo Finance exchange rate request failed. Try again. If it keeps failing, check your network or proxy settings.',
          );
        }
      }

      Object.assign(service, {
        showNetworkWarning,
        hideNetworkWarning,
        runNetworkCheck,
        maybeShowNetworkWarning,
      });

      return service;
    },
  });
})(window.BudgetModules || (window.BudgetModules = Object.create(null)));
