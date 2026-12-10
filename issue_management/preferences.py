"""Shared, per-page filters and auto-sync settings; date ranges are excluded."""

import fcntl
import json
from contextlib import contextmanager
from pathlib import Path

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
AUTO_SYNC_CHILDREN = ("requirements", "bugs")
AUTO_SYNC_INTERVAL_OPTIONS = (1, 3, 5, 10, 15, 30, 60)
DEFAULT_AUTO_SYNC_INTERVAL_MINUTES = 5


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
    auto_sync = payload.get("auto_sync", False)
    if not isinstance(auto_sync, bool):
        raise ValueError("自动同步设置无效")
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
        "auto_sync": auto_sync,
    }


def auto_sync_settings(saved):
    children = {
        kind: normalize_preferences(saved.get(kind, {}))["auto_sync"] for kind in AUTO_SYNC_CHILDREN
    }
    return {**children, "overview": all(children.values())}


def preference_response(saved, kind):
    settings = auto_sync_settings(saved)
    preferences = normalize_preferences(saved.get(kind, {}))
    preferences["condition_filter"] = normalize_conditions(preferences["condition_filter"], kind=kind)
    return {
        **preferences,
        "auto_sync": settings[kind],
        "auto_sync_interval_minutes": auto_sync_interval_minutes(saved),
        "auto_sync_states": settings,
        "auto_sync_indeterminate": kind == "overview"
        and settings["requirements"] != settings["bugs"],
    }


def auto_sync_interval_minutes(saved):
    interval = saved.get("auto_sync_interval_minutes")
    if type(interval) is int and interval in AUTO_SYNC_INTERVAL_OPTIONS:
        return interval
    return DEFAULT_AUTO_SYNC_INTERVAL_MINUTES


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
        if payload is not None:
            interval = payload.get("interval_minutes") if isinstance(payload, dict) else None
            if type(interval) is not int or interval not in AUTO_SYNC_INTERVAL_OPTIONS:
                raise ValueError("请选择支持的自动同步间隔")
        with self._locked_preferences() as (saved, path):
            if payload is not None:
                saved["auto_sync_interval_minutes"] = interval
                write_json(path, saved, indent=2)
            return {
                "interval_minutes": auto_sync_interval_minutes(saved),
                "interval_options": AUTO_SYNC_INTERVAL_OPTIONS,
            }

    def access(self, kind, payload=None, *, patch=False):
        if patch and (
            not isinstance(payload, dict)
            or set(payload) != {"auto_sync"}
            or not isinstance(payload["auto_sync"], bool)
        ):
            raise ValueError("自动同步设置无效")
        normalized = normalize_preferences(payload) if payload is not None and not patch else None
        with self._locked_preferences() as (saved, path):
            if payload is None:
                return preference_response(saved, kind)
            current = normalize_preferences(saved.get(kind, {}))
            current["auto_sync"] = auto_sync_settings(saved)[kind]
            if patch:
                normalized = {**current, "auto_sync": payload["auto_sync"]}
            elif "auto_sync" not in payload:
                # Filter changes from another tab must not reset the server's Auto setting.
                normalized["auto_sync"] = current["auto_sync"]
            saved[kind] = normalized
            if kind == "overview" and "auto_sync" in payload:
                for child in AUTO_SYNC_CHILDREN:
                    saved[child] = {
                        **normalize_preferences(saved.get(child, {})),
                        "auto_sync": payload["auto_sync"],
                    }
            # The parent is always derived from both children; commit the linkage atomically.
            saved["overview"] = {
                **normalize_preferences(saved.get("overview", {})),
                "auto_sync": auto_sync_settings(saved)["overview"],
            }
            write_json(path, saved, indent=2)
            return preference_response(saved, kind)
