import json
import os
import re
import select
import sqlite3
import sys
import time
from contextlib import closing
from datetime import datetime


ANSI_ESCAPE = re.compile(r"\x1b\[[0-?]*[ -/]*[@-~]")
TYPESCRIPT_ERROR = re.compile(r"\berror (TS\d{4,5}):\s*(.*)$")
TYPESCRIPT_LOCATION = re.compile(r"^TypeScript error in (.+):$")
LINT_MESSAGE = re.compile(r"^Line (\d+(?::\d+)?):\s*(.+)$")
SOURCE_PATH = re.compile(r"^(?:\./|\.\./|/|[A-Za-z]:[\\/]|src[\\/]).+\.[cm]?[jt]sx?$")
WATCH_RESULT = re.compile(r"\bFound (\d+) errors?\.\s*Watching for file changes\.")
WEBPACK_DIAGNOSTIC = re.compile(r"^(ERROR|WARNING) in\s+(.+)$")
BUILD_RESULTS = {"Compiled with warnings.": "warning", "Failed to compile.": "error"}
RUN_START = re.compile(rb"^--- start \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} ---$", re.MULTILINE)
LOG_TIMESTAMP = re.compile(rb"^\[\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\] ")


def source_location(source):
    return re.sub(r"\((\d+),\s*(\d+)\)$", r":\1:\2", source)


class CompilerDiagnostics:
    def __init__(self):
        self.build = set()
        self.build_typescript = set()
        self.build_level = ""
        self.build_heading = ""
        self.source = ""
        self.pending_location = ""
        self.webpack = set()
        self.webpack_completed = True
        self.typescript = set()
        self.watch = None
        self.raw = {}
        self.raw_item = None
        self.heading_raw = []
        self.pending_raw = ""

    def record(self, target, item, *lines):
        target.add(item)
        self.raw[item] = list(lines)
        self.raw_item = item

    def consume(self, line):
        text = line.strip()
        if not text:
            if self.raw_item:
                raw_lines = self.raw[self.raw_item]
                if raw_lines[-1]:
                    raw_lines.append("")
            return
        if text.startswith(("Compiled successfully", "Compiling")) or text in BUILD_RESULTS:
            self.source = self.pending_location = ""
            self.raw_item = None
            self.build_level = BUILD_RESULTS.get(text, "")
            if text.startswith("Compiling"):
                return
            self.build_heading = text if self.build_level else ""
            self.heading_raw = [line] if self.build_heading else []
            self.build.clear()
            self.build_typescript.clear()
            self.webpack.clear()
            self.webpack_completed = True
            return

        if "Starting compilation in watch mode" in text or "Starting incremental compilation" in text:
            self.watch = set()
            self.pending_location = ""
            self.raw_item = None
            return
        if result := WATCH_RESULT.search(text):
            self.typescript = self.watch or set()
            if not int(result[1]):
                self.typescript.clear()
            elif not self.typescript:
                self.record(self.typescript, ("error", "", result[0]), line)
            self.watch = None
            self.raw_item = None
            return
        if text in {"No issues found.", "No type errors found."}:
            if self.build_typescript or self.build_heading.startswith("TSError:"):
                self.build_heading = ""
            self.build_typescript.clear()
            self.typescript.clear()
            self.pending_location = ""
            self.raw_item = None
            return

        if text.startswith("webpack") and " compiled " in text:
            if " compiled successfully" in text:
                self.build.clear()
                self.build_typescript.clear()
                self.build_heading = ""
                self.webpack.clear()
            self.webpack_completed = True
            self.raw_item = None
            return
        if text.startswith(("Search for the keywords", "To ignore, add")):
            self.build_level = ""
            self.source = self.pending_location = ""
            self.raw_item = None
            return
        if location := TYPESCRIPT_LOCATION.match(text):
            self.pending_location = source_location(location[1])
            self.pending_raw = line
            self.raw_item = None
            return
        target = self.watch if self.watch is not None else self.build_typescript
        if self.pending_location:
            self.record(target, ("error", self.pending_location, text), self.pending_raw, line)
            self.pending_location = ""
        elif match := TYPESCRIPT_ERROR.search(text):
            source = source_location(text[:match.start()].strip(" :-"))
            self.record(target, ("error", source, f"{match[1]}: {match[2]}"), line)
        elif match := WEBPACK_DIAGNOSTIC.match(text):
            if self.webpack_completed:
                self.webpack.clear()
                self.webpack_completed = False
            self.record(self.webpack, (match[1].lower(), "", text), line)
        elif self.build_level and SOURCE_PATH.fullmatch(text):
            self.source = text
            self.raw_item = None
        elif self.build_level and self.source and (match := LINT_MESSAGE.match(text)):
            item = (self.build_level, f"{self.source}:{match[1]}", match[2])
            self.record(self.build, item, self.source, line)
        elif "TSError:" in text and "Unable to compile TypeScript" in text:
            self.build_heading = text
            self.build_level = "error"
            self.heading_raw = [line]
            self.raw_item = None
        elif self.raw_item in self.webpack and not self.webpack_completed:
            self.raw[self.raw_item].append(line)
        elif self.build_level == "error" and text.startswith(("Module not found:", "Syntax error:", "Module build failed")):
            self.record(self.build, ("error", self.source, text), *(part for part in (self.source, line) if part))
        elif self.raw_item and (line[0].isspace() or text.startswith((">", "|", "~")) or re.match(r"^\d+\s", text)):
            self.raw[self.raw_item].append(line)
        else:
            self.raw_item = None

    def current(self):
        items = self.build | self.build_typescript | self.webpack | self.typescript
        if self.build_heading and not items:
            level = BUILD_RESULTS.get(self.build_heading, "error")
            heading = (level, "", self.build_heading)
            items.add(heading)
            self.raw[heading] = self.heading_raw
        retained = items | (self.watch or set())
        self.raw = {item: lines for item, lines in self.raw.items() if item in retained}
        return items


def diagnostic_items(timestamps, raw):
    return [
        {
            "level": level,
            "source": source,
            "message": message,
            "time": timestamps[level, source, message],
            "raw": "\n".join(raw.get((level, source, message), ())).rstrip("\n"),
        }
        for level, source, message in sorted(timestamps)
    ]


class RuntimeDiagnosticSnapshot:
    def __init__(self):
        self.compiler = CompilerDiagnostics()
        self.file_id = None
        self.offset = 0
        self.timestamps = {}
        self.items = []
        self.alert_version = 0

    @staticmethod
    def latest_run_offset(stream, size):
        overlap = b""
        while size:
            length = min(size, 65536)
            size -= length
            stream.seek(size)
            segment = stream.read(length) + overlap
            matches = list(RUN_START.finditer(segment))
            if matches:
                return size + matches[-1].start()
            overlap = segment[:128]
        return 0

    def update(self, path):
        try:
            stream = path.open("rb")
        except OSError:
            return
        with stream:
            stat = os.fstat(stream.fileno())
            file_id = (stat.st_dev, stat.st_ino)
            if self.file_id != file_id or self.offset > stat.st_size:
                self.offset = self.latest_run_offset(stream, stat.st_size)
                self.file_id = file_id
            if self.offset == stat.st_size:
                return
            stream.seek(self.offset)
            while self.offset < stat.st_size:
                line = stream.readline(stat.st_size - self.offset)
                if not line.endswith(b"\n"):
                    break
                self.offset += len(line)
                if RUN_START.fullmatch(line.rstrip(b"\r\n")):
                    self.compiler = CompilerDiagnostics()
                    self.timestamps = {}
                    self.alert_version = 0
                elif timestamp := LOG_TIMESTAMP.match(line):
                    text = line[timestamp.end():].decode("utf-8", errors="replace")
                    for part in ANSI_ESCAPE.sub("", text).splitlines():
                        self.compiler.consume(part)
            current = self.compiler.current()
            if current - self.timestamps.keys():
                self.alert_version = stat.st_mtime_ns // 1000
            timestamp = datetime.fromtimestamp(stat.st_mtime).astimezone().isoformat(timespec="seconds")
            self.timestamps = {item: self.timestamps.get(item, timestamp) for item in current}
            self.items = diagnostic_items(self.timestamps, self.compiler.raw)


def write_runtime(log_path, database=None, project_id=None, run_id=None):
    diagnostics = CompilerDiagnostics()
    published = {}
    published_payload = []
    alert_version = 0

    with open(log_path, "a", encoding="utf-8", buffering=1) as output:
        def publish():
            nonlocal published, published_payload, alert_version
            items = diagnostics.current()
            timestamp = datetime.now().astimezone().isoformat(timespec="seconds")
            current = {item: published.get(item, timestamp) for item in items}
            payload = diagnostic_items(current, diagnostics.raw)
            if payload == published_payload:
                return
            if items - published.keys():
                alert_version = time.time_ns() // 1000
            try:
                with closing(sqlite3.connect(database)) as connection, connection:
                    connection.execute(
                        "UPDATE project_diagnostics SET items=?, item_count=?, alert_version=? WHERE project_id=? AND run_id=?",
                        (json.dumps(payload, ensure_ascii=False), len(payload), alert_version, project_id, run_id),
                    )
                published = current
                published_payload = payload
            except sqlite3.Error as exc:
                output.write(f"Failed to update project diagnostics: {exc}\n")

        def consume(raw):
            line = raw.decode("utf-8", errors="replace")
            output.write(f"[{datetime.now():%Y-%m-%d %H:%M:%S}] {line}")
            if database:
                for part in ANSI_ESCAPE.sub("", line).splitlines():
                    diagnostics.consume(part)

        pending = b""
        dirty = False
        deadline = 0
        while True:
            timeout = max(0, deadline - time.monotonic()) if dirty else None
            ready, _, _ = select.select([sys.stdin], [], [], timeout)
            if not ready or (dirty and time.monotonic() >= deadline):
                publish()
                dirty = False
            if not ready:
                continue
            chunk = os.read(sys.stdin.fileno(), 65536)
            if not chunk:
                if pending:
                    consume(pending)
                if database:
                    publish()
                break
            lines = (pending + chunk).split(b"\n")
            pending = lines.pop()
            for line in lines:
                consume(line + b"\n")
            if database and lines and not dirty:
                dirty = True
                deadline = time.monotonic() + 0.25


if __name__ == "__main__":
    write_runtime(*sys.argv[1:])
