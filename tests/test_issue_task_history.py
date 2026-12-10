import tempfile
import unittest
from concurrent.futures import Future
from pathlib import Path

from issue_management.cli import SyncError
from issue_management.task_history import TaskHistory
from issue_management.task_scheduler import BUSINESS, SYNC, TaskScheduler


class TaskHistoryTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.database = Path(directory.name) / "history.db"
        self.history = TaskHistory(self.database)

    def test_tracks_queue_confirmation_and_sync_failure(self):
        scheduler = TaskScheduler(self.history)
        scheduler.start()
        remote_result = Future()
        submitted = scheduler.submit(BUSINESS, "bug-status", lambda: remote_result)
        self.assertIs(submitted.result(timeout=2), remote_result)
        confirming = self.history.page(1, 30)["items"][0]
        self.assertEqual(confirming["state"], "confirming")
        self.assertIsNotNone(confirming["started_at"])
        self.assertIsNone(confirming["finished_at"])

        remote_result.set_result({"status": "已修复"})
        self.assertEqual(self.history.page(1, 30)["items"][0]["state"], "completed")

        def fail():
            raise SyncError("模拟读取失败")

        failed = scheduler.submit(SYNC, "sync-bugs", fail)
        with self.assertRaises(SyncError):
            failed.result(timeout=2)
        self.assertEqual(self.history.page(1, 30)["items"][0]["state"], "failed")

    def test_new_instance_can_page_records_and_mark_interrupted_tasks(self):
        for _ in range(31):
            self.history.submit("sync-bugs", SYNC)
        reopened = TaskHistory(self.database)
        second = reopened.page(2, 30)
        self.assertEqual((second["total"], second["pages"], second["page"]), (31, 2, 2))
        self.assertEqual(second["items"][0]["state"], "queued")
        reopened.interrupt_unfinished()
        self.assertEqual(reopened.page(2, 30)["items"][0]["state"], "interrupted")


if __name__ == "__main__":
    unittest.main()
