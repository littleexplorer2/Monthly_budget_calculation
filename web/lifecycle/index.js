/* 标签页注册、心跳、离开页面时最终保存。 */
(function register(registry) {
  'use strict';
  registry.lifecycle = Object.freeze({
    dependencies: Object.freeze(["http","persistence"]),
    create({ http, persistence }, service = {}) {
      const runtime = { tabUnregistered: false, tabHeartbeatTimer: null };
      const TAB_HEARTBEAT_INTERVAL_MS = 5000, KEEPALIVE_PAYLOAD_LIMIT_BYTES = 60 * 1024;
      const TAB_ID = window.crypto && typeof window.crypto.randomUUID === 'function'
        ? window.crypto.randomUUID() : `tab-${Date.now()}-${Math.random().toString(36).slice(2)}`;
      function scheduleTabHeartbeat() {
        clearTimeout(runtime.tabHeartbeatTimer);
        if (runtime.tabUnregistered) return;
        runtime.tabHeartbeatTimer = setTimeout(service.heartbeatTab, TAB_HEARTBEAT_INTERVAL_MS);
        runtime.tabHeartbeatTimer?.unref?.();
      }
      async function heartbeatTab() {
        if (runtime.tabUnregistered) return;
        try {
          const status = await http.api('/api/tabs/heartbeat', { method: 'POST', body: { tab_id: TAB_ID }, timeout: 8000 });
          if (status?.registered === false) { if (!runtime.tabUnregistered) service.registerTab(); return; }
          await persistence.retryRecoveredDrafts();
        } catch (_) {}
        service.scheduleTabHeartbeat();
      }
      function registerTab() {
        http.api('/api/tabs/register', { method: 'POST', body: { tab_id: TAB_ID }, timeout: 10000 }).catch(() => {});
        service.scheduleTabHeartbeat();
      }
      async function acknowledgeRecoveredDraft(owner) {
        const status = await http.api('/api/tabs/heartbeat', { method: 'POST', body: { tab_id: TAB_ID, recovered_tab_id: owner }, timeout: 8000 });
        return status?.registered === true && status.recovered_tab_id === owner;
      }
      function unregisterTab() {
        if (runtime.tabUnregistered) return;
        runtime.tabUnregistered = true;
        runtime.releaseDraftLock?.();
        clearTimeout(runtime.tabHeartbeatTimer); runtime.tabHeartbeatTimer = null;
        clearTimeout(persistence.runtime.persistTimer);
        if (persistence.runtime.localMirrorReady || persistence.runtime.serverStateReady) persistence.writeLocalCache(persistence.snapshotBundle());
        const body = { tab_id: TAB_ID };
        const dirtyMonths = Object.values(persistence.runtime.dirtyMonthFields).filter((f) => f && f.size).length;
        if (persistence.runtime.serverStateReady) {
          const fw = persistence.finalWriteBundle();
          if (fw.months.length || fw.global) body.state = fw;
          if (dirtyMonths > fw.months.length || (persistence.runtime.dirtyGlobalFields.size && !fw.global)) body.state_omitted = true;
        } else if (persistence.runtime.dirtyGlobalFields.size || dirtyMonths) body.state_omitted = true;
        let payload = JSON.stringify(body);
        if (new Blob([payload]).size > KEEPALIVE_PAYLOAD_LIMIT_BYTES) payload = JSON.stringify({ tab_id: TAB_ID, state_omitted: true });
        let queued = false;
        try { if (typeof navigator.sendBeacon === 'function') queued = navigator.sendBeacon('/api/tabs/unregister', new Blob([payload], { type: 'application/json' })); } catch (_) {}
        if (!queued) {
          try { fetch('/api/tabs/unregister', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: payload, keepalive: true }).catch(() => {}); } catch (_) {}
        }
      }
      function start() {
        navigator.locks?.request?.(persistence.UNSYNCED_KEY + '-' + TAB_ID, () => new Promise((release) => {
          runtime.releaseDraftLock = release;
          if (runtime.tabUnregistered) release();
        })).catch((err) => console.warn('无法登记本机草稿', err));
        window.addEventListener('pagehide', (ev) => { if (!ev.persisted) service.unregisterTab(); });
        window.addEventListener('pageshow', (ev) => { if (ev.persisted && runtime.tabUnregistered) { runtime.tabUnregistered = false; service.registerTab(); } });
        document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && !runtime.tabUnregistered) service.heartbeatTab(); });
        service.registerTab();
      }
      return Object.assign(service, {
        runtime, TAB_HEARTBEAT_INTERVAL_MS, KEEPALIVE_PAYLOAD_LIMIT_BYTES, TAB_ID,
        scheduleTabHeartbeat, heartbeatTab, registerTab, unregisterTab, acknowledgeRecoveredDraft, start,
      });
    },
  });
})(window.BudgetModules || (window.BudgetModules = Object.create(null)));
