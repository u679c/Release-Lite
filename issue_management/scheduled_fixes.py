"""Durable delayed bug fixes, shared by application processes through a file lock."""

import fcntl
import json
import logging
import threading
import time
import uuid
from contextlib import contextmanager

from .storage import write_json


logger = logging.getLogger(__name__)
ACTIVE_STATES = {"pending", "running", "confirming"}


class ScheduledBugFixes:
    def __init__(self, service):
        self.service = service
        self.directory = service.cache_dir
        self.path = self.directory / "scheduled-bug-fixes.json"
        self.thread = None
        self.enqueued = set()
        self.queue_lock = threading.Lock()

    def start(self):
        self.thread = threading.Thread(
            target=self._run, name="scheduled-bug-fixes", daemon=True
        )
        self.thread.start()

    @contextmanager
    def locked(self, *, wait=False):
        from .service import IssueBusyError

        self.directory.mkdir(parents=True, exist_ok=True)
        with (self.directory / "scheduled-bug-fixes.lock").open("a+") as lock:
            try:
                fcntl.flock(lock, fcntl.LOCK_EX if wait else fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError as exc:
                raise IssueBusyError("状态或定时任务正在更新，请稍后重试") from exc
            try:
                yield
            finally:
                fcntl.flock(lock, fcntl.LOCK_UN)

    def _read(self):
        try:
            tasks = json.loads(self.path.read_text(encoding="utf-8"))
        except FileNotFoundError:
            return {}
        if not isinstance(tasks, dict):
            raise ValueError("定时修复数据读取失败")
        return tasks

    def state(self):
        return {"tasks": self._read(), "server_time": time.time()}

    def schedule(self, record_id, minutes, expected_status):
        from .service import IssueBusyError, TERMINAL, validate_record_id

        validate_record_id(record_id, "Bug ")
        if type(minutes) is not int or not 1 <= minutes <= 10080:
            raise ValueError("请输入 1～10080 的整数分钟数")
        if not isinstance(expected_status, str) or not expected_status:
            raise ValueError("Bug 状态缺失，请刷新后重试")
        with self.locked():
            with self.service.lock:
                row = self.service._cached_records("bugs").get(record_id)
                if row is None:
                    raise ValueError("Bug 不存在，请同步后重试")
                if row["status"] != expected_status:
                    raise IssueBusyError("Bug 状态已变化，请刷新后重试")
                if row["status"] in TERMINAL["bugs"]:
                    raise ValueError("这条 Bug 已结束，无需定时修复")
            tasks = self._read()
            if tasks.get(record_id, {}).get("state") in {"running", "confirming"}:
                raise IssueBusyError("定时修复正在提交，请稍后重试")
            tasks[record_id] = {
                "id": uuid.uuid4().hex,
                "record_id": record_id,
                "expected_status": expected_status,
                "minutes": minutes,
                "due_at": time.time() + minutes * 60,
                "state": "pending",
            }
            write_json(self.path, tasks)
            return {"tasks": tasks, "server_time": time.time()}

    def cancel(self, record_id):
        from .service import validate_record_id

        validate_record_id(record_id, "Bug ")
        with self.locked():
            self.cancel_records([record_id])
            return self.state()

    def cancel_records(self, record_ids, *, expected_ids=None):
        """Called while holding the schedule lock, including after manual updates."""
        tasks = self._read()
        changed = False
        for record_id in record_ids:
            task = tasks.get(record_id)
            if task and task["state"] != "cancelled" and (
                expected_ids is None or task["id"] == expected_ids[record_id]
            ):
                task.update(state="cancelled", finished_at=time.time())
                changed = True
        if changed:
            write_json(self.path, tasks)

    def _execute_due(self):
        from .service import IssueBusyError

        now = time.time()
        for record_id, task in self._read().items():
            if task["state"] not in ACTIVE_STATES or max(task["due_at"], task.get("retry_at", 0)) > now:
                continue
            task_id = task["id"]
            with self.queue_lock:
                if task_id in self.enqueued:
                    continue
                self.enqueued.add(task_id)
            try:
                _, future = self.service.submit_business(
                    "scheduled-bug-fix",
                    lambda record_id=record_id, task_id=task_id: self._execute_task(record_id, task_id),
                )
            except IssueBusyError:
                with self.queue_lock:
                    self.enqueued.discard(task_id)
                return
            future.add_done_callback(
                lambda result, record_id=record_id, task_id=task_id: self._finish_task(record_id, task_id, result)
            )

    def _execute_task(self, record_id, task_id):
        with self.locked():
            tasks = self._read()
            task = tasks.get(record_id)
            if not task or task["id"] != task_id or task["state"] not in ACTIVE_STATES:
                return {"cancelled": True}
            recovering = task["state"] in {"running", "confirming"}
            task["state"] = "running"
            write_json(self.path, tasks)

        def active():
            current = self._read().get(record_id)
            return bool(current and current["id"] == task_id and current["state"] in ACTIVE_STATES)

        def complete(warning):
            return {"warning": warning}

        result = self.service._update_bug_statuses(
            {record_id: task["expected_status"]},
            "已修复", complete, active=active, confirm_only=recovering,
        )
        if hasattr(result, "add_done_callback"):
            with self.locked(wait=True):
                tasks = self._read()
                current = tasks.get(record_id)
                if current and current["id"] == task_id and current["state"] == "running":
                    current["state"] = "confirming"
                    write_json(self.path, tasks)
        return {"cancelled": True} if result is None else result

    def _finish_task(self, record_id, task_id, future):
        from .service import IssueBusyError, SyncError

        try:
            with self.locked(wait=True):
                tasks = self._read()
                task = tasks.get(record_id)
                if not task or task["id"] != task_id or task["state"] not in ACTIVE_STATES:
                    return
                try:
                    result = future.result()
                except IssueBusyError as exc:
                    if str(exc) in ("状态或定时任务正在更新，请稍后重试", "上次状态更新仍待确认，请刷新后重试"):
                        task.update(state="pending", retry_at=time.time() + 5)
                    else:
                        task.update(state="failed", error=str(exc), finished_at=time.time())
                except (ValueError, SyncError, OSError) as exc:
                    if isinstance(exc, SyncError) and exc.uncertain:
                        task.update(state="confirming", retry_at=time.time() + 30)
                    else:
                        task.update(state="failed", error=str(exc), finished_at=time.time())
                else:
                    if result is None or result.get("cancelled"):
                        return
                    task.update(state="completed", warning=result.get("warning", ""), finished_at=time.time())
                write_json(self.path, tasks)
        except (IssueBusyError, OSError):
            logger.warning("Unable to save scheduled bug fix outcome; follow-up will confirm it")
        finally:
            with self.queue_lock:
                self.enqueued.discard(task_id)

    def _run(self):
        from .service import IssueBusyError

        while True:
            try:
                self._execute_due()
            except IssueBusyError:
                pass  # Another process owns the task or a manual status change.
            except Exception:
                logger.exception("Unable to process scheduled bug fixes")
            time.sleep(1)
