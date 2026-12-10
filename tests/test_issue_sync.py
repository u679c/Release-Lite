import tempfile
import time
import unittest
from concurrent.futures import Future
from pathlib import Path
from unittest.mock import Mock

from flask import Flask

from issue_management import blueprint

from issue_management.cache import PARTITIONS, empty_snapshot, load_snapshot, with_bug_associations
from issue_management.preferences import PreferenceStore
from issue_management.scheduled_fixes import ScheduledBugFixes
from issue_management.service import IssueService, SyncError, parse_date_range
from issue_management.storage import write_json
from issue_management.task_scheduler import BUSINESS


class InlineQueue:
    def __init__(self):
        self.pending = []

    def submit(self, priority, name, action):
        future = Future()
        self.pending.append((priority, action, future))
        return future

    def drain(self):
        while self.pending:
            index = min(range(len(self.pending)), key=lambda index: self.pending[index][0])
            _, action, future = self.pending.pop(index)
            try:
                future.set_result(action())
            except Exception as exc:
                future.set_exception(exc)


class IssueSyncTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.store = PreferenceStore(directory.name)
        self.service = IssueService(directory.name)
        self.service.preferences = self.store
        self.service.operation_guard = object()
        self.service.scheduler = InlineQueue()

    def test_auto_sync_switch_is_shared_and_migrates_existing_choice(self):
        write_json(Path(self.store.directory) / "preferences.json", {
            "requirements": {"auto_sync": True}, "bugs": {"auto_sync": False},
        })
        self.assertTrue(self.store.access("bugs")["auto_sync"])
        self.store.access("bugs", {"auto_sync": False}, patch=True)
        self.store.access("requirements", {"filters": {"q": "saved"}})
        self.assertFalse(self.store.access("overview")["auto_sync"])
        self.assertEqual(self.store.access("requirements")["filters"]["q"], "saved")
        status = self.service.query("bugs", {
            "created_from": "2000-01-01", "created_to": "2000-02-01",
        }, 1, status_only=True)["sync"]
        self.assertTrue(status["outside_sync_range"])

    def test_round_deduplicates_and_keeps_latest_range_with_business_priority(self):
        service = self.service
        executed = []
        published_bug_ranges = []

        def notify_bugs(revision, sync_id, automatic):
            self.assertEqual(revision, service.snapshot_version())
            published_bug_ranges.append(service.snapshot["table_sync"]["bugs"]["date_range"])

        service.on_bug_snapshot_changed = notify_bugs

        def read(partition, date_range):
            executed.append((partition, date_range))
            if len(executed) == 1:
                service._enqueue(BUSINESS, "business", lambda: executed.append(("business", None)))
                self.store.auto_sync_configuration({"range_months": 3})
                service.start_sync()
                self.store.auto_sync_configuration({"range_months": 4})
                service.start_sync()
            metadata = {"date_range": date_range} if partition in ("bugs", "requirements") else {}
            changes = {partition: []} if partition in ("bugs", "requirements") else {}
            if partition == "requirements":
                changes["requirement_context"] = []
            return changes, metadata

        service._read_partition = read
        current = service.start_sync()
        self.assertEqual(current, service.start_sync(automatic=True))
        service.scheduler.drain()
        self.assertEqual([partition for partition, _ in executed],
                         ["requirements", "business", *PARTITIONS[1:], *PARTITIONS])
        self.assertEqual(service.snapshot["table_sync"]["bugs"]["date_range"], parse_date_range({}, 4))
        self.assertEqual(published_bug_ranges, [parse_date_range({}, 2), parse_date_range({}, 4)])
        self.assertFalse(service.syncing)

    def test_failed_partition_keeps_previous_rows(self):
        service = self.service
        date_range = parse_date_range({})
        service.on_bug_snapshot_changed = Mock()
        service.snapshot["bugs"] = [{"id": "recOld"}]
        service.snapshot["table_sync"]["bugs"] = {"date_range": date_range, "timestamp": 1}

        def read(partition, _):
            if partition == "bugs":
                raise SyncError("读取超时")
            return {}, {}

        service._read_partition = read
        service.start_sync()
        service.scheduler.drain()
        self.assertEqual(service.snapshot["bugs"], [{"id": "recOld"}])
        self.assertEqual(service.snapshot["table_sync"]["bugs"]["timestamp"], 1)
        self.assertEqual(service.snapshot["table_sync"]["bugs"]["error"], "读取超时")
        self.assertIn("release_calendar", service.snapshot["table_sync"])
        self.assertIn("同步部分失败", service.sync_error)
        service.on_bug_snapshot_changed.assert_not_called()

    def test_migration_keeps_one_version_and_associations_resolve_at_query_time(self):
        saved = {
            "schema": 8, "requirements": [], "requirement_context": [],
            "bugs": [{"id": "recOld", "project": ["Legacy"]}],
            "table_sync": {"bugs": {"timestamp": 1, "date_range": parse_date_range({})}},
            "automatic": {
                "bugs": [{"id": "recNew", "project": ["Legacy Name"]}],
                "table_sync": {"bugs": {"timestamp": 2, "date_range": parse_date_range({})}},
            },
        }
        migrated = load_snapshot(saved)
        self.assertNotIn("automatic", migrated)
        self.assertEqual(migrated["bugs"], saved["automatic"]["bugs"])
        snapshot = empty_snapshot()
        snapshot.update(bugs=[{"id": "recNew", "project_ids": ["recProject"], "version_ids": ["recMissing"]}])
        snapshot["projects"] = {"recProject": "Renamed"}
        bug = with_bug_associations(snapshot)["bugs"][0]
        self.assertEqual(bug["project"], ["Renamed"])
        self.assertEqual(bug["version"], ["未解析关联（recMissing）"])

    def test_confirmations_batch_two_edits_and_do_not_replay_uncertain_write(self):
        service = self.service
        service.snapshot["bugs"] = [{"id": record_id, "status": "待处理"} for record_id in ("recA", "recB")]
        remote = {"recA": "待处理", "recB": "待处理"}
        confirmations = []
        writes = []

        def read(kind, ids, directory, prefix):
            return {record_id: remote[record_id] for record_id in ids}

        def confirm(kind, directory, date_range, *, record_ids, artifact_prefix):
            confirmations.append(record_ids)
            return [{"id": record_id, "status": remote[record_id]} for record_id in record_ids]

        def write(kind, updates, directory):
            writes.extend(updates)
            for record_id in updates:
                remote[record_id] = "已修复"
            if "recA" in updates:
                raise SyncError("连接中断", uncertain=True)

        service._read_statuses = read
        service._read_table = confirm
        service._batch_update_records = write
        results = []
        for record_id in ("recA", "recB"):
            _, result = service.submit_business(
                "edit", service.prepare_bug_status_update(
                    [{"id": record_id, "expected_status": "待处理"}], "已修复", single_id=record_id,
                )
            )
            results.append(result)
        service.scheduler.drain()
        self.assertEqual(writes, ["recA", "recB"])
        self.assertEqual(confirmations, [["recA", "recB"]])
        self.assertTrue(all(result.result()["status"] == "已修复" for result in results))
        self.assertEqual([row["status"] for row in service.snapshot["bugs"]], ["已修复", "已修复"])

    def test_pin_searches_all_matching_pages_and_incomplete_cache_only_returns_status(self):
        service = self.service
        date_range = parse_date_range({})
        service.snapshot["table_sync"]["bugs"] = {"date_range": date_range}
        service.snapshot["bugs"] = [
            service._normalize("bugs", {
                "id": f"rec{index:02}", "status": "处理中", "created_at": date_range["created_to"],
            })
            for index in range(40)
        ]
        filters = {**date_range, "active_bug": "rec00", "bug_stage": "pending"}
        result = service.query("bugs", filters, 1)
        self.assertEqual(result["page"], 2)
        self.assertTrue(any(bug["id"] == "rec00" for bug in result["items"]))
        self.assertEqual(service.query("bugs", {**filters, "bug_stage": "fixed"}, 1)["items"], [])
        incomplete = service.query("bugs", {**filters, "created_from": "2000-01-01"}, 1)
        self.assertFalse(incomplete["sync"]["ready"])
        self.assertNotIn("items", incomplete)

    def test_manual_sync_records_user_operation_but_auto_sync_does_not(self):
        app = Flask(__name__)
        app.extensions["issue_management"] = self.service
        audit = Mock()
        app.extensions["audit_user_operation"] = audit
        app.register_blueprint(blueprint)
        self.service.start_sync(automatic=True)
        audit.assert_not_called()
        response = app.test_client().post("/api/issues/sync")
        self.assertEqual(response.status_code, 200)
        audit.assert_called_once_with(None, "手动同步需求与 Bug", "")

    def test_bug_completion_only_notifies_new_matching_bugs(self):
        service = self.service
        initial_range = parse_date_range({})
        next_range = {**initial_range, "created_from": "2000-01-01"}
        service.snapshot["table_sync"]["bugs"] = {"date_range": initial_range}
        rows = [
            service._normalize("bugs", {
                "id": record_id, "title": record_id, "created_at": created, "status": status,
            })
            for record_id, created, status in (
                ("recOld", initial_range["created_to"], "处理中"),
                ("recNew", initial_range["created_to"], "处理中"),
                ("recFixed", initial_range["created_to"], "已修复"),
                ("recBackfill", "2000-01-02", "处理中"),
            )
        ]
        service.snapshot["bugs"] = rows[:1]
        service._commit_partition("bugs", {"bugs": rows}, {
            "date_range": next_range, "sync_id": "automatic", "automatic": True,
        })
        result = service.query("bugs", {**initial_range, "bug_stage": "pending"}, 1, notifications_only=True)
        self.assertEqual([item["id"] for item in result["bug_notifications"]["items"]], ["recNew"])
        result = service.query("bugs", next_range, 1, notifications_only=True)
        self.assertEqual({item["id"] for item in result["bug_notifications"]["items"]}, {"recNew", "recFixed"})
        self.assertEqual(service.bug_sync_status(), {"sync_id": "automatic", "automatic": True})
        service._commit_partition("bugs", {"bugs": rows}, {
            "date_range": next_range, "sync_id": "manual", "automatic": False,
        })
        result = service.query("bugs", next_range, 1, notifications_only=True)
        self.assertEqual(result["bug_notifications"]["items"], [])

    def test_scheduled_recovery_checks_remote_state_without_replaying_write(self):
        service = self.service
        scheduled = ScheduledBugFixes(service)
        service.snapshot["bugs"] = [{"id": "recA", "status": "处理中"}]
        write_json(scheduled.path, {
            "recA": {
                "id": "task", "expected_status": "处理中",
                "state": "confirming", "due_at": time.time() - 1,
            },
        })
        service._read_statuses = Mock(return_value={"recA": "已修复"})
        service._batch_update_records = Mock()
        scheduled._execute_due()
        scheduled._execute_due()
        self.assertEqual(len(service.scheduler.pending), 1)
        service.scheduler.drain()
        service._batch_update_records.assert_not_called()
        self.assertEqual(scheduled.state()["tasks"]["recA"]["state"], "completed")
        self.assertEqual(service.snapshot["bugs"][0]["status"], "已修复")

    def test_api_queues_range_changes_and_rejects_invalid_edits_before_queueing(self):
        app = Flask(__name__)
        app.extensions["issue_management"] = self.service
        app.extensions["issue_preferences"] = self.store
        app.register_blueprint(blueprint)
        client = app.test_client()

        invalid = client.post("/api/issues/bugs/status", json={"records": [], "status": "已修复"})
        self.assertEqual(invalid.status_code, 400)
        self.assertEqual(self.service.scheduler.pending, [])

        changed = client.put("/api/issues/auto-sync-settings", json={"range_months": 4})
        self.assertEqual(changed.status_code, 200)
        self.assertEqual(changed.json["range_months"], 4)
        first = client.post("/api/issues/sync?kind=bugs&created_from=2000-01-01")
        second = client.post("/api/issues/sync?kind=requirements")
        self.assertEqual(first.json["sync_id"], second.json["sync_id"])
        self.assertEqual(self.service.sync_round["months"], 4)
        self.assertEqual(len(self.service.scheduler.pending), 1)

    def test_failed_disk_commit_keeps_visible_cache_and_schedules_refresh(self):
        service = self.service
        service.snapshot["bugs"] = [{"id": "recA", "status": "待处理"}]
        service._publish_snapshot = Mock(side_effect=OSError)
        warning = service._cache_record_fields("bugs", {"recA"}, {"status": "已修复"}, "缓存待刷新")
        self.assertEqual(warning, "缓存待刷新")
        self.assertEqual(service.snapshot["bugs"][0]["status"], "待处理")
        self.assertIn(("bugs", "recA"), service.pending_refresh)


if __name__ == "__main__":
    unittest.main()
