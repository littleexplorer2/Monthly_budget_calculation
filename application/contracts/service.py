"""请求模型、应用错误与日期边界。"""

from __future__ import annotations

from pydantic import BaseModel, StrictBool
from pydantic import Field
from typing import Literal
import datetime as dt
import pandas as pd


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
    """规范订阅适用区域；旧数据缺失该字段时兼容为两个区域都适用。"""
    if "appliesTo" not in item:
        return {region: True for region in SUBSCRIPTION_REGIONS}
    raw = item["appliesTo"]
    if not isinstance(raw, dict) or set(raw) != set(SUBSCRIPTION_REGIONS):
        raise ValueError(f"{path} 必须同时包含 Mainland 和 Overseas")
    normalized = {}
    for region in SUBSCRIPTION_REGIONS:
        value = raw.get(region)
        if not isinstance(value, bool):
            raise ValueError(f"{path}.{region} 必须是布尔值")
        normalized[region] = value
    if not any(normalized.values()):
        raise ValueError(f"{path} 至少选择一个预算区域")
    return normalized



def _month_bounds(year: int, month: int) -> tuple[str, str]:
    """返回该月首日 / 月末日（含）的 'YYYY-MM-DD' 字符串。"""
    first = pd.Timestamp(year=year, month=month, day=1)
    last = first + pd.offsets.MonthEnd(1)
    return first.strftime("%Y-%m-%d"), last.strftime("%Y-%m-%d")



def _validate_supported_year(year: int) -> None:
    if not (2000 <= year <= 2100):
        raise ValueError(f"年份超出支持范围：{year}（支持 2000-2100）")



def _validate_year_month(year: int, month: int) -> None:
    _validate_supported_year(year)
    if not (1 <= month <= 12):
        raise ValueError(f"月份无效：{month}（应为 1-12）")
    # 未来月份没有历史汇率数据，提前给出清晰提示
    today = dt.date.today()
    if (year, month) > (today.year, today.month):
        raise ValueError(f"{year}年{month}月是未来月份，尚无汇率数据，请选择当月或历史月份")



def _parse_ymd(text: str, location: str) -> dt.date:
    try:
        return dt.date.fromisoformat(text.strip())
    except (ValueError, AttributeError):
        raise ValueError(f"地点 {location} 的日期格式无效：{text!r}（应为 YYYY-MM-DD）")



def _annual_bounds(year: int) -> tuple[str, str]:
    """全年汇率区间：当年截至上一自然日，避免把盘中价冒充 Close。"""
    today = dt.date.today()
    if not (2000 <= year <= today.year):
        if year > today.year:
            raise ValueError(f"{year}年是未来年份，尚无可用的收盘汇率")
        raise ValueError(f"年份超出支持范围：{year}（支持 2000-{today.year}）")
    end = today - dt.timedelta(days=1) if year == today.year else dt.date(year, 12, 31)
    if end.year < year:
        raise ValueError(f"{year}年尚无已完成自然日，暂不能计算实际收盘均值")
    return dt.date(year, 1, 1).isoformat(), end.isoformat()


def _trailing_year_bounds(today: dt.date | None = None) -> tuple[str, str]:
    """最近 365 个已完成自然日；传入值表示当前日期，同样排除当日。"""
    end = (today or dt.date.today()) - dt.timedelta(days=1)
    start = end - dt.timedelta(days=364)
    return start.isoformat(), end.isoformat()



class RangeIn(BaseModel):
    start: str = Field(description="开始日期，YYYY-MM-DD")
    end: str = Field(description="结束日期，YYYY-MM-DD（含当日）")



class ItineraryEntryIn(BaseModel):
    location: str = Field(description="地点 key，如 Shenzhen")
    ranges: list[RangeIn] = Field(default_factory=list, description="该地点的日期区间列表")



class CalculateRequest(BaseModel):
    year: int = Field(ge=2000, le=2100, description="计算年份")
    month: int = Field(ge=1, le=12, description="计算月份")
    region: Literal["Mainland", "Overseas"] = Field(description="主要居住区域")
    itinerary: list[ItineraryEntryIn] = Field(min_length=1, description="行程（按地点索引）")
    standards_override: dict | None = Field(default=None, description="本次计算使用的预算标准覆盖")
    include_travel: bool = Field(default=False, description="是否包含旅居预算")
    travel_locations: list[str] | None = Field(default=None, description="勾选包含旅居时生效的旅居地点列表；null=全部，[]=不包含任何旅居地点")



class AnnualBudgetRequest(BaseModel):
    year: int = Field(ge=2000, le=2100, description="全年预算年份")
    amounts: dict = Field(default_factory=dict, description="各币种全年当地金额")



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
    user_confirmed: StrictBool = Field(
        description="用户已在本次操作中明确确认上传全部权威用户数据",
    )



class BackupRestoreIn(BaseModel):
    backup_id: str = Field(min_length=1, max_length=200)
    base_token: str = Field(min_length=64, max_length=64)
    user_confirmed: StrictBool = Field(
        description="用户已在本次操作中明确确认用所选备份替换当前权威状态",
    )



class TabRegisterIn(BaseModel):
    tab_id: str = Field(min_length=1, max_length=64, description="浏览器页面唯一标识")
    state: dict | None = Field(default=None, description="关闭页面前附带的 v2 脏实体包，先落盘再退出")
    recovered_tab_id: str | None = Field(default=None, min_length=1, max_length=64,
                                         description="原标签页草稿已恢复并确认落盘，解除其退出保护")
    state_omitted: bool = Field(
        default=False,
        description="最终状态超过浏览器 keepalive 限额；服务端不得自动退出",
    )


class MonthStateWriteIn(BaseModel):
    base_revision: int = Field(ge=0)
    data: dict = Field(default_factory=dict)


class MonthEnsureIn(BaseModel):
    defaults_revision: str | None = Field(default=None, min_length=64, max_length=64)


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
    months: list[str] = Field(default_factory=list, description="YYYY-MM 月份列表")
