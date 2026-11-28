/* Tab registration, heartbeat, and final save on page exit.
 * Dependencies are injected by web/js/app.js.
 */
(function register(registry) {
  'use strict';
  registry.lifecycle = Object.freeze({
    dependencies: Object.freeze(["http","persistence"]),
    create({ http: apiModule, persistence: persistenceModule }, service = {}) {
      const runtime = {
        tabUnregistered: false,
        tabHeartbeatTimer: null,
      };

      // Limit on months in the localStorage copy. Server records stay complete.
      const TAB_HEARTBEAT_INTERVAL_MS = 5000;
      const KEEPALIVE_PAYLOAD_LIMIT_BYTES = 60 * 1024;

      /* --------------------------------------------------------------------------
       * Browser tab lifecycle and server shutdown
       * - Register on load. Save and unregister on a normal pagehide (close, refresh, or navigation).
       *   The server waits through a short grace period after the last tab unregisters.
       * - A page entering the back-forward cache stays registered. Refreshes and tabs register independently.
       * - Renew the lease every 5 seconds. The lease lasts 5 minutes to allow for background throttling.
       * - Flush itinerary, monthly options, and standard edits before closing.
       * ------------------------------------------------------------------------ */
      const TAB_ID = (window.crypto && typeof window.crypto.randomUUID === 'function')
        ? window.crypto.randomUUID()
        : `tab-${Date.now()}-${Math.random().toString(36).slice(2)}`;

      function scheduleTabHeartbeat() {
        clearTimeout(runtime.tabHeartbeatTimer);
        if (runtime.tabUnregistered) return;
        runtime.tabHeartbeatTimer = setTimeout(service.heartbeatTab, TAB_HEARTBEAT_INTERVAL_MS);
        // Allow Node tests to finish while a heartbeat timer is pending.
        if (runtime.tabHeartbeatTimer && typeof runtime.tabHeartbeatTimer.unref === 'function') {
          runtime.tabHeartbeatTimer.unref();
        }
      }

      async function heartbeatTab() {
        if (runtime.tabUnregistered) return;
        try {
          const status = await apiModule.api('/api/tabs/heartbeat', {
            method: 'POST', body: { tab_id: TAB_ID }, timeout: 8000,
          });
          // Late heartbeats cannot revive an unregistered tab. If the document is still
          // active and the first registration was lost, it registers again explicitly.
          if (status && status.registered === false) {
            if (!runtime.tabUnregistered) service.registerTab();
            return;
          }
          await persistenceModule.retryRecoveredDrafts();
        } catch (_) { /* The next heartbeat or lease handles transient failures */ }
        service.scheduleTabHeartbeat();
      }

      function registerTab() {
        apiModule.api('/api/tabs/register', { method: 'POST', body: { tab_id: TAB_ID }, timeout: 10000 })
          .catch(() => { /* The service may still be starting */ });
        service.scheduleTabHeartbeat();
      }

      async function acknowledgeRecoveredDraft(owner) {
        const status = await apiModule.api('/api/tabs/heartbeat', {
          method: 'POST', body: { tab_id: TAB_ID, recovered_tab_id: owner }, timeout: 8000,
        });
        return status?.registered === true && status.recovered_tab_id === owner;
      }

      function unregisterTab() {
        if (runtime.tabUnregistered) return;
        runtime.tabUnregistered = true;
        runtime.releaseDraftLock?.();
        clearTimeout(runtime.tabHeartbeatTimer);
        runtime.tabHeartbeatTimer = null;
        clearTimeout(persistenceModule.runtime.persistTimer);
        if (persistenceModule.runtime.localMirrorReady || persistenceModule.runtime.serverStateReady) {
          persistenceModule.writeLocalCache(persistenceModule.snapshotBundle());
        }
        const unregisterPayload = { tab_id: TAB_ID };
        if (persistenceModule.runtime.serverStateReady) {
          const finalWrite = persistenceModule.finalWriteBundle();
          if (finalWrite.months.length || finalWrite.global) unregisterPayload.state = finalWrite;
          const dirtyMonthCount = Object.values(persistenceModule.runtime.dirtyMonthFields)
            .filter((fields) => fields && fields.size).length;
          // A revision 0 draft needs an explicit month creation before keepalive can write it.
          if (dirtyMonthCount > finalWrite.months.length
              || (persistenceModule.runtime.dirtyGlobalFields.size && !finalWrite.global)) {
            unregisterPayload.state_omitted = true;
          }
        }
        if (!persistenceModule.runtime.serverStateReady && (persistenceModule.runtime.dirtyGlobalFields.size
            || Object.values(persistenceModule.runtime.dirtyMonthFields).some((fields) => fields.size))) {
          unregisterPayload.state_omitted = true;
        }
        let payload = JSON.stringify(unregisterPayload);
        if (new Blob([payload]).size > KEEPALIVE_PAYLOAD_LIMIT_BYTES) {
          // Browsers usually reject sendBeacon and keepalive requests over roughly 64 KiB.
          // State is in localStorage. Keep the server alive while writes are still pending.
          payload = JSON.stringify({ tab_id: TAB_ID, state_omitted: true });
        }
        const fallbackFetch = () => fetch('/api/tabs/unregister', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: payload,
          keepalive: true,
        }).catch(() => { /* Best effort */ });
        let queued = false;
        try {
          if (typeof navigator.sendBeacon === 'function') {
            queued = navigator.sendBeacon(
              '/api/tabs/unregister', new Blob([payload], { type: 'application/json' }),
            );
          }
        } catch (_) { /* Best effort */ }
        if (!queued) {
          try { fallbackFetch(); } catch (_) { /* Best effort */ }
        }
      }

      function start() {
        // The page releases this lock on exit, so other tabs offer recovery only for abandoned drafts.
        if (navigator.locks?.request) {
          navigator.locks.request(persistenceModule.UNSYNCED_KEY + '-' + TAB_ID, () => new Promise((release) => {
            runtime.releaseDraftLock = release;
            if (runtime.tabUnregistered) release();
          })).catch((err) => console.warn('Could not register the local draft', err));
        }
        // Normal pagehide covers navigation, refresh, and close. Pages in the back-forward
        // cache stay active, so they must stay registered and keep the server running.
        window.addEventListener('pagehide', (ev) => {
          if (ev.persisted) return;
          service.unregisterTab();
        });
        window.addEventListener('pageshow', (ev) => {
          if (!ev.persisted || !runtime.tabUnregistered) return;
          runtime.tabUnregistered = false;
          service.registerTab();
        });
        document.addEventListener('visibilitychange', () => {
          if (document.visibilityState === 'visible' && !runtime.tabUnregistered) {
            service.heartbeatTab();
          }
        });
        // Register immediately so a shutdown countdown cannot finish before the DOM is ready.
        service.registerTab();
      }

      Object.assign(service, {
        runtime,
        TAB_HEARTBEAT_INTERVAL_MS,
        KEEPALIVE_PAYLOAD_LIMIT_BYTES,
        TAB_ID,
        scheduleTabHeartbeat,
        heartbeatTab,
        registerTab,
        unregisterTab,
        acknowledgeRecoveredDraft,
        start,
      });

      return service;
    },
  });
})(window.BudgetModules || (window.BudgetModules = Object.create(null)));
