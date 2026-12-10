"""Issue snapshot shape, legacy migration and dynamic Bug associations."""

SCHEMA = 9
ISSUE_TABLES = ("requirements", "bugs")
PARTITIONS = (*ISSUE_TABLES, "projects", "versions", "release_calendar")


def empty_snapshot():
    return {
        "schema": SCHEMA,
        "requirements": [],
        "requirement_context": [],
        "bugs": [],
        "projects": {},
        "versions": {},
        "table_sync": {},
    }


def load_snapshot(saved):
    schema = saved.get("schema")
    if schema == SCHEMA:
        return saved
    if schema not in (7, 8):
        return None
    if schema == 7:
        metadata = {key: saved.get(key) for key in (
            "date_range", "timestamp", "updated_at", "context_complete"
        )}
        saved = {**saved, "table_sync": {kind: metadata for kind in ISSUE_TABLES}}
    migrated = empty_snapshot()
    sources = (saved, saved.get("automatic", {}))
    for kind in ISSUE_TABLES:
        def freshness(source):
            metadata = source.get("table_sync", {}).get(kind, {})
            return bool(metadata.get("date_range")), metadata.get("timestamp") or 0

        source = max(sources, key=freshness)
        migrated[kind] = source.get(kind, [])
        migrated["table_sync"][kind] = dict(source.get("table_sync", {}).get(kind, {}))
        if kind == "requirements":
            migrated["requirement_context"] = source.get("requirement_context", [])
            for key in ("release_requirements", "release_week_start", "release_calendar_schema"):
                migrated[key] = source.get(key)
    return migrated


def with_bug_associations(snapshot):
    def resolve(row, field, partition):
        if field + "_ids" not in row:
            return row.get(field, [])
        names = snapshot[partition]
        return [names.get(record_id) or f"未解析关联（{record_id}）" for record_id in row[field + "_ids"]]

    return {
        **snapshot,
        "bugs": [
            {
                **{key: value for key, value in row.items() if key not in ("project_ids", "version_ids")},
                "project": resolve(row, "project", "projects"),
                "version": resolve(row, "version", "versions"),
            }
            for row in snapshot["bugs"]
        ],
    }
