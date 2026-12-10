import sqlite3
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from operation_log import BYTES_PER_MB, OperationLog


class OperationLogTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.log = OperationLog(Path(directory.name))

    def append(self, action, details=""):
        self.log.append(1, action, details, "web", "2026-12-10T12:00:00+08:00")

    def test_limit_keeps_latest_records_and_persists(self):
        self.assertEqual(self.log.usage(), {"limit_mb": 5, "used_bytes": 0})
        self.log.configure(1)
        for action in ("最早", "中间", "最近"):
            self.append(action, "字" * 150_000)
        self.assertLessEqual(self.log.path.stat().st_size, BYTES_PER_MB)
        reopened = OperationLog(self.log.path.parent)
        self.assertEqual(reopened.usage(), {"limit_mb": 1, "used_bytes": self.log.path.stat().st_size})
        self.assertEqual(reopened.page(1, 1)["total"], 2)
        self.assertEqual(reopened.page(2, 1)["items"][0]["action"], "中间")
        self.assertEqual(reopened.page(1, 1, sort="asc")["items"][0]["action"], "中间")

    def test_reducing_limit_preserves_latest_operation(self):
        self.append("第一条")
        self.append("最近一条", "字" * 400_000)
        self.log.configure(1)
        self.assertLessEqual(self.log.path.stat().st_size, BYTES_PER_MB)
        latest = self.log.page(1, 1)["items"][0]
        self.assertEqual(latest["action"], "最近一条")
        self.assertTrue(latest["details"].endswith("…"))

    def test_history_only_lists_user_operations(self):
        from operation_log import encode_line

        def legacy(action, operator, record_id):
            return encode_line({
                "id": record_id, "action": action, "operator": operator, "project_id": 1,
                "details": "", "created_at": "2026-12-10T12:00:00+08:00",
            })

        self.log._write(5, [
            legacy("自动重启失败", "monitor", 1),
            legacy("代码更新成功", "deploy", 2),
            legacy("停止", "web", 3),
        ])
        self.log.append(1, "启动", "", "monitor", "2026-12-10T12:01:00+08:00")
        result = self.log.page(1, 10)
        self.assertEqual(result["total"], 2)
        self.assertEqual([record["action"] for record in result["items"]], ["启动", "停止"])

    def test_migration_keeps_legacy_on_failed_publish_and_preserves_record_ids(self):
        db = sqlite3.connect(":memory:")
        self.addCleanup(db.close)
        db.row_factory = sqlite3.Row
        db.execute("""CREATE TABLE operation_logs(
            id INTEGER, project_id INTEGER, action TEXT, details TEXT, operator TEXT, created_at TEXT
        )""")
        db.execute("INSERT INTO operation_logs VALUES (36, 1, '启动', 'PID 200', 'web', '2026-12-10T12:00:00+08:00')")
        db.commit()
        with patch.object(self.log, "_write", side_effect=OSError):
            with self.assertRaises(OSError):
                self.log.migrate(db)
        self.assertEqual(db.execute("SELECT COUNT(*) FROM operation_logs").fetchone()[0], 1)

        self.log.migrate(db)
        self.log.migrate(db)
        self.append("停止")
        self.assertEqual(db.execute("SELECT COUNT(*) FROM operation_logs").fetchone()[0], 0)
        self.assertEqual([row["id"] for row in self.log.page(1, 10)["items"]], [37, 36])


if __name__ == "__main__":
    unittest.main()
