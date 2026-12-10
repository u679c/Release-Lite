"""Shared, per-page filters and auto-sync settings; date ranges are excluded."""

import fcntl
import json
from contextlib import contextmanager
from datetime import datetime
from pathlib import Path
from zoneinfo import ZoneInfo

from .conditions import normalize_conditions
from .storage import write_json


FILTER_KEYS = (
    "q",
    "project",
    "version",
    "person",
    "status",
    "priority",
    "environment",
    "hierarchy",
    "scope",
    "include_family",
    "version_desc",
    "sort_by",
    "sort_order",
    "date_to_today",
)
AUTO_SYNC_INTERVAL_OPTIONS = (1, 3, 5, 10, 15, 30, 60)
DEFAULT_AUTO_SYNC_INTERVAL_MINUTES = 5
DEFAULT_SYNC_RANGE_MONTHS = 2
SHANGHAI = ZoneInfo("Asia/Shanghai")


def requirement_sort(filters):
    sort_by = filters.get("sort_by") or "version"
    sort_order = filters.get("sort_order") or (
        "desc" if filters.get("version_desc") == "1" else "asc"
    )
    if sort_by not in ("version", "priority"):
        raise ValueError("需求排序方式无效")
    if sort_order not in ("asc", "desc"):
        raise ValueError("需求排列顺序无效")
    return sort_by, sort_order


def normalize_preferences(payload):
    if not isinstance(payload, dict) or not isinstance(payload.get("filters", {}), dict):
        raise ValueError("筛选配置格式不正确")
    filters = {}
    for key in FILTER_KEYS:
        value = payload.get("filters", {}).get(key, "")
        if key == "include_family" and value not in ("", "0", "1"):
            raise ValueError("需求层级显示设置无效")
        if key == "version_desc" and value not in ("", "0", "1"):
            raise ValueError("版本排序设置无效")
        if key == "date_to_today" and value not in ("", "0", "1"):
            raise ValueError("日期更新设置无效")
        if (
            key == "project"
            and isinstance(value, list)
            and all(isinstance(item, str) for item in value)
        ):
            filters[key] = list(dict.fromkeys(item for item in value if item))
        elif isinstance(value, str):
            filters[key] = value
        else:
            raise ValueError("筛选值格式不正确")
    filters["sort_by"], filters["sort_order"] = requirement_sort(filters)
    filters.pop("version_desc", None)
    projects = payload.get("requirement_projects", [])
    if not isinstance(projects, list) or not all(isinstance(item, str) for item in projects):
        raise ValueError("项目选择无效")
    projects = list(dict.fromkeys(item for item in projects if item))
    active = payload.get("active_project", "")
    if not isinstance(active, str):
        raise ValueError("项目显示设置无效")
    condition_filter = payload.get("condition_filter")
    if condition_filter is None:
        # Migrate previously saved single-value filters without losing user choices.
        rules = []
        for key in FILTER_KEYS:
            value = filters.get(key)
            if (
                key in ("q", "include_family", "version_desc", "sort_by", "sort_order", "date_to_today")
                or (key == "project" and projects)
                or not value
            ):
                continue
            rules.append(
                {
                    "field": key,
                    "operator": "includes",
                    "values": value if isinstance(value, list) else [value],
                }
            )
        condition_filter = {"logic": "and", "rules": rules}
    return {
        "filters": filters,
        "condition_filter": normalize_conditions(condition_filter),
        "requirement_projects": projects,
        "active_project": active if active in projects else "",
    }


def max_sync_range_months():
    today = datetime.now(SHANGHAI).date()
    # The sync query uses the day before the start as its exclusive lower bound.
    return (today.year - 2) * 12 + today.month - 1


def sync_configuration(saved, max_months):
    configuration = saved.get("sync") or {}
    # Preserve auto-sync when either page previously enabled it.
    enabled = configuration.get("auto_sync", any(
        saved.get(kind, {}).get("auto_sync") is True for kind in ("requirements", "bugs")
    ))
    interval = configuration.get("interval_minutes", saved.get("auto_sync_interval_minutes"))
    months = configuration.get("range_months")
    return {
        "auto_sync": enabled is True,
        "interval_minutes": interval if type(interval) is int and interval in AUTO_SYNC_INTERVAL_OPTIONS
        else DEFAULT_AUTO_SYNC_INTERVAL_MINUTES,
        "range_months": months if type(months) is int and 1 <= months <= max_months
        else DEFAULT_SYNC_RANGE_MONTHS,
    }


class PreferenceStore:
    def __init__(self, directory):
        self.directory = Path(directory)

    @contextmanager
    def _locked_preferences(self):
        self.directory.mkdir(parents=True, exist_ok=True)
        path = self.directory / "preferences.json"
        with (self.directory / "preferences.lock").open("a+") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            try:
                try:
                    saved = json.loads(path.read_text(encoding="utf-8"))
                except FileNotFoundError:
                    saved = {}
                if not isinstance(saved, dict):
                    raise ValueError("已保存的筛选设置无效")
                yield saved, path
            finally:
                fcntl.flock(lock, fcntl.LOCK_UN)

    def auto_sync_configuration(self, payload=None):
        max_months = max_sync_range_months()
        if payload is not None:
            if not payload or set(payload) - {"interval_minutes", "range_months"}:
                raise ValueError("自动同步设置无效")
            if "interval_minutes" in payload:
                interval = payload["interval_minutes"]
                if type(interval) is not int or interval not in AUTO_SYNC_INTERVAL_OPTIONS:
                    raise ValueError("请选择支持的自动同步间隔")
            if "range_months" in payload:
                months = payload["range_months"]
                if type(months) is not int or not 1 <= months <= max_months:
                    raise ValueError(f"请输入 1～{max_months} 的整数月数")
        with self._locked_preferences() as (saved, path):
            configuration = sync_configuration(saved, max_months)
            range_changed = payload is not None and payload.get(
                "range_months", configuration["range_months"]
            ) != configuration["range_months"]
            if payload is not None:
                configuration.update(payload)
                saved["sync"] = configuration
                write_json(path, saved, indent=2)
            return {
                **configuration,
                "interval_options": AUTO_SYNC_INTERVAL_OPTIONS,
                "max_range_months": max_months,
                "range_changed": range_changed,
            }

    def access(self, kind, payload=None, *, patch=False):
        if patch and (
            set(payload) != {"auto_sync"} or not isinstance(payload["auto_sync"], bool)
        ):
            raise ValueError("自动同步设置无效")
        normalized = normalize_preferences(payload) if payload is not None and not patch else None
        with self._locked_preferences() as (saved, path):
            configuration = sync_configuration(saved, max_sync_range_months())
            if patch:
                configuration["auto_sync"] = payload["auto_sync"]
                saved["sync"] = configuration
                write_json(path, saved, indent=2)
            elif normalized is not None:
                saved["sync"] = configuration
                saved[kind] = normalized
                write_json(path, saved, indent=2)
            preferences = normalize_preferences(saved.get(kind, {}))
            preferences["condition_filter"] = normalize_conditions(preferences["condition_filter"], kind=kind)
            return {**preferences, "auto_sync": configuration["auto_sync"]}
