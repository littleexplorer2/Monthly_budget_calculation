"""请求模型、应用错误与日期边界。"""

from __future__ import annotations

import calendar
import datetime as dt
from typing import Literal

from pydantic import BaseModel, Field, StrictBool


class RateFetchError(Exception):
    """汇率拉取失败（网络/数据源问题），映射为 502。"""


class RepositoryUploadError(Exception):
    """数据提交或推送失败，向页面返回可操作的错误提示。"""


class StateConflictError(Exception):
    """另一个标签页已修改同一状态键；拒绝用旧基线覆盖。"""


class StateSaveError(Exception):
    """标签页关闭前的最终状态没有可靠保存，服务必须保持运行。"""


class ResourceNotFoundError(Exception):
    """请求的独立用户实体不存在，映射为 404。"""


SUBSCRIPTION_REGIONS = ("Mainland", "Overseas")


def _normalize_subscription_applies_to(item: dict, path: str) -> dict[str, bool]:
    if "appliesTo" not in item:
        return {r: True for r in SUBSCRIPTION_REGIONS}
    raw = item["appliesTo"]
    if not isinstance(raw, dict) or set(raw) != set(SUBSCRIPTION_REGIONS):
        raise ValueError(f"{path} 必须同时包含 Mainland 和 Overseas")
    out = {}
    for region in SUBSCRIPTION_REGIONS:
        val = raw.get(region)
        if not isinstance(val, bool):
            raise ValueError(f"{path}.{region} 必须是布尔值")
        out[region] = val
    if not any(out.values()):
        raise ValueError(f"{path} 至少选择一个预算区域")
    return out


def _month_bounds(year: int, month: int) -> tuple[str, str]:
    last_day = calendar.monthrange(year, month)[1]
    return f"{year:04d}-{month:02d}-01", f"{year:04d}-{month:02d}-{last_day:02d}"


def _validate_supported_year(year: int) -> None:
    if not (2000 <= year <= 2100):
        raise ValueError(f"年份超出支持范围：{year}（支持 2000-2100）")


def _validate_year_month(year: int, month: int) -> None:
    _validate_supported_year(year)
    if not (1 <= month <= 12):
        raise ValueError(f"月份无效：{month}（应为 1-12）")
    today = dt.date.today()
    if (year, month) > (today.year, today.month):
        raise ValueError(f"{year}年{month}月是未来月份，尚无汇率数据，请选择当月或历史月份")


def _parse_ymd(text: str, location: str) -> dt.date:
    try:
        return dt.date.fromisoformat(text.strip())
    except (ValueError, AttributeError):
        raise ValueError(f"地点 {location} 的日期格式无效：{text!r}（应为 YYYY-MM-DD）")


def _annual_bounds(year: int) -> tuple[str, str]:
    today = dt.date.today()
    if year > today.year:
        raise ValueError(f"{year}年是未来年份，尚无可用的收盘汇率")
    if year < 2000:
        raise ValueError(f"年份超出支持范围：{year}（支持 2000-{today.year}）")
    end = today - dt.timedelta(days=1) if year == today.year else dt.date(year, 12, 31)
    if end.year < year:
        raise ValueError(f"{year}年尚无已完成自然日，暂不能计算实际收盘均值")
    return f"{year:04d}-01-01", end.isoformat()


def _trailing_year_bounds(today: dt.date | None = None) -> tuple[str, str]:
    end = (today or dt.date.today()) - dt.timedelta(days=1)
    return (end - dt.timedelta(days=364)).isoformat(), end.isoformat()


class RangeIn(BaseModel):
    start: str
    end: str


class ItineraryEntryIn(BaseModel):
    location: str
    ranges: list[RangeIn] = Field(default_factory=list)


class CalculateRequest(BaseModel):
    year: int = Field(ge=2000, le=2100)
    month: int = Field(ge=1, le=12)
    region: Literal["Mainland", "Overseas"]
    itinerary: list[ItineraryEntryIn] = Field(min_length=1)
    standards_override: dict | None = None
    include_travel: bool = False
    travel_locations: list[str] | None = None


class AnnualBudgetRequest(BaseModel):
    year: int = Field(ge=2000, le=2100)
    amounts: dict = Field(default_factory=dict)


class DefaultsPayload(BaseModel):
    base_revision: str = Field(min_length=64, max_length=64)
    variable: dict
    fixed: dict
    extra: dict = Field(default_factory=dict)
    travel: dict = Field(default_factory=dict)
    subscriptions: list[dict] = Field(default_factory=list)
    location_names: dict[str, str] = Field(default_factory=dict)
    currency_names: dict[str, str] = Field(default_factory=dict)


class DefaultsResetIn(BaseModel):
    base_revision: str = Field(min_length=64, max_length=64)


class DataUploadRequest(BaseModel):
    user_confirmed: StrictBool


class BackupRestoreIn(BaseModel):
    backup_id: str = Field(min_length=1, max_length=200)
    base_token: str = Field(min_length=64, max_length=64)
    user_confirmed: StrictBool


class TabRegisterIn(BaseModel):
    tab_id: str = Field(min_length=1, max_length=64)
    state: dict | None = None
    recovered_tab_id: str | None = Field(default=None, min_length=1, max_length=64)
    state_omitted: bool = False


class MonthStateWriteIn(BaseModel):
    base_revision: int = Field(ge=0)
    data: dict = Field(default_factory=dict)


class MonthEnsureIn(BaseModel):
    defaults_revision: str | None = Field(default=None, min_length=64, max_length=64)


class MonthSubscriptionsResetIn(BaseModel):
    base_revision: int = Field(ge=1, strict=True)


class MonthDeleteIn(BaseModel):
    base_revision: int = Field(ge=1)


class GlobalStateWriteIn(BaseModel):
    base_revision: int = Field(ge=0)
    data: dict = Field(default_factory=dict)


class MonthSelectionIn(BaseModel):
    month: str | None = None


class StoredMonthCalculateIn(BaseModel):
    base_revision: int = Field(ge=1)


class StateClearIn(BaseModel):
    user_confirmed: StrictBool = False
    global_revision: int = Field(ge=0)
    month_revisions: dict[str, int] = Field(default_factory=dict)


class MonthListIn(BaseModel):
    months: list[str] = Field(default_factory=list)
