"""Validate and merge budget standards using an explicit snapshot of the defaults."""

import sys
import re

def normalize_defaults_payload(payload: dict, *, default_extra: dict) -> dict:
    """Validate and normalize the complete budget standards snapshot before saving it as the default."""
    if not isinstance(payload, dict):
        raise ValueError("Default budget standards must be an object")

    def _one_currency_amount(holder, path):
        if not isinstance(holder, dict) or len(holder) != 1:
            raise ValueError(f"{path} must be an object with an amount for one currency")
        curr = next(iter(holder))
        if not isinstance(curr, str) or not re.fullmatch(r"[A-Z]{2,6}", curr):
            raise ValueError(f"{path} has invalid currency code {curr}")
        validate_amount(holder[curr], f"{path}.{curr}")
        return {curr: float(holder[curr])}

    variable_in = payload.get("variable")
    if not isinstance(variable_in, dict) or not variable_in:
        raise ValueError("The variable budget must include at least one residence location")
    variable = {}
    for loc, std in variable_in.items():
        loc_key = str(loc).strip()
        if not loc_key:
            raise ValueError("Variable budget location names cannot be empty")
        variable[loc_key] = _one_currency_amount(std, f"variable.{loc_key}")

    fixed_in = payload.get("fixed")
    if not isinstance(fixed_in, dict):
        raise ValueError("The fixed budget must be an object")
    fixed = {}
    for region in ("Mainland", "Overseas"):
        if region not in fixed_in or not isinstance(fixed_in[region], dict) or not fixed_in[region]:
            raise ValueError(f"The fixed budget is missing currency amounts for {region}")
        region_std = {}
        for curr, amount in fixed_in[region].items():
            if not isinstance(curr, str) or not re.fullmatch(r"[A-Z]{2,6}", curr):
                raise ValueError(f"fixed.{region} has invalid currency code {curr}")
            validate_amount(amount, f"fixed.{region}.{curr}")
            region_std[curr] = float(amount)
        fixed[region] = region_std
    extra_in = payload.get("extra") or {}
    if not isinstance(extra_in, dict):
        raise ValueError("The extra budget must be an object")
    unknown_extra = set(extra_in) - {"CNY", "USD", "HKD"}
    if unknown_extra:
        raise ValueError(f"Extra budget contains unknown currencies: {', '.join(sorted(map(str, unknown_extra)))}")
    extra = {}
    for curr in ("CNY", "USD", "HKD"):
        amount = extra_in[curr] if curr in extra_in else default_extra.get(curr, 0)
        validate_amount(amount, f"extra.{curr}")
        extra[curr] = float(amount)

    travel_in = payload.get("travel") or {}
    if not isinstance(travel_in, dict):
        raise ValueError("The travel budget must be an object")
    travel = {}
    for loc, std in travel_in.items():
        loc_key = str(loc).strip()
        if not loc_key:
            raise ValueError("Travel budget location names cannot be empty")
        if not isinstance(std, dict) or len(std) != 1:
            raise ValueError(f"travel.{loc_key} must map one currency to an object with daily and once fields")
        curr = next(iter(std))
        if not isinstance(curr, str) or not re.fullmatch(r"[A-Z]{2,6}", curr):
            raise ValueError(f"travel.{loc_key} has invalid currency code {curr}")
        sub = std[curr]
        if not isinstance(sub, dict) or "daily" not in sub or "once" not in sub:
            raise ValueError(f"travel.{loc_key} must include both daily and once")
        validate_amount(sub["daily"], f"travel.{loc_key}.{curr}.daily")
        validate_amount(sub["once"], f"travel.{loc_key}.{curr}.once")
        travel[loc_key] = {curr: {"daily": float(sub["daily"]), "once": float(sub["once"])}}

    overlap = sorted(set(variable).intersection(travel))
    if overlap:
        raise ValueError(f"Residence and travel locations cannot share an identifier: {', '.join(overlap)}")

    def _name_map(raw, label):
        raw = raw or {}
        if not isinstance(raw, dict):
            raise ValueError(f"{label} must be an object")
        out = {}
        for key, name in raw.items():
            k, n = str(key).strip(), str(name).strip()
            if k and n:
                out[k] = n
        return out

    return {
        "variable": variable,
        "fixed": fixed,
        "extra": extra,
        "travel": travel,
        "location_names": _name_map(payload.get("location_names"), "location_names"),
        "currency_names": _name_map(payload.get("currency_names"), "currency_names"),
    }


def validate_amount(value, path):
    """Require a non-negative finite amount and include its field path in validation errors."""
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise ValueError(f"Budget standard {path} must be a number (received {value!r})")
    if not 0 <= value <= sys.float_info.max:
        raise ValueError(f"Budget standard {path} must be a non-negative finite number (received {value!r})")


def _parse_custom_locations(raw, defaults_snapshot):
    """Validate and normalize the custom locations from Add Budget Standard.

    Accept a list of objects with key, name, category (variable or travel), and currency.
    Return locations keyed by identifier. Raise ValueError for any invalid entry.
    """
    customs = {}
    if not raw:
        return customs
    if not isinstance(raw, list):
        raise ValueError("custom_locations must be a list")
    for item in raw:
        if not isinstance(item, dict):
            raise ValueError("Invalid custom location format")
        key = str(item.get("key", "")).strip()
        name = str(item.get("name", "")).strip()
        category = str(item.get("category", "")).strip()
        currency = str(item.get("currency", "")).strip().upper()
        if not key or not name:
            raise ValueError(f"A custom location is missing a name ({item})")
        if category not in ("variable", "travel"):
            raise ValueError(f"Invalid custom location category {category}. Use variable or travel.")
        if not re.fullmatch(r"[A-Z]{2,6}", currency):
            raise ValueError(f"Invalid currency code {currency}. Use 2 to 6 letters, such as EUR.")
        if key in defaults_snapshot["variable"] or key in defaults_snapshot["travel"]:
            # Skip the custom entry if the location was already saved as a default.
            continue
        if key in customs:
            raise ValueError(f"Duplicate custom location {key}")
        customs[key] = {"name": name, "category": category, "currency": currency}
    return customs


def _build_location_registry(customs, defaults_snapshot):
    """Build the location registry from defaults and custom locations, with a type and currency for each."""
    registry = {}
    for loc, currency_std in defaults_snapshot["variable"].items():
        registry[loc] = {"type": "variable", "currency": next(iter(currency_std))}
    for loc, currency_std in defaults_snapshot["travel"].items():
        registry[loc] = {"type": "travel", "currency": next(iter(currency_std))}
    for key, meta in customs.items():
        registry[key] = {"type": meta["category"], "currency": meta["currency"]}
    return registry


def resolve_standards(overrides=None, *, defaults_snapshot):
    """Apply calculation-specific overrides to the default budget standards.

    Return (variable, fixed, travel, location_registry, extra).
    - Overrides apply to one calculation and leave the input snapshot intact.
    - custom_locations can add travel or residence locations with custom currencies.
      - fixed can add currencies to a region.
    - extra maps CNY, USD, or HKD to amounts counted once per month like fixed costs.
    - Invalid locations, amounts, or currencies raise ValueError, which the API maps to HTTP 400.
    """
    overrides = overrides or {}
    if overrides.get("_snapshot"):
        snapshot = normalize_defaults_payload({
            "variable": overrides.get("variable"),
            "fixed": overrides.get("fixed"),
            "travel": overrides.get("travel"),
            "extra": overrides.get("extra"),
            "location_names": overrides.get("_location_names") or {},
            "currency_names": overrides.get("_currency_names") or {},
        }, default_extra=defaults_snapshot["extra"])
        variable = snapshot["variable"]
        fixed = snapshot["fixed"]
        travel = snapshot["travel"]
        extra = snapshot["extra"]
        registry = {}
        for loc, currency_std in variable.items():
            registry[loc] = {"type": "variable", "currency": next(iter(currency_std))}
        for loc, currency_std in travel.items():
            registry[loc] = {"type": "travel", "currency": next(iter(currency_std))}
        return variable, fixed, travel, registry, extra

    customs = _parse_custom_locations(overrides.get("custom_locations"), defaults_snapshot)
    variable = _merge_variable_standards(overrides.get("variable"), customs, defaults_snapshot)
    fixed = _merge_fixed_standards(overrides.get("fixed"), defaults_snapshot)
    travel = _merge_travel_standards(overrides.get("travel"), customs, defaults_snapshot)
    extra = _merge_extra_standards(overrides.get("extra"), defaults_snapshot)
    registry = _build_location_registry(customs, defaults_snapshot)
    return variable, fixed, travel, registry, extra


def _merge_variable_standards(override, customs, defaults_snapshot):
    if override is None:
        override = {}
    if not isinstance(override, dict):
        raise ValueError("Variable budget overrides must be a dictionary")
    merged = {}
    # Default residence locations.
    for loc, currency_std in defaults_snapshot["variable"].items():
        curr = next(iter(currency_std))
        amount = currency_std[curr]
        if loc in override:
            ov = override[loc]
            if not isinstance(ov, dict) or curr not in ov:
                raise ValueError(f"The variable budget override for '{loc}' is missing the {curr} amount")
            amount = ov[curr]
        validate_amount(amount, f"variable.{loc}.{curr}")
        merged[loc] = {curr: float(amount)}
    # Require the override to specify amounts for custom residence locations.
    for loc, meta in customs.items():
        if meta["category"] != "variable":
            continue
        curr = meta["currency"]
        if loc not in override or not isinstance(override[loc], dict) or curr not in override[loc]:
            raise ValueError(f"The new residence location '{loc}' is missing its daily budget amount")
        validate_amount(override[loc][curr], f"variable.{loc}.{curr}")
        merged[loc] = {curr: float(override[loc][curr])}
    # Report overrides for locations that are absent from both sets of standards.
    for loc in override:
        if loc not in merged:
            raise ValueError(f"Unknown variable budget location {loc}. Add it in the Add Budget Standard dialog.")
    return merged


def _merge_fixed_standards(override, defaults_snapshot):
    if override is None:
        override = {}
    if not isinstance(override, dict):
        raise ValueError("Fixed budget overrides must be a dictionary")
    merged = {}
    for region, currency_std in defaults_snapshot["fixed"].items():
        merged_region = {}
        for curr, amount in currency_std.items():
            if region in override and isinstance(override[region], dict) and curr in override[region]:
                amount = override[region][curr]
            validate_amount(amount, f"fixed.{region}.{curr}")
            merged_region[curr] = float(amount)
        # Custom currencies added to this region.
        if region in override and isinstance(override[region], dict):
            for curr, amount in override[region].items():
                if curr in merged_region:
                    continue
                if not isinstance(curr, str) or not re.fullmatch(r"[A-Z]{2,6}", curr):
                    raise ValueError(f"Invalid fixed budget currency code {curr}. Use 2 to 6 letters.")
                validate_amount(amount, f"fixed.{region}.{curr}")
                merged_region[curr] = float(amount)
        merged[region] = merged_region
    for region in override:
        if region not in merged:
            raise ValueError(f"Unknown fixed budget region {region}")
    return merged


def _merge_extra_standards(override, defaults_snapshot):
    """Merge extra budget overrides for CNY, HKD, and USD."""
    override = override or {}
    if not isinstance(override, dict):
        raise ValueError("Extra budget overrides must be a dictionary")
    merged = {}
    for curr, amount in defaults_snapshot["extra"].items():
        if curr in override:
            amount = override[curr]
        validate_amount(amount, f"extra.{curr}")
        merged[curr] = float(amount)
    for curr in override:
        if curr not in merged:
            raise ValueError(f"Unknown extra budget currency {curr}. Use CNY, HKD, or USD.")
    return merged


def _merge_travel_standards(override, customs, defaults_snapshot):
    if override is None:
        override = {}
    if not isinstance(override, dict):
        raise ValueError("Travel budget overrides must be a dictionary")
    merged = {}
    # Default travel locations.
    for loc, currency_std in defaults_snapshot["travel"].items():
        curr = next(iter(currency_std))
        daily = currency_std[curr]["daily"]
        once = currency_std[curr]["once"]
        if loc in override:
            ov = override[loc]
            if not isinstance(ov, dict) or curr not in ov:
                raise ValueError(f"The travel budget override for '{loc}' is missing the {curr} amount")
            sub = ov[curr]
            if not isinstance(sub, dict) or "daily" not in sub or "once" not in sub:
                raise ValueError(f"The travel budget override for '{loc}' must include both daily and once amounts")
            daily = sub["daily"]
            once = sub["once"]
        validate_amount(daily, f"travel.{loc}.{curr}.daily")
        validate_amount(once, f"travel.{loc}.{curr}.once")
        merged[loc] = {curr: {"daily": float(daily), "once": float(once)}}
    # Custom travel locations.
    for loc, meta in customs.items():
        if meta["category"] != "travel":
            continue
        curr = meta["currency"]
        if loc not in override or not isinstance(override[loc], dict) or curr not in override[loc]:
            raise ValueError(f"The new travel location '{loc}' is missing its budget amounts")
        sub = override[loc][curr]
        if not isinstance(sub, dict) or "daily" not in sub or "once" not in sub:
            raise ValueError(f"The travel budget override for '{loc}' must include both daily and once amounts")
        validate_amount(sub["daily"], f"travel.{loc}.{curr}.daily")
        validate_amount(sub["once"], f"travel.{loc}.{curr}.once")
        merged[loc] = {curr: {"daily": float(sub["daily"]), "once": float(sub["once"])}}
    # Report overrides for locations that are absent from both sets of standards.
    for loc in override:
        if loc not in merged:
            raise ValueError(f"Unknown travel budget location {loc}. Add it in the Add Budget Standard dialog.")
    return merged
