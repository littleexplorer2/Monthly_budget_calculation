"""HTTP 边界、错误映射和静态服务装配。"""

from __future__ import annotations

from contextlib import asynccontextmanager
import logging
from urllib.parse import urlsplit

from fastapi import FastAPI, Query
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from fastapi.staticfiles import StaticFiles
from starlette.middleware.trustedhost import TrustedHostMiddleware

from application import (
    budget as app_budget, config as app_config, contracts as app_contracts, defaults as app_defaults,
    lifecycle as app_lifecycle, metadata as app_metadata, rates as app_rates,
    repository as app_repository, state as app_state,
)

logger = logging.getLogger("budget-web")


@asynccontextmanager
async def _lifespan(application):
    migration = app_state.migrate_v1_to_v2()
    if (ready := getattr(application.state, "on_ready", None)) is not None:
        ready(migration)
    try:
        yield
    finally:
        app_state.create_backup(reason="server-process-stopped")


app = FastAPI(lifespan=_lifespan, title="多币种旅行预算计算器", docs_url=None, redoc_url=None, openapi_url=None)
app.add_middleware(TrustedHostMiddleware, allowed_hosts=[f"[{h}]" if ":" in h else h for h in app_config.LOOPBACK_HOSTS])


def _same_local_origin(origin: str, request) -> bool:
    try:
        p = urlsplit(origin)
        d_port = {"http": 80, "https": 443}.get(request.url.scheme)
        req_p = d_port if request.url.port is None else request.url.port
        org_p = d_port if p.port is None else p.port
    except (TypeError, ValueError):
        return False
    return (p.scheme in ("http", "https") and p.scheme == request.url.scheme
            and p.hostname in app_config.LOOPBACK_HOSTS and p.hostname == request.url.hostname
            and org_p == req_p and not (p.username or p.password or p.path or p.query or p.fragment))


@app.middleware("http")
async def _guard_local_write_origin(request, call_next):
    if request.method in {"POST", "PUT", "PATCH", "DELETE"} and (origin := request.headers.get("origin")) and not _same_local_origin(origin, request):
        return JSONResponse(status_code=403, content={"error": {"code": "ORIGIN_REJECTED", "message": "拒绝非本机同源写请求"}})
    return await call_next(request)


@app.middleware("http")
async def _no_cache_web_assets(request, call_next):
    response = await call_next(request)
    if not request.url.path.startswith("/api"):
        response.headers["Cache-Control"] = "no-store, max-age=0"
        response.headers["Pragma"] = "no-cache"
    return response


def _err(exc_cls, status: int, code: str, prefix: str = ""):
    async def _handler(request, exc):
        return JSONResponse(status_code=status, content={"error": {"code": code, "message": f"{prefix}{exc}"}})
    app.add_exception_handler(exc_cls, _handler)
    return _handler


_value_error_handler = _err(ValueError, 400, "BAD_REQUEST")
_rate_fetch_error_handler = _err(app_contracts.RateFetchError, 502, "RATE_FETCH_FAILED", "汇率数据获取失败：")
_repository_upload_error_handler = _err(app_contracts.RepositoryUploadError, 409, "DATA_UPLOAD_FAILED")
_state_conflict_error_handler = _err(app_contracts.StateConflictError, 409, "STATE_CONFLICT")
_state_save_error_handler = _err(app_contracts.StateSaveError, 500, "STATE_SAVE_FAILED")
_not_found_error_handler = _err(app_contracts.ResourceNotFoundError, 404, "NOT_FOUND")
_defaults_conflict_error_handler = _err(app_defaults.DefaultsRevisionConflict, 409, "DEFAULTS_CONFLICT")


@app.exception_handler(RequestValidationError)
async def _validation_error_handler(request, exc: RequestValidationError):
    return JSONResponse(status_code=422, content={"error": {"code": "VALIDATION_ERROR", "message": "请求参数校验失败", "detail": exc.errors()}})


@app.exception_handler(Exception)
async def _unhandled_error_handler(request, exc: Exception):
    logger.exception("未处理异常：%s %s", request.method, request.url.path)
    return JSONResponse(status_code=500, content={"error": {"code": "INTERNAL_ERROR", "message": "服务器内部错误，请查看服务端日志"}})


def api_health(): return {"status": "ok"}

def _annual_rates(year: int, currencies: str | None = Query(default=None), refresh: bool = Query(default=False)):
    return app_rates.annual_rates(year, currencies, refresh)

def _asset_rates(currencies: str | None = Query(default="HKD,USD"), refresh: bool = Query(default=False)):
    return app_rates.asset_rates(currencies, refresh)

for _method, _path, _fn in (
    ("GET", "/api/health", api_health),
    ("POST", "/api/tabs/register", app_lifecycle.tabs_register),
    ("POST", "/api/tabs/heartbeat", app_lifecycle.tabs_heartbeat),
    ("POST", "/api/tabs/unregister", app_lifecycle.tabs_unregister),
    ("GET", "/api/network-check", app_rates.network_check),
    ("GET", "/api/data/rates", app_rates.data_rates_list),
    ("POST", "/api/data/rates/delete", app_rates.data_rates_delete),
    ("POST", "/api/data/upload", app_repository.data_upload),
    ("GET", "/api/months", app_state.get_months),
    ("GET", "/api/months/{month}", app_state.get_month),
    ("POST", "/api/months/{month}/ensure", app_state.ensure_month),
    ("PUT", "/api/months/{month}", app_state.put_month),
    ("POST", "/api/months/{month}/subscriptions/reset", app_state.reset_month_subscriptions),
    ("DELETE", "/api/months/{month}", app_state.delete_month),
    ("POST", "/api/months/{month}/calculate", app_budget.calculate_stored_month),
    ("GET", "/api/global", app_state.get_global),
    ("PUT", "/api/global", app_state.put_global),
    ("PUT", "/api/global/selection", app_state.put_selection),
    ("POST", "/api/state/clear", app_state.clear_all),
    ("GET", "/api/backups", app_state.list_backups),
    ("POST", "/api/backups/restore", app_state.restore_backup),
    ("GET", "/api/meta", app_metadata.meta),
    ("POST", "/api/defaults", app_metadata.save_defaults),
    ("POST", "/api/defaults/reset", app_metadata.reset_defaults),
    ("GET", "/api/annual-rates", _annual_rates),
    ("GET", "/api/asset-rates", _asset_rates),
    ("POST", "/api/annual-budget", app_budget.annual_budget),
):
    app.add_api_route(_path, _fn, methods=[_method])

app.mount("/", StaticFiles(directory=app_config.WEB_DIR, html=True), name="web")
