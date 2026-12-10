"""Persist task lifecycle metadata in the existing application database."""

import sqlite3
import time
from contextlib import closing


class TaskHistory:
    def __init__(self, database):
        self.database = database
        with closing(self.connect()) as db, db:
            db.execute("""
                CREATE TABLE IF NOT EXISTS issue_task_history (
                    id INTEGER PRIMARY KEY,
                    name TEXT NOT NULL,
                    priority INTEGER NOT NULL,
                    state TEXT NOT NULL,
                    queued_at REAL NOT NULL,
                    started_at REAL,
                    finished_at REAL
                )
            """)

    def connect(self):
        db = sqlite3.connect(self.database, timeout=1)
        db.row_factory = sqlite3.Row
        return db

    def interrupt_unfinished(self):
        with closing(self.connect()) as db, db:
            db.execute("""
                UPDATE issue_task_history SET state='interrupted', finished_at=?
                WHERE state IN ('queued', 'running', 'confirming')
            """, (time.time(),))

    def submit(self, name, priority):
        with closing(self.connect()) as db, db:
            return db.execute("""
                INSERT INTO issue_task_history(name, priority, state, queued_at) VALUES (?, ?, 'queued', ?)
            """, (name, priority, time.time())).lastrowid

    def transition(self, task_id, state):
        with closing(self.connect()) as db, db:
            now = time.time()
            if state == "running":
                db.execute(
                    "UPDATE issue_task_history SET state=?, started_at=? WHERE id=?",
                    (state, now, task_id),
                )
            elif state == "confirming":
                db.execute("UPDATE issue_task_history SET state=? WHERE id=?", (state, task_id))
            else:
                db.execute(
                    "UPDATE issue_task_history SET state=?, finished_at=? WHERE id=?",
                    (state, now, task_id),
                )

    def page(self, page, page_size):
        with closing(self.connect()) as db:
            db.execute("BEGIN")
            total = db.execute("SELECT COUNT(*) FROM issue_task_history").fetchone()[0]
            pages = max(1, (total + page_size - 1) // page_size)
            page = min(page, pages)
            items = db.execute("""
                SELECT name, priority, state, queued_at, started_at, finished_at
                FROM issue_task_history ORDER BY id DESC LIMIT ? OFFSET ?
            """, (page_size, (page - 1) * page_size)).fetchall()
            return {"items": [dict(item) for item in items], "total": total, "page": page, "pages": pages}
