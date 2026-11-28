"""Coordinate browser tab leases and server shutdown."""

from __future__ import annotations

import copy
import os
import threading
import time
from application import contracts as app_contracts
from application import repository as app_repository
from application import state as app_state
import logging

logger = logging.getLogger("budget-web")


AUTO_SHUTDOWN_ENABLED = True



SHUTDOWN_GRACE_SECONDS = 2.0



_SHUTDOWN_FLUSH_SECONDS = 0.3



_TAB_LEASE_SECONDS = 300.0



_FINAL_STATE_RETRY_SECONDS = 0.5



_tabs_lock = threading.Lock()



_open_tabs: dict[str, float] = {}
_unsaved_closures: set[str] = set()
_recovered_closures: set[str] = set()



_shutdown_timer: threading.Timer | None = None



_tab_expiry_timer: threading.Timer | None = None



_final_state_retry_timer: threading.Timer | None = None



def _cancel_shutdown_timer() -> None:
    global _shutdown_timer
    if _shutdown_timer is not None:
        _shutdown_timer.cancel()
        _shutdown_timer = None



def _cancel_final_state_retry_locked() -> None:
    """Cancel the close-state retry. The caller holds _tabs_lock."""
    global _final_state_retry_timer
    if _final_state_retry_timer is not None:
        _final_state_retry_timer.cancel()
        _final_state_retry_timer = None



def _retry_final_state(bundle: dict, timer: threading.Timer | None = None, *, tab_id: str | None = None) -> None:
    """Retry a possibly in-flight final write after the last tab closes."""
    global _final_state_retry_timer
    with _tabs_lock:
        # A new tab registration invalidates any pending timer, including one that has started.
        if timer is not None and _final_state_retry_timer is not timer:
            return
        if timer is None or _final_state_retry_timer is timer:
            _final_state_retry_timer = None
        if _open_tabs or not AUTO_SHUTDOWN_ENABLED:
            return
        try:
            saved = app_state.save_final_bundle(bundle, allow_partial_conflicts=True)
        except Exception:
            logger.exception("Could not save the final tab state on retry. The server will remain running to protect your data.")
            return
        if saved["conflicts"]:
            logger.warning(
                "The final tab state still conflicts with saved data. The server will remain running (%s).",
                ", ".join(saved["conflicts"]),
            )
            return
        _unsaved_closures.discard(tab_id)
        if not _unsaved_closures:
            logger.info("The final tab state was saved on retry. The server is preparing to stop.")
            _arm_shutdown_timer()



def _schedule_final_state_retry_locked(bundle: dict, tab_id: str) -> None:
    """Schedule one short retry. The caller holds _tabs_lock."""
    global _final_state_retry_timer
    _cancel_final_state_retry_locked()
    frozen_bundle = copy.deepcopy(bundle)
    timer: threading.Timer
    timer = threading.Timer(
        _FINAL_STATE_RETRY_SECONDS,
        lambda: _retry_final_state(frozen_bundle, timer, tab_id=tab_id),
    )
    timer.daemon = True
    _final_state_retry_timer = timer
    timer.start()



def _arm_shutdown_timer() -> None:
    """Stop the process and release the port after saving the last closed tab's state."""
    global _shutdown_timer
    _cancel_shutdown_timer()
    delay = max(_SHUTDOWN_FLUSH_SECONDS, float(SHUTDOWN_GRACE_SECONDS or 0.0))

    def _do_shutdown() -> None:
        _finish_shutdown(timer)

    timer = threading.Timer(delay, _do_shutdown)
    _shutdown_timer = timer
    _shutdown_timer.daemon = True
    _shutdown_timer.start()


def _finish_shutdown(timer: threading.Timer | None = None) -> bool:
    """Allow new registrations during backup. The current shutdown request can stop an idle server."""
    def still_idle():
        return (not _open_tabs and not _unsaved_closures and AUTO_SHUTDOWN_ENABLED
                and (timer is None or _shutdown_timer is timer))

    with _tabs_lock:
        if not still_idle():
            return False
    upload_lock = app_repository.repository_upload_lock
    if not upload_lock.acquire(timeout=app_repository.GIT_PUSH_TIMEOUT + 5):
        logger.warning("A data upload is still in progress. The server will remain running.")
        with _tabs_lock:
            if still_idle():
                _arm_shutdown_timer()
        return False
    try:
        backup = app_state.create_backup(reason="last-browser-tab-closed")
        with _tabs_lock:
            if not still_idle():
                return False
            logger.info("Shutdown backup complete (%s)", backup or "no budget state to back up, existing restore point kept")
            os._exit(0)
        return True
    except Exception:
        logger.exception("Could not create the shutdown backup. The server will remain running.")
        return False
    finally:
        upload_lock.release()


def _cancel_tab_expiry_timer_locked() -> None:
    """Cancel the tab lease timer. The caller holds _tabs_lock."""
    global _tab_expiry_timer
    if _tab_expiry_timer is not None:
        _tab_expiry_timer.cancel()
        _tab_expiry_timer = None



def _schedule_tab_expiry_check_locked() -> None:
    """Schedule the next check at the earliest lease expiration. The caller holds _tabs_lock."""
    global _tab_expiry_timer
    _cancel_tab_expiry_timer_locked()
    if not _open_tabs:
        return
    earliest_expiry = min(_open_tabs.values()) + _TAB_LEASE_SECONDS
    delay = max(0.05, earliest_expiry - time.monotonic())
    _tab_expiry_timer = threading.Timer(delay, _expire_stale_tabs)
    _tab_expiry_timer.daemon = True
    _tab_expiry_timer.start()



def _expire_stale_tabs(now: float | None = None) -> None:
    """Remove tabs with expired leases and run normal shutdown once the last tab expires."""
    now = time.monotonic() if now is None else float(now)
    with _tabs_lock:
        cutoff = now - _TAB_LEASE_SECONDS
        expired = [tab_id for tab_id, seen_at in _open_tabs.items() if seen_at <= cutoff]
        for tab_id in expired:
            _open_tabs.pop(tab_id, None)
        if _open_tabs:
            _schedule_tab_expiry_check_locked()
            return
        _cancel_tab_expiry_timer_locked()
        if expired and AUTO_SHUTDOWN_ENABLED and not _unsaved_closures:
            logger.info("Removed %d inactive browser tabs. The server is preparing to stop.", len(expired))
            _arm_shutdown_timer()



def api_tabs_register(body: app_contracts.TabRegisterIn):
    """Register a tab on load and cancel any pending automatic shutdown."""
    with _tabs_lock:
        _open_tabs[body.tab_id] = time.monotonic()
        _recovered_closures.discard(body.tab_id)
        _cancel_shutdown_timer()
        _cancel_final_state_retry_locked()
        _schedule_tab_expiry_check_locked()
        count = len(_open_tabs)
    return {"open_tabs": count}



def api_tabs_heartbeat(body: app_contracts.TabRegisterIn):
    """Renew the lease for a registered tab. An earlier heartbeat cannot revive a closed tab."""
    with _tabs_lock:
        registered = body.tab_id in _open_tabs
        recovered = None
        if registered:
            if body.recovered_tab_id and body.recovered_tab_id not in _open_tabs:
                recovered = body.recovered_tab_id
                _unsaved_closures.discard(recovered)
                _recovered_closures.add(recovered)
            _open_tabs[body.tab_id] = time.monotonic()
            _cancel_shutdown_timer()
            _cancel_final_state_retry_locked()
            _schedule_tab_expiry_check_locked()
        count = len(_open_tabs)
    status = {"open_tabs": count, "registered": registered}
    if body.recovered_tab_id is not None:
        status["recovered_tab_id"] = recovered
    return status



def api_tabs_unregister(body: app_contracts.TabRegisterIn):
    """Unregister a closing tab, save its pending v2 changes, and stop after the last tab closes."""
    # An oversized sendBeacon or fetch keepalive payload leaves only a local mirror
    # and a small close request. Keep the server running until the changes can be saved.
    state_saved = not body.state_omitted
    retry_bundle = None
    if isinstance(body.state, dict) and body.state:
        try:
            saved = app_state.save_final_bundle(body.state, allow_partial_conflicts=True)
            if saved["conflicts"]:
                logger.warning("Skipped conflicting entities while closing the tab (%s)", ", ".join(saved["conflicts"]))
                state_saved = False
                if not body.state_omitted:
                    retry_bundle = body.state
        except Exception:
            state_saved = False
            logger.exception("Could not save the itinerary before closing the tab")
            if not body.state_omitted:
                retry_bundle = body.state
    with _tabs_lock:
        _open_tabs.pop(body.tab_id, None)
        if body.tab_id in _recovered_closures:
            # A close notification may arrive after its draft was recovered.
            state_saved = True
        if not state_saved:
            _unsaved_closures.add(body.tab_id)
        elif body.state:
            _unsaved_closures.discard(body.tab_id)
        count = len(_open_tabs)
        if count == 0:
            _cancel_tab_expiry_timer_locked()
            if AUTO_SHUTDOWN_ENABLED and state_saved and not _unsaved_closures:
                _cancel_final_state_retry_locked()
                _arm_shutdown_timer()
            elif AUTO_SHUTDOWN_ENABLED and retry_bundle is not None:
                logger.info("The final tab state has not been saved yet. Retrying after a short delay.")
                _schedule_final_state_retry_locked(retry_bundle, body.tab_id)
        else:
            _cancel_shutdown_timer()
            _cancel_final_state_retry_locked()
    if not state_saved:
        raise app_contracts.StateSaveError(
            "The final tab state could not be sent in full. The server will remain running to protect your data."
        )
    return {"open_tabs": count}


def configure(*, auto_shutdown: bool, grace: float) -> None:
    """Receive lifecycle settings from the startup entry point."""
    global AUTO_SHUTDOWN_ENABLED, SHUTDOWN_GRACE_SECONDS
    AUTO_SHUTDOWN_ENABLED = auto_shutdown
    SHUTDOWN_GRACE_SECONDS = max(0.0, grace)

def settings() -> dict:
    return {"enabled": AUTO_SHUTDOWN_ENABLED, "grace": SHUTDOWN_GRACE_SECONDS}
