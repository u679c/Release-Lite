"""Single-worker priority queue for operations that touch issue data."""

import logging
import sqlite3
import threading
import time
from concurrent.futures import Future

logger = logging.getLogger(__name__)
BUSINESS, CONFIRMATION, SYNC = range(3)


class QueueFull(RuntimeError):
    pass


class TaskScheduler:
    def __init__(self, history=None):
        self.history = history
        self.condition = threading.Condition()
        self.pending = []
        self.thread = threading.Thread(target=self._run, name="issue-tasks", daemon=True)

    def _record(self, method, *args):
        if self.history is not None:
            try:
                return getattr(self.history, method)(*args)
            except sqlite3.Error:
                logger.warning("Unable to save issue task history (%s)", method)
        return None

    def start(self):
        self._record("interrupt_unfinished")
        self.thread.start()

    def submit(self, priority, name, action):
        future = Future()
        with self.condition:
            # Reserve room for the running task to enqueue its continuation.
            limit = 100 if priority != BUSINESS or threading.current_thread() is self.thread else 96
            if len(self.pending) >= limit:
                raise QueueFull("数据处理中，请稍后重试")
            queued = time.monotonic()
            record_id = self._record("submit", name, priority)
            self.pending.append((priority, queued, name, action, future, record_id))
            self.condition.notify()
        return future

    def _run(self):
        while True:
            with self.condition:
                self.condition.wait_for(lambda: self.pending)
                now = time.monotonic()
                position = min(
                    range(len(self.pending)),
                    key=lambda index: (
                        -1 if now - self.pending[index][1] >= 30 else self.pending[index][0],
                        index,
                    ),
                )
                _, queued, name, action, future, record_id = self.pending.pop(position)
            started = time.monotonic()
            if record_id is not None:
                self._record("transition", record_id, "running")
            try:
                value = action()
                if isinstance(value, Future):
                    if record_id is not None:
                        if not value.done():
                            self._record("transition", record_id, "confirming")
                        value.add_done_callback(
                            lambda completed, record_id=record_id: self._finish_record(record_id, completed)
                        )
                elif record_id is not None:
                    self._finish_record(record_id, future=None, value=value)
                future.set_result(value)
            except Exception as exc:
                logger.warning("Issue task %s failed (%s)", name, type(exc).__name__)
                if record_id is not None:
                    self._record("transition", record_id, "failed")
                future.set_exception(exc)
            finally:
                logger.info(
                    "Issue task %s wait=%.2fs execution=%.2fs",
                    name, started - queued, time.monotonic() - started,
                )

    def _finish_record(self, record_id, future, value=None):
        try:
            if future is not None:
                value = future.result()
        except Exception as exc:
            state = "unconfirmed" if getattr(exc, "uncertain", False) else "failed"
        else:
            result = value if isinstance(value, dict) else {}
            state = next(
                (state for state in ("cancelled", "unconfirmed", "warning") if result.get(state)),
                "completed",
            )
        self._record("transition", record_id, state)
