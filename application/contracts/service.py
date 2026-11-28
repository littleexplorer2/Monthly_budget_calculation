"""Request models, application errors, and date boundaries."""

from __future__ import annotations

from pydantic import BaseModel, StrictBool
from pydantic import Field
from typing import Literal
import datetime as dt
import pandas as pd


class RateFetchError(Exception):
    """Network or data source failure while fetching rates, mapped to HTTP 502."""



class RepositoryUploadError(Exception):
    """Commit or push failure with an actionable message for the Web app."""



class StateConflictError(Exception):
    """A concurrent tab updated the same state key after the caller read its baseline."""


class StateSaveError(Exception):
    """The final state could not be saved reliably, so the server must remain running."""


class ResourceNotFoundError(Exception):
    """The requested user entity does not exist, mapped to HTTP 404."""



SUBSCRIPTION_REGIONS = ("Mainland", "Overseas")



def _normalize_subscription_applies_to(item: dict, path: str) -> dict[str, bool]:
    """Normalize subscription regions. Legacy records without the field apply to both regions."""
    if "appliesTo" not in item:
        return {region: True for region in SUBSCRIPTION_REGIONS}
    raw = item["appliesTo"]
    if not isinstance(raw, dict) or set(raw) != set(SUBSCRIPTION_REGIONS):
        raise ValueError(f"{path} must include both Mainland and Overseas")
    normalized = {}
    for region in SUBSCRIPTION_REGIONS:
        value = raw.get(region)
        if not isinstance(value, bool):
            raise ValueError(f"{path}.{region} must be a Boolean")
        normalized[region] = value
    if not any(normalized.values()):
        raise ValueError(f"{path} must select at least one budget region")
    return normalized



def _month_bounds(year: int, month: int) -> tuple[str, str]:
    """Return the first and last days of the month as YYYY-MM-DD strings."""
    first = pd.Timestamp(year=year, month=month, day=1)
    last = first + pd.offsets.MonthEnd(1)
    return first.strftime("%Y-%m-%d"), last.strftime("%Y-%m-%d")



def _validate_supported_year(year: int) -> None:
    if not (2000 <= year <= 2100):
        raise ValueError(f"Year {year} is outside the supported range (2000 to 2100)")



def _validate_year_month(year: int, month: int) -> None:
    _validate_supported_year(year)
    if not (1 <= month <= 12):
        raise ValueError(f"Invalid month {month}. Use a number from 1 to 12.")
    # Reject future months early because historical rates are unavailable.
    today = dt.date.today()
    if (year, month) > (today.year, today.month):
        raise ValueError(f"{year}-{month:02d} is a future month with no exchange rate data. Choose the current month or an earlier month.")



def _parse_ymd(text: str, location: str) -> dt.date:
    try:
        return dt.date.fromisoformat(text.strip())
    except (ValueError, AttributeError):
        raise ValueError(f"Invalid date {text!r} for location {location}. Use YYYY-MM-DD.")



def _annual_bounds(year: int) -> tuple[str, str]:
    """Return the annual range through the previous calendar day for the current year."""
    today = dt.date.today()
    if not (2000 <= year <= today.year):
        if year > today.year:
            raise ValueError(f"{year} is a future year with no closing rates available")
        raise ValueError(f"Year {year} is outside the supported range (2000 to {today.year})")
    end = today - dt.timedelta(days=1) if year == today.year else dt.date(year, 12, 31)
    if end.year < year:
        raise ValueError(f"{year} has no completed calendar days yet, so the average closing rate is unavailable")
    return dt.date(year, 1, 1).isoformat(), end.isoformat()


def _trailing_year_bounds(today: dt.date | None = None) -> tuple[str, str]:
    """Return the 365 completed calendar days before the supplied current date."""
    end = (today or dt.date.today()) - dt.timedelta(days=1)
    start = end - dt.timedelta(days=364)
    return start.isoformat(), end.isoformat()



class RangeIn(BaseModel):
    start: str = Field(description="Start date in YYYY-MM-DD format")
    end: str = Field(description="End date in YYYY-MM-DD format, inclusive")



class ItineraryEntryIn(BaseModel):
    location: str = Field(description="Location key, such as Shenzhen")
    ranges: list[RangeIn] = Field(default_factory=list, description="Date ranges for this location")



class CalculateRequest(BaseModel):
    year: int = Field(ge=2000, le=2100, description="Budget year")
    month: int = Field(ge=1, le=12, description="Budget month")
    region: Literal["Mainland", "Overseas"] = Field(description="Primary region of residence")
    itinerary: list[ItineraryEntryIn] = Field(min_length=1, description="Itinerary grouped by location")
    standards_override: dict | None = Field(default=None, description="Budget standards overrides for this calculation")
    include_travel: bool = Field(default=False, description="Include the travel budget")
    travel_locations: list[str] | None = Field(default=None, description="Selected travel locations when travel is enabled. Use null for all or [] for none.")



class AnnualBudgetRequest(BaseModel):
    year: int = Field(ge=2000, le=2100, description="Annual budget year")
    amounts: dict = Field(default_factory=dict, description="Annual amounts in their original currencies")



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
        description="The user explicitly confirmed uploading all authoritative user data for this request",
    )



class BackupRestoreIn(BaseModel):
    backup_id: str = Field(min_length=1, max_length=200)
    base_token: str = Field(min_length=64, max_length=64)
    user_confirmed: StrictBool = Field(
        description="The user explicitly confirmed replacing current authoritative state with the selected backup",
    )



class TabRegisterIn(BaseModel):
    tab_id: str = Field(min_length=1, max_length=64, description="Unique browser tab identifier")
    state: dict | None = Field(default=None, description="Pending v2 entity changes to save before the tab closes")
    recovered_tab_id: str | None = Field(default=None, min_length=1, max_length=64,
                                         description="The original tab's draft was restored and saved. Release its shutdown hold.")
    state_omitted: bool = Field(
        default=False,
        description="The final state exceeds the browser keepalive limit. Keep the server running.",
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
    months: list[str] = Field(default_factory=list, description="List of months in YYYY-MM format")
