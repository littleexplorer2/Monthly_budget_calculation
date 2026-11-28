"""标签页租约与服务关闭协调。"""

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
    """取消关闭状态重试；调用方必须持有 _tabs_lock。"""
    global _final_state_retry_timer
    if _final_state_retry_timer is not None:
        _final_state_retry_timer.cancel()
        _final_state_retry_timer = None



def _retry_final_state(bundle: dict, timer: threading.Timer | None = None, *, tab_id: str | None = None) -> None:
    """最后一个标签页关闭后，重试一次可能仍在途的最终写入。"""
    global _final_state_retry_timer
    with _tabs_lock:
        # 旧计时器即使已开始执行，也不得在新页面注册后继续写入或触发退出。
        if timer is not None and _final_state_retry_timer is not timer:
            return
        if timer is None or _final_state_retry_timer is timer:
            _final_state_retry_timer = None
        if _open_tabs or not AUTO_SHUTDOWN_ENABLED:
            return
        try:
            saved = app_state.save_final_bundle(bundle, allow_partial_conflicts=True)
        except Exception:
            logger.exception("关闭页面最终状态重试失败；服务继续运行以避免数据丢失")
            return
        if saved["conflicts"]:
            logger.warning(
                "关闭页面最终状态重试仍有冲突，服务继续运行：%s",
                ", ".join(saved["conflicts"]),
            )
            return
        _unsaved_closures.discard(tab_id)
        if not _unsaved_closures:
            logger.info("关闭页面最终状态重试已完成，准备停止服务。")
            _arm_shutdown_timer()



def _schedule_final_state_retry_locked(bundle: dict, tab_id: str) -> None:
    """安排一次短延迟重试；调用方必须持有 _tabs_lock。"""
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
    """最后一个页面已关闭：保存完成后立即退出进程并释放端口。"""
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
    """备份期间允许新标签页注册，仅当前退出请求可结束空闲进程。"""
    def still_idle():
        return (not _open_tabs and not _unsaved_closures and AUTO_SHUTDOWN_ENABLED
                and (timer is None or _shutdown_timer is timer))

    with _tabs_lock:
        if not still_idle():
            return False
    upload_lock = app_repository.repository_upload_lock
    if not upload_lock.acquire(timeout=app_repository.GIT_PUSH_TIMEOUT + 5):
        logger.warning("数据上传仍在进行，服务继续运行")
        with _tabs_lock:
            if still_idle():
                _arm_shutdown_timer()
        return False
    try:
        backup = app_state.create_backup(reason="last-browser-tab-closed")
        with _tabs_lock:
            if not still_idle():
                return False
            logger.info("退出备份已完成：%s", backup or "无预算状态，保留已有恢复点")
            os._exit(0)
        return True
    except Exception:
        logger.exception("退出备份失败；为避免无备份退出，服务将继续运行")
        return False
    finally:
        upload_lock.release()


def _cancel_tab_expiry_timer_locked() -> None:
    """取消标签页租约计时器；调用方必须持有 _tabs_lock。"""
    global _tab_expiry_timer
    if _tab_expiry_timer is not None:
        _tab_expiry_timer.cancel()
        _tab_expiry_timer = None



def _schedule_tab_expiry_check_locked() -> None:
    """按最早租约到期时间安排检查；调用方必须持有 _tabs_lock。"""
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
    """清理停止心跳的标签页；最后一个失联后按正常流程停止服务。"""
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
            logger.info("已清理 %d 个失联浏览器标签页，准备停止服务。", len(expired))
            _arm_shutdown_timer()



def api_tabs_register(body: app_contracts.TabRegisterIn):
    """页面加载时注册；任意注册都会取消待执行的自动退出。"""
    with _tabs_lock:
        _open_tabs[body.tab_id] = time.monotonic()
        _recovered_closures.discard(body.tab_id)
        _cancel_shutdown_timer()
        _cancel_final_state_retry_locked()
        _schedule_tab_expiry_check_locked()
        count = len(_open_tabs)
    return {"open_tabs": count}



def api_tabs_heartbeat(body: app_contracts.TabRegisterIn):
    """只刷新已注册标签页；迟到的关闭前心跳不得把标签页复活。"""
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
    """页面关闭时注销；先保存 v2 脏实体，再在最后一个页面关闭后停止服务。"""
    # 超过浏览器 sendBeacon/fetch keepalive 限额时，页面只能留下本机镜像并
    # 发送轻量注销。此时保持服务运行，避免把尚未同步的修改误当成已保存。
    state_saved = not body.state_omitted
    retry_bundle = None
    if isinstance(body.state, dict) and body.state:
        try:
            saved = app_state.save_final_bundle(body.state, allow_partial_conflicts=True)
            if saved["conflicts"]:
                logger.warning("关闭页面时忽略冲突实体：%s", ", ".join(saved["conflicts"]))
                state_saved = False
                if not body.state_omitted:
                    retry_bundle = body.state
        except Exception:
            state_saved = False
            logger.exception("关闭页面前保存行程失败")
            if not body.state_omitted:
                retry_bundle = body.state
    with _tabs_lock:
        _open_tabs.pop(body.tab_id, None)
        if body.tab_id in _recovered_closures:
            # 旧页的关闭通知可能在草稿恢复成功之后才到达。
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
                logger.info("关闭页面最终状态尚未落盘，将在短延迟后重试一次。")
                _schedule_final_state_retry_locked(retry_bundle, body.tab_id)
        else:
            _cancel_shutdown_timer()
            _cancel_final_state_retry_locked()
    if not state_saved:
        raise app_contracts.StateSaveError(
            "关闭前状态未能完整传输，服务将保持运行以避免数据丢失"
        )
    return {"open_tabs": count}


def configure(*, auto_shutdown: bool, grace: float) -> None:
    """由启动入口设置生命周期选项。"""
    global AUTO_SHUTDOWN_ENABLED, SHUTDOWN_GRACE_SECONDS
    AUTO_SHUTDOWN_ENABLED = auto_shutdown
    SHUTDOWN_GRACE_SECONDS = max(0.0, grace)

def settings() -> dict:
    return {"enabled": AUTO_SHUTDOWN_ENABLED, "grace": SHUTDOWN_GRACE_SECONDS}
