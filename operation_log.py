"""Size-limited operation history stored as UTF-8 JSON Lines."""

import fcntl
import json
import os
from contextlib import contextmanager
from datetime import datetime
from pathlib import Path
from tempfile import NamedTemporaryFile


DEFAULT_LIMIT_MB = 5
BYTES_PER_MB = 1024 * 1024


def encode_line(value):
    return (json.dumps(value, ensure_ascii=False, separators=(",", ":")) + "\n").encode("utf-8")


def fit_record(record, capacity):
    line = encode_line(record)
    if len(line) <= capacity:
        return line

    record = dict(record)
    for field in ("details", "operator"):
        text = record.get(field) or ""
        record[field] = "…"
        if len(encode_line(record)) > capacity:
            continue
        low, high = 0, len(text)
        while low < high:
            length = (low + high + 1) // 2
            record[field] = text[:length] + "…"
            if len(encode_line(record)) <= capacity:
                low = length
            else:
                high = length - 1
        record[field] = text[:low] + "…"
        return encode_line(record)
    raise ValueError("单条操作记录超过文件上限")


def user_operation(record):
    if record.get("source") is not None:
        return record["source"] == "user"
    # Legacy deploy results lack the user/webhook distinction.
    return record.get("operator") not in {"deploy", "monitor", "system", "webhook"}


class OperationLog:
    def __init__(self, directory):
        self.path = Path(directory) / "operation-logs.jsonl"
        self.lock_path = self.path.with_suffix(".lock")

    @contextmanager
    def _locked(self):
        with self.lock_path.open("a+") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            yield

    def _read(self):
        try:
            with self.path.open("rb") as stream:
                header = json.loads(stream.readline())
                return header["limit_mb"], stream.readlines()
        except FileNotFoundError:
            return DEFAULT_LIMIT_MB, []

    def _write(self, limit_mb, lines):
        header = encode_line({"limit_mb": limit_mb})
        remaining = limit_mb * BYTES_PER_MB - len(header)
        if lines and len(lines[-1]) > remaining:
            lines = [fit_record(json.loads(lines[-1]), remaining)]
        first = len(lines)
        for index in range(len(lines) - 1, -1, -1):
            if len(lines[index]) > remaining:
                break
            remaining -= len(lines[index])
            first = index

        temporary = None
        try:
            with NamedTemporaryFile(mode="wb", dir=self.path.parent, delete=False) as stream:
                temporary = Path(stream.name)
                stream.write(header)
                stream.writelines(lines[first:])
                stream.flush()
                os.fsync(stream.fileno())
            os.replace(temporary, self.path)
        finally:
            if temporary is not None:
                temporary.unlink(missing_ok=True)

    def usage(self):
        try:
            with self.path.open("rb") as stream:
                header = json.loads(stream.readline())
                return {
                    "limit_mb": header["limit_mb"],
                    "used_bytes": os.fstat(stream.fileno()).st_size,
                }
        except FileNotFoundError:
            return {"limit_mb": DEFAULT_LIMIT_MB, "used_bytes": 0}

    def configure(self, limit_mb=None):
        if limit_mb is None:
            return self.usage()["limit_mb"]
        if type(limit_mb) is not int or limit_mb < 1:
            raise ValueError("请输入至少 1 MB 的整数")
        with self._locked():
            previous, lines = self._read()
            if limit_mb != previous:
                self._write(limit_mb, lines)
        return limit_mb

    def append(self, project_id, action, details, operator, created_at):
        with self._locked():
            limit_mb, lines = self._read()
            next_id = json.loads(lines[-1])["id"] + 1 if lines else 1
            record = {
                "id": next_id, "project_id": project_id, "action": action,
                "details": details, "operator": operator, "created_at": created_at, "source": "user",
            }
            capacity = limit_mb * BYTES_PER_MB - len(encode_line({"limit_mb": limit_mb}))
            lines.append(fit_record(record, capacity))
            self._write(limit_mb, lines)

    def migrate(self, connection):
        with self._locked(), connection:
            connection.execute("BEGIN IMMEDIATE")
            legacy = connection.execute("SELECT * FROM operation_logs ORDER BY id").fetchall()
            if not legacy:
                return
            limit_mb, lines = self._read()
            records = {row["id"]: dict(row) for row in legacy}
            for line in lines:
                record = json.loads(line)
                records[record["id"]] = record
            capacity = limit_mb * BYTES_PER_MB - len(encode_line({"limit_mb": limit_mb}))
            self._write(limit_mb, [fit_record(records[key], capacity) for key in sorted(records)])
            connection.execute("DELETE FROM operation_logs")

    def page(self, page, page_size, *, sort="desc", by_time=True):
        _, lines = self._read()
        records = [record for record in map(json.loads, lines) if user_operation(record)]
        if by_time:
            records.sort(key=lambda row: (datetime.fromisoformat(row["created_at"]).timestamp(), row["id"]))
        if sort == "desc":
            records.reverse()
        total = len(records)
        pages = max(1, (total + page_size - 1) // page_size)
        page = min(page, pages)
        start = (page - 1) * page_size
        return {"items": records[start:start + page_size], "page": page, "pages": pages, "total": total}
