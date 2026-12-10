import hashlib
import hmac
import json
import os
import pty
import re
import secrets
import shlex
import shutil
import signal
import socket
import sqlite3
import subprocess
import sys
import threading
import time
import uuid
import fcntl
import struct
import termios
from contextlib import closing
from datetime import datetime, timezone
from pathlib import Path

import psutil
from flask import Flask, abort, jsonify, render_template, request
from flask_socketio import SocketIO

from issue_management import init_app as init_issue_management
from operation_log import OperationLog
from project_log_writer import RuntimeDiagnosticSnapshot
from system_metrics import server_ip, system_disk_usage, system_memory_details


BASE_DIR = Path(__file__).resolve().parent
DATA_DIR = BASE_DIR / "data"
LOG_DIR = DATA_DIR / "logs"
DB_PATH = DATA_DIR / "release_lite.db"
DATA_DIR.mkdir(exist_ok=True)
LOG_DIR.mkdir(exist_ok=True)
operation_log = OperationLog(DATA_DIR)
DEFAULT_BROWSE_ROOTS = ("/srv", "/opt", "/var/www", str(Path.home()))

app = Flask(__name__)
app.config["SECRET_KEY"] = os.environ.get("RELEASE_LITE_SECRET", secrets.token_hex(32))
socketio = SocketIO(app, cors_allowed_origins="*", async_mode="threading")
deploy_locks = {}
dependency_locks = {}
deploy_locks_guard = threading.Lock()
terminal_sessions = {}
terminal_sessions_guard = threading.Lock()
runtime_diagnostic_snapshots = {}
runtime_diagnostic_snapshots_guard = threading.Lock()


PROJECTS_SCHEMA = """
CREATE TABLE IF NOT EXISTS {table} (
 id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, root_path TEXT NOT NULL,
 branch TEXT NOT NULL DEFAULT 'main', is_git INTEGER NOT NULL DEFAULT 1, start_command TEXT NOT NULL, stop_command TEXT DEFAULT '',
 pre_deploy_hook TEXT DEFAULT '', post_deploy_hook TEXT DEFAULT '', env_vars TEXT DEFAULT '',
 auto_deploy INTEGER NOT NULL DEFAULT 0, auto_restart INTEGER NOT NULL DEFAULT 0,
 subprojects_enabled INTEGER NOT NULL DEFAULT 0, subprojects TEXT DEFAULT '',
 runtime TEXT NOT NULL DEFAULT 'python', python_executable TEXT DEFAULT 'python3', venv_path TEXT DEFAULT '.venv',
 requirements_file TEXT DEFAULT 'requirements.txt', auto_install_dependencies INTEGER NOT NULL DEFAULT 1, node_version TEXT DEFAULT '', node_dependency_command TEXT DEFAULT '',
 webhook_secret TEXT NOT NULL, git_webhook_secret TEXT DEFAULT '', created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
"""
SCHEMA = PROJECTS_SCHEMA.format(table="projects") + """
CREATE TABLE IF NOT EXISTS requirement_project_bindings (
 requirement_project TEXT PRIMARY KEY, project_id INTEGER NOT NULL, subproject TEXT NOT NULL DEFAULT '',
 FOREIGN KEY(project_id) REFERENCES projects(id)
);
CREATE TABLE IF NOT EXISTS deployments (
 id INTEGER PRIMARY KEY AUTOINCREMENT, project_id INTEGER NOT NULL, action TEXT NOT NULL,
 branch TEXT, revision TEXT, status TEXT NOT NULL, started_at TEXT NOT NULL, finished_at TEXT,
 operator TEXT, message TEXT DEFAULT '', log_path TEXT, FOREIGN KEY(project_id) REFERENCES projects(id)
);
CREATE TABLE IF NOT EXISTS process_state (
 project_id INTEGER PRIMARY KEY, pid INTEGER, started_at TEXT, command TEXT, expected_running INTEGER NOT NULL DEFAULT 0,
 subproject TEXT DEFAULT '',
 updated_at TEXT NOT NULL, FOREIGN KEY(project_id) REFERENCES projects(id)
);
CREATE TABLE IF NOT EXISTS project_diagnostics (
 project_id INTEGER PRIMARY KEY, run_id TEXT NOT NULL, items TEXT NOT NULL DEFAULT '[]',
 item_count INTEGER NOT NULL DEFAULT 0, alert_version INTEGER NOT NULL DEFAULT 0,
 FOREIGN KEY(project_id) REFERENCES projects(id)
);
CREATE TABLE IF NOT EXISTS operation_logs (
 id INTEGER PRIMARY KEY AUTOINCREMENT, project_id INTEGER, action TEXT NOT NULL, operator TEXT,
 details TEXT DEFAULT '', created_at TEXT NOT NULL, FOREIGN KEY(project_id) REFERENCES projects(id)
);
"""


def now():
    return datetime.now(timezone.utc).astimezone().isoformat(timespec="seconds")


def log_now():
    return datetime.now().strftime("%Y-%m-%d %H:%M:%S")


def db():
    conn = sqlite3.connect(DB_PATH)
    conn.row_factory = sqlite3.Row
    return conn


def rows(sql, args=()):
    with closing(db()) as c:
        return [dict(x) for x in c.execute(sql, args).fetchall()]


def one(sql, args=()):
    result = rows(sql, args)
    return result[0] if result else None


def write(sql, args=()):
    with closing(db()) as c:
        cur = c.execute(sql, args)
        c.commit()
        return cur.lastrowid


def audit(project_id, action, details="", operator=None):
    try:
        operation_log.append(
            project_id, action, details, operator or request.headers.get("X-Operator", "web"), now(),
        )
    except (OSError, ValueError):
        app.logger.warning("Unable to write user operation %s", action, exc_info=True)


def project_or_404(project_id):
    p = one("SELECT * FROM projects WHERE id=?", (project_id,))
    if not p:
        abort(404)
    return p


def env_dict(raw):
    result = {}
    for line in (raw or "").splitlines():
        if line.strip() and not line.lstrip().startswith("#") and "=" in line:
            key, value = line.split("=", 1)
            result[key.strip()] = value.strip()
    return result


def project_setting_path(root, configured, default=""):
    value = (configured or default).strip()
    if not value:
        return None
    path = Path(value).expanduser()
    return path.resolve() if path.is_absolute() else (root / path).resolve()


def nvm_dir():
    return Path(os.environ.get("NVM_DIR") or (Path.home() / ".nvm")).expanduser().resolve()


def installed_node_versions():
    versions_path = nvm_dir() / "versions" / "node"
    if not versions_path.is_dir():
        return []
    return sorted(
        (
            item.name
            for item in versions_path.iterdir()
            if item.is_dir() and (item / "bin" / "node").exists()
        ),
        reverse=True,
    )


def node_bin(version):
    if not version:
        return None
    candidates = installed_node_versions()
    wanted = version if version.startswith("v") else "v" + version
    matches = [item for item in candidates if item == wanted or item.startswith(wanted + ".")]
    if not matches:
        raise RuntimeError(f"未找到 NVM 中的 Node.js 版本：{version}")
    return nvm_dir() / "versions" / "node" / matches[0] / "bin"


def apply_runtime_env(project, root, env):
    runtime = project.get("runtime", "python")
    if runtime == "python":
        venv = project_setting_path(root, project.get("venv_path"), ".venv")
        if venv and (venv / "bin").is_dir():
            env["VIRTUAL_ENV"] = str(venv)
            env["PATH"] = str(venv / "bin") + os.pathsep + env.get("PATH", "")
    elif runtime == "node":
        version_bin = node_bin(project.get("node_version"))
        if version_bin:
            env["NVM_DIR"] = str(nvm_dir())
            env["NVM_BIN"] = str(version_bin)
            env["PATH"] = str(version_bin) + os.pathsep + env.get("PATH", "")
    return env


def prepare_python_environment(project, root, env, logfile):
    if project.get("runtime", "python") != "python":
        return env
    venv = project_setting_path(root, project.get("venv_path"), ".venv")
    if not venv:
        return env
    python = project.get("python_executable") or "python3"
    if not (venv / "bin" / "python").exists():
        run_command(
            f"{shlex.quote(python)} -m venv {shlex.quote(str(venv))}",
            root,
            env,
            logfile,
            "创建 Python 虚拟环境",
        )
    env = apply_runtime_env(project, root, env)
    requirements = project_setting_path(root, project.get("requirements_file"), "requirements.txt")
    if project.get("auto_install_dependencies") and requirements and requirements.is_file():
        pip = venv / "bin" / "pip"
        run_command(
            f"{shlex.quote(str(pip))} install -r {shlex.quote(str(requirements))}",
            root,
            env,
            logfile,
            "安装 pip 依赖",
        )
    return env


def safe_project_path(project):
    path = Path(project["root_path"]).expanduser().resolve()
    if not path.is_dir():
        raise RuntimeError(f"项目目录不存在或不可访问：{path}")
    return path


def browse_roots():
    configured = os.environ.get("RELEASE_LITE_BROWSE_ROOTS", "")
    raw_roots = configured.split(os.pathsep) if configured else DEFAULT_BROWSE_ROOTS
    roots = []
    for raw in raw_roots:
        path = Path(raw).expanduser().resolve()
        if path.is_dir() and path not in roots:
            roots.append(path)
    return roots


def allowed_browse_path(path):
    resolved = Path(path).expanduser().resolve()
    if not any(resolved == root or root in resolved.parents for root in browse_roots()):
        raise RuntimeError("无权浏览此目录")
    if not resolved.is_dir():
        raise RuntimeError("目录不存在或不可访问")
    return resolved


def log_file(project_id, deployment_id):
    return LOG_DIR / f"project-{project_id}-deployment-{deployment_id}.log"


def project_log_path(project_id, kind):
    if kind in {"runtime", "dependencies", "errors"}:
        return LOG_DIR / f"project-{project_id}-{kind}.log"
    if kind == "deploy":
        latest = one(
            "SELECT log_path FROM deployments WHERE project_id=? ORDER BY id DESC LIMIT 1",
            (project_id,),
        )
        return (
            Path(latest["log_path"])
            if latest and latest.get("log_path")
            else LOG_DIR / f"project-{project_id}-no-deploy.log"
        )
    abort(404)


LOG_LABELS = {
    "runtime": "运行日志",
    "dependencies": "依赖更新日志",
    "deploy": "代码更新日志",
    "errors": "诊断日志",
}


def managed_log_entries(project_id=None, kind=None, sort="size_desc"):
    projects = {item["id"]: item["name"] for item in rows("SELECT id,name FROM projects")}
    entries = []
    pattern = re.compile(r"^project-(\d+)-(runtime|dependencies|errors|deployment-\d+)\.log$")
    for path in LOG_DIR.glob("project-*.log"):
        match = pattern.match(path.name)
        if not match:
            continue
        pid = int(match.group(1))
        raw_kind = match.group(2)
        log_kind = "deploy" if raw_kind.startswith("deployment-") else raw_kind
        if project_id is not None and pid != project_id:
            continue
        if kind and log_kind != kind:
            continue
        try:
            stat = path.stat()
        except OSError:
            continue
        entries.append(
            {
                "name": path.name,
                "project_id": pid,
                "project_name": projects.get(pid, f"已删除项目 #{pid}"),
                "kind": log_kind,
                "kind_label": LOG_LABELS[log_kind],
                "size": stat.st_size,
                "updated_at": datetime.fromtimestamp(stat.st_mtime, timezone.utc)
                .astimezone()
                .isoformat(timespec="seconds"),
            }
        )
    entries.sort(key=lambda item: item["size"], reverse=sort != "size_asc")
    return entries


def append_log(path, text):
    with open(path, "a", encoding="utf-8") as f:
        f.write(text)


def read_log_tail(path, limit=100000):
    # UTF-8 uses at most four bytes per character; bound I/O for large runtime logs.
    with path.open("rb") as stream:
        stream.seek(0, os.SEEK_END)
        stream.seek(max(0, stream.tell() - limit * 4))
        text = stream.read().decode("utf-8", errors="replace")
        return text.replace("\r\n", "\n").replace("\r", "\n")[-limit:]


def runtime_diagnostics(project_id):
    with runtime_diagnostic_snapshots_guard:
        snapshot = runtime_diagnostic_snapshots.get(project_id)
        if snapshot is None:
            snapshot = RuntimeDiagnosticSnapshot()
            runtime_diagnostic_snapshots[project_id] = snapshot
        snapshot.update(project_log_path(project_id, "runtime"))
        return snapshot.items, snapshot.alert_version


def pane_log_command(logfile, project_id=None, run_id=None):
    args = [sys.executable, "-u", str(BASE_DIR / "project_log_writer.py"), str(logfile)]
    if run_id is not None:
        args.extend((str(DB_PATH), str(project_id), run_id))
    return shlex.join(args)


def run_command(command, cwd, env, logfile, title):
    append_log(logfile, f"\n$ {title}: {command}\n")
    p = subprocess.Popen(
        command,
        shell=True,
        cwd=cwd,
        env=env,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
        bufsize=1,
    )
    assert p.stdout
    for line in iter(p.stdout.readline, ""):
        append_log(logfile, f"[{log_now()}] {line}")
    p.wait()
    if p.returncode:
        raise RuntimeError(f"{title} 失败，退出码 {p.returncode}")


def git(cwd, args, logfile):
    return run_command("git " + args, cwd, os.environ.copy(), logfile, "Git")


def git_output(cwd, args):
    return subprocess.check_output(
        "git " + args, shell=True, cwd=cwd, text=True, stderr=subprocess.STDOUT
    ).strip()


def alive(pid):
    try:
        if not pid or not psutil.pid_exists(pid):
            return False
        process = psutil.Process(pid)
        # 已退出但尚未被父进程回收的 zombie 不能视为运行中的服务。
        return process.is_running() and process.status() != psutil.STATUS_ZOMBIE
    except (psutil.Error, ValueError):
        return False


def process_info(project):
    state = one("SELECT * FROM process_state WHERE project_id=?", (project["id"],))
    pid = state["pid"] if state else None
    process_alive = alive(pid)
    expected_running = bool(state and state["expected_running"])
    # 用户停止后的状态以期望状态为准；这样进程退出回收的瞬间不会在界面上继续显示“运行中”。
    running = process_alive and expected_running
    info = {
        "pid": pid,
        "running": running,
        "process_alive": process_alive,
        "started_at": state["started_at"] if state else None,
        "expected_running": expected_running,
        "subproject": state["subproject"] if state and "subproject" in state.keys() else "",
        "cpu": 0,
        "memory": 0,
        "ports": [],
    }
    if process_alive:
        try:
            proc = psutil.Process(pid)
            # shell、npm、Python 启动脚本经常会派生真正的服务子进程；
            # 资源与监听端口都需按整个进程树汇总，而不是只看父进程。
            processes = [proc, *proc.children(recursive=True)]
            ports = set()
            for item in processes:
                try:
                    info["cpu"] += item.cpu_percent(interval=0.05)
                    info["memory"] += item.memory_info().rss
                    ports.update(
                        conn.laddr.port
                        for conn in item.net_connections(kind="inet")
                        if conn.status == psutil.CONN_LISTEN and conn.laddr
                    )
                except (psutil.Error, OSError):
                    continue
            info["cpu"] = round(info["cpu"], 1)
            info["ports"] = sorted(ports)
        except (psutil.Error, OSError):
            pass
    return info


def subproject_options(project):
    options = []
    for item in (project.get("subprojects") or "").splitlines():
        value = item.strip()
        if not value:
            continue
        command, *label = value.split(None, 1)
        options.append({"command": command, "label": label[0] if label else "", "display": value})
    return options


def start_project(project, subproject=None, *, record_operation=True):
    if dependency_update_running(project["id"]):
        raise RuntimeError("依赖更新中，暂时不能启动或重启项目")
    root = safe_project_path(project)
    state = process_info(project)
    if state["process_alive"]:
        raise RuntimeError("项目进程仍在运行，无法重复启动")
    selected_subproject = ""
    command = project["start_command"]
    if project.get("subprojects_enabled"):
        options = subproject_options(project)
        if not options:
            raise RuntimeError("请先在项目配置中填写子项目")
        option_by_command = {item["command"]: item for item in options}
        selected_subproject = (
            subproject or state.get("subproject") or options[0]["command"]
        ).strip()
        if selected_subproject not in option_by_command:
            raise RuntimeError("所选子项目不在项目配置中")
        command = command.replace("{{project}}", selected_subproject)
    env = os.environ.copy()
    env.update(env_dict(project["env_vars"]))
    env["RELEASE_LITE_PROJECT_ID"] = str(project["id"])
    env = apply_runtime_env(project, root, env)
    runtime_log = LOG_DIR / f"project-{project['id']}-runtime.log"
    append_log(runtime_log, f"\n--- start {log_now()} ---\n$ {command}\n")
    _, pid = launch_project_terminal(project, root, env, runtime_log, command)
    write(
        "INSERT INTO process_state(project_id,pid,started_at,command,expected_running,subproject,updated_at) VALUES(?,?,?,?,1,?,?) ON CONFLICT(project_id) DO UPDATE SET pid=excluded.pid,started_at=excluded.started_at,command=excluded.command,expected_running=1,subproject=excluded.subproject,updated_at=excluded.updated_at",
        (project["id"], pid, now(), command, selected_subproject, now()),
    )
    if record_operation:
        audit(project["id"], "启动", f"PID {pid}")
    return pid


def stop_project(project, *, record_operation=True):
    close_project_terminal(project["id"])
    state = one("SELECT * FROM process_state WHERE project_id=?", (project["id"],))
    if not state or not alive(state["pid"]):
        write(
            "UPDATE process_state SET expected_running=0,updated_at=? WHERE project_id=?",
            (now(), project["id"]),
        )
        if record_operation:
            audit(project["id"], "停止", "项目已停止")
        return
    if project["stop_command"]:
        env = os.environ.copy()
        env.update(env_dict(project["env_vars"]))
        subprocess.run(
            project["stop_command"], shell=True, cwd=safe_project_path(project), env=env, timeout=45
        )
    if alive(state["pid"]):
        try:
            os.killpg(os.getpgid(state["pid"]), signal.SIGTERM)
        except (ProcessLookupError, PermissionError):
            pass
        for _ in range(30):
            if not alive(state["pid"]):
                break
            time.sleep(0.1)
        if alive(state["pid"]):
            try:
                os.killpg(os.getpgid(state["pid"]), signal.SIGKILL)
            except (ProcessLookupError, PermissionError):
                pass
    write(
        "UPDATE process_state SET expected_running=0,updated_at=? WHERE project_id=?",
        (now(), project["id"]),
    )
    if record_operation:
        audit(project["id"], "停止", f"PID {state['pid']}")


def deploy_worker(project_id, deployment_id, revision, action, user_operator):
    project = project_or_404(project_id)
    logfile = log_file(project_id, deployment_id)
    label = "回滚" if action == "rollback" else "代码更新"
    try:
        root = safe_project_path(project)
        env = os.environ.copy()
        env.update(env_dict(project["env_vars"]))
        env = apply_runtime_env(project, root, env)
        if not project["is_git"]:
            raise RuntimeError("非 Git 项目不支持更新代码")
        append_log(logfile, f"代码更新开始：{log_now()}\n")
        if not (root / ".git").exists():
            raise RuntimeError("项目目录不是 Git 仓库")
        if revision:
            git(root, "fetch --all --tags", logfile)
            git(root, f"checkout --detach {shlex.quote(revision)}", logfile)
        else:
            git(root, "fetch --prune origin", logfile)
            git(root, f"checkout {shlex.quote(project['branch'])}", logfile)
            git(root, f"pull --ff-only origin {shlex.quote(project['branch'])}", logfile)
        commit = git_output(root, "rev-parse HEAD")
        env = prepare_python_environment(project, root, env, logfile)
        if project["pre_deploy_hook"]:
            run_command(project["pre_deploy_hook"], root, env, logfile, "更新代码前钩子")
        stop_project(project, record_operation=False)
        if project["post_deploy_hook"]:
            run_command(project["post_deploy_hook"], root, env, logfile, "更新代码后钩子")
        start_project(project, record_operation=False)
        write(
            "UPDATE deployments SET status='success',revision=?,finished_at=?,message=? WHERE id=?",
            (commit, now(), "代码更新完成", deployment_id),
        )
        if user_operator is not None:
            audit(project_id, f"{label}成功", commit, user_operator)
        append_log(logfile, f"代码更新成功：{commit}\n")
    except Exception as exc:
        msg = str(exc)
        append_log(logfile, f"\n代码更新失败：{msg}\n")
        write(
            "UPDATE deployments SET status='failed',finished_at=?,message=? WHERE id=?",
            (now(), msg, deployment_id),
        )
        if user_operator is not None:
            audit(project_id, f"{label}失败", msg, user_operator)
    finally:
        with deploy_locks_guard:
            deploy_locks.pop(project_id, None)


def queue_deploy(project, operator=None, revision=None, action="deploy", *, user_initiated=True):
    operator = operator or request.headers.get("X-Operator") or "web"
    if not project["is_git"]:
        raise RuntimeError("非 Git 项目不支持更新代码")
    with deploy_locks_guard:
        if project["id"] in deploy_locks:
            raise RuntimeError("该项目已有代码更新任务在执行")
        did = write(
            "INSERT INTO deployments(project_id,action,branch,revision,status,started_at,operator,log_path) VALUES(?,?,?,?,?,?,?,?)",
            (
                project["id"],
                action,
                project["branch"],
                revision,
                "running",
                now(),
                operator,
                str(log_file(project["id"], "pending")),
            ),
        )
        path = str(log_file(project["id"], did))
        write("UPDATE deployments SET log_path=? WHERE id=?", (path, did))
        t = threading.Thread(
            target=deploy_worker, args=(project["id"], did, revision, action, operator if user_initiated else None),
            daemon=True,
        )
        deploy_locks[project["id"]] = t
        t.start()
        return did


def update_node_dependencies_worker(project_id, operator):
    project = project_or_404(project_id)
    logfile = project_log_path(project_id, "dependencies")
    try:
        if project.get("runtime") != "node":
            raise RuntimeError("仅 Node.js 项目支持更新依赖")
        command = (project.get("node_dependency_command") or "").strip()
        if not command:
            raise RuntimeError("请先填写更新依赖命令")
        root = safe_project_path(project)
        env = os.environ.copy()
        env.update(env_dict(project["env_vars"]))
        env = apply_runtime_env(project, root, env)
        append_log(
            logfile, f"\n--- update dependencies {log_now()} ---\n$ 更新 Node.js 依赖: {command}\n"
        )
        run_dependency_terminal(project, root, env, logfile, command)
        audit(project_id, "更新依赖成功", operator=operator)
    except Exception as exc:
        message = str(exc)
        append_log(logfile, f"\n更新 Node.js 依赖失败：{message}\n")
        audit(project_id, "更新依赖失败", message, operator)
    finally:
        with deploy_locks_guard:
            dependency_locks.pop(project_id, None)


def queue_node_dependencies(project):
    if project.get("runtime") != "node":
        raise RuntimeError("仅 Node.js 项目支持更新依赖")
    if not (project.get("node_dependency_command") or "").strip():
        raise RuntimeError("请先填写更新依赖命令")
    if process_info(project)["process_alive"]:
        raise RuntimeError("请先停止运行项目")
    with deploy_locks_guard:
        if project["id"] in deploy_locks or project["id"] in dependency_locks:
            raise RuntimeError("该项目已有更新任务在执行")
        task = threading.Thread(
            target=update_node_dependencies_worker,
            args=(project["id"], request.headers.get("X-Operator") or "web"), daemon=True
        )
        dependency_locks[project["id"]] = task
        task.start()


def dependency_update_running(project_id):
    with deploy_locks_guard:
        return project_id in dependency_locks


def ensure_project_actions_available(project_id, action):
    if action in {"start", "restart"} and dependency_update_running(project_id):
        raise RuntimeError("依赖更新中，暂时不能启动或重启项目")


def discover_scripts(root_path):
    try:
        root = Path(root_path).expanduser().resolve()
        scripts = []
        for p in root.glob("*.sh"):
            scripts.append(f"bash {shlex.quote(p.name)}")
        for p in root.glob("*.py"):
            if p.name not in {"app.py", "manage.py"}:
                scripts.append(f"python3 {shlex.quote(p.name)}")
        package = root / "package.json"
        if package.exists():
            for name in json.loads(package.read_text()).get("scripts", {}):
                scripts.append(f"npm run {name}")
        return scripts
    except Exception:
        return []


@app.route("/")
def index():
    return render_template("index.html")


@app.get("/test")
def notification_test():
    return render_template("test.html")


@app.get("/api/overview")
def overview():
    projects = rows("SELECT * FROM projects ORDER BY name")
    diagnostic_states = {
        item["project_id"]: item
        for item in rows(
            """SELECT project_id, item_count, alert_version,
                      (SELECT COUNT(*) FROM json_each(project_diagnostics.items)
                       WHERE json_extract(value, '$.level') = 'error') AS error_count
               FROM project_diagnostics"""
        )
    }
    with deploy_locks_guard:
        updating_dependencies = set(dependency_locks)
    for p in projects:
        p["process"] = process_info(p)
        p["dependency_updating"] = p["id"] in updating_dependencies
        diagnostics = diagnostic_states.get(p["id"])
        if diagnostics is None:
            items, alert_version = runtime_diagnostics(p["id"])
            diagnostics = {
                "item_count": len(items),
                "error_count": sum(item["level"] == "error" for item in items),
                "alert_version": alert_version if p["process"]["running"] else 0,
            }
        p["diagnostic_count"] = diagnostics["item_count"]
        p["diagnostic_error_count"] = diagnostics["error_count"] if p["process"]["running"] else 0
        p["diagnostic_alert_version"] = diagnostics["alert_version"]
    memory, disk = system_memory_details(), system_disk_usage()
    issue_service = app.extensions["issue_management"]
    return jsonify(
        {
            "projects": projects,
            "issue_snapshot_revision": issue_service.snapshot_version(),
            "issue_bug_sync": issue_service.bug_sync_status(),
            "system": {
                "hostname": socket.gethostname(),
                "local_ip": server_ip(),
                "os": f"{os.uname().sysname} {os.uname().release}",
                "cpu_count": psutil.cpu_count(),
                "cpu_percent": psutil.cpu_percent(),
                "memory_total": memory["total"],
                "memory_used": memory["used"],
                "memory_percent": memory["pressure"],
                "memory": memory,
                "disk_total": disk.total,
                "disk_used": disk.used,
                "disk_percent": disk.percent,
                "network": psutil.net_io_counters()._asdict(),
            },
        }
    )


@app.get("/api/system/memory")
def system_memory():
    return jsonify(system_memory_details())


@app.get("/api/projects")
def list_projects():
    return jsonify(rows("SELECT * FROM projects ORDER BY name"))


@app.route("/api/issues/project-bindings", methods=["GET", "PUT"])
def requirement_project_bindings():
    if request.method == "GET":
        projects = rows("SELECT id, name, subprojects_enabled, subprojects FROM projects ORDER BY name")
        for project in projects:
            project["subprojects"] = subproject_options(project) if project["subprojects_enabled"] else []
        project_by_id = {project["id"]: project for project in projects}
        bindings = rows(
            "SELECT requirement_project, project_id, subproject FROM requirement_project_bindings"
        )
        response = jsonify(
            bindings={
                item["requirement_project"]: {"project_id": item["project_id"], "subproject": item["subproject"]}
                for item in bindings
                if item["project_id"] in project_by_id
                and (not item["subproject"] or any(
                    option["command"] == item["subproject"]
                    for option in project_by_id[item["project_id"]]["subprojects"]
                ))
            },
            projects=projects,
        )
        response.headers["Cache-Control"] = "no-store"
        return response
    payload = request.get_json(silent=True)
    if not isinstance(payload, dict):
        return jsonify(error="项目绑定参数格式不正确"), 400
    requirement_project = payload.get("requirement_project")
    project_id = payload.get("project_id")
    subproject = payload.get("subproject", "")
    if not isinstance(requirement_project, str) or not requirement_project.strip():
        return jsonify(error="请选择需求项目"), 400
    if type(project_id) is not int or project_id <= 0:
        return jsonify(error="请选择目标项目"), 400
    if not isinstance(subproject, str):
        return jsonify(error="子项目参数格式不正确"), 400
    with closing(db()) as c:
        # Keep target validation and binding in one transaction, including concurrent deletion.
        c.execute("BEGIN IMMEDIATE")
        project = c.execute("SELECT * FROM projects WHERE id=?", (project_id,)).fetchone()
        if project is None:
            return jsonify(error="目标项目不存在，请重新选择"), 404
        if subproject and (not project["subprojects_enabled"] or subproject not in {
            item["command"] for item in subproject_options(dict(project))
        }):
            return jsonify(error="所选子项目不在项目配置中，请重新选择"), 400
        c.execute(
            "INSERT INTO requirement_project_bindings (requirement_project, project_id, subproject) VALUES (?, ?, ?) "
            "ON CONFLICT(requirement_project) DO UPDATE SET project_id=excluded.project_id, subproject=excluded.subproject",
            (requirement_project, project_id, subproject),
        )
        c.commit()
    audit(project_id, "更新需求项目绑定", requirement_project)
    return jsonify(requirement_project=requirement_project, project_id=project_id, subproject=subproject)


@app.get("/api/node-versions")
def node_versions():
    return jsonify({"versions": installed_node_versions(), "nvm_dir": str(nvm_dir())})


@app.post("/api/projects")
def save_project():
    data = request.get_json(force=True)
    name = (data.get("name") or "").strip()
    root = (data.get("root_path") or "").strip()
    command = (data.get("start_command") or "").strip()
    if not name or not root or not command:
        return jsonify(error="名称、项目目录和启动命令均为必填项"), 400
    runtime = data.get("runtime") or "python"
    if runtime not in {"python", "node", "generic"}:
        return jsonify(error="不支持的运行环境"), 400
    try:
        safe_project_path({"root_path": root})
    except RuntimeError as exc:
        return jsonify(error=str(exc)), 400
    is_git = int(not bool(data.get("non_git")))
    subprojects_enabled = int(bool(data.get("subprojects_enabled")))
    subprojects = data.get("subprojects") or ""
    subproject_items = subproject_options({"subprojects": subprojects})
    if subprojects_enabled and not subproject_items:
        return jsonify(error="请至少填写一个子项目"), 400
    commands = [item["command"] for item in subproject_items]
    if len(commands) != len(set(commands)):
        return jsonify(error="子项目命令不能重复"), 400
    # One field mapping serves both INSERT and UPDATE; avoid positional tuple slices.
    fields = {
        "name": name,
        "root_path": root,
        "branch": data.get("branch") or "main",
        "is_git": is_git,
        "start_command": command,
        "stop_command": data.get("stop_command") or "",
        "pre_deploy_hook": data.get("pre_deploy_hook") or "",
        "post_deploy_hook": data.get("post_deploy_hook") or "",
        "env_vars": data.get("env_vars") or "",
        "auto_deploy": int(bool(data.get("auto_deploy"))) if is_git else 0,
        "auto_restart": int(bool(data.get("auto_restart"))),
        "subprojects_enabled": subprojects_enabled,
        "subprojects": subprojects,
        "runtime": runtime,
        "python_executable": data.get("python_executable") or "python3",
        "venv_path": data.get("venv_path") or ".venv",
        "requirements_file": data.get("requirements_file") or "requirements.txt",
        "auto_install_dependencies": int(bool(data.get("auto_install_dependencies"))),
        "node_version": data.get("node_version") if runtime == "node" else "",
        "node_dependency_command": (data.get("node_dependency_command") or "").strip()
        if runtime == "node"
        else "",
        "git_webhook_secret": data.get("git_webhook_secret") if is_git else "",
        "updated_at": now(),
    }
    project_id = data.get("id")
    if project_id:
        project_or_404(project_id)
        assignments = ",".join(f"{column}=?" for column in fields)
        write(f"UPDATE projects SET {assignments} WHERE id=?", (*fields.values(), project_id))
        audit(project_id, "更新项目", name)
    else:
        fields.update(webhook_secret=secrets.token_urlsafe(24), created_at=now())
        columns = ",".join(fields)
        placeholders = ",".join("?" for _ in fields)
        project_id = write(
            f"INSERT INTO projects({columns}) VALUES({placeholders})", tuple(fields.values())
        )
        audit(project_id, "创建项目", name)
    return jsonify(id=project_id)


@app.delete("/api/projects/<int:project_id>")
def delete_project(project_id):
    p = project_or_404(project_id)
    stop_project(p, record_operation=False)
    with closing(db()) as c:
        c.execute("DELETE FROM requirement_project_bindings WHERE project_id=?", (project_id,))
        c.execute("DELETE FROM project_diagnostics WHERE project_id=?", (project_id,))
        c.execute("DELETE FROM projects WHERE id=?", (project_id,))
        c.commit()
    audit(None, "删除项目", p["name"])
    return jsonify(ok=True)


@app.post("/api/projects/<int:project_id>/action/<action>")
def action(project_id, action):
    p = project_or_404(project_id)
    data = request.get_json(silent=True) or {}
    subproject = (data.get("subproject") or "").strip()
    try:
        ensure_project_actions_available(project_id, action)
        if action == "start":
            start_project(p, subproject=subproject)
        elif action == "stop":
            stop_project(p)
        elif action == "restart":
            stop_project(p, record_operation=False)
            start_project(p, subproject=subproject, record_operation=False)
            audit(project_id, "重启", p["name"])
        elif action == "deploy":
            return jsonify(deployment_id=queue_deploy(p))
        elif action == "update-dependencies":
            queue_node_dependencies(p)
            return jsonify(dependency_update=True)
        else:
            abort(404)
        return jsonify(ok=True)
    except Exception as e:
        label = {
            "start": "启动", "stop": "停止", "restart": "重启",
            "deploy": "代码更新", "update-dependencies": "更新依赖",
        }.get(action)
        if label:
            audit(project_id, f"{label}失败", str(e))
        return jsonify(error=str(e)), 400


@app.get("/api/projects/<int:project_id>/dependency-update")
def dependency_update_status(project_id):
    project = project_or_404(project_id)
    if dependency_update_running(project_id):
        return jsonify(dependency_updating=True)
    return jsonify(dependency_updating=False, process=process_info(project))


@app.get("/api/projects/<int:project_id>/scripts")
def scripts(project_id):
    return jsonify(discover_scripts(project_or_404(project_id)["root_path"]))


@app.post("/api/discover-scripts")
def discover_scripts_api():
    root = (request.get_json(force=True).get("root_path") or "").strip()
    try:
        safe_project_path({"root_path": root})
        return jsonify(discover_scripts(root))
    except RuntimeError as e:
        return jsonify(error=str(e)), 400


@app.get("/api/directories")
def directories():
    path = request.args.get("path")
    roots = browse_roots()
    if not path:
        return jsonify(
            {
                "path": None,
                "parent": None,
                "roots": [str(root) for root in roots],
                "directories": [],
            }
        )
    try:
        current = allowed_browse_path(path)
        directories = []
        for child in sorted(current.iterdir(), key=lambda item: item.name.lower()):
            try:
                if child.is_dir() and not child.name.startswith("."):
                    resolved = child.resolve()
                    if any(resolved == root or root in resolved.parents for root in roots):
                        directories.append({"name": child.name, "path": str(resolved)})
            except OSError:
                continue
        parent = current.parent
        parent_value = (
            str(parent) if any(parent == root or root in parent.parents for root in roots) else None
        )
        return jsonify(
            {
                "path": str(current),
                "parent": parent_value,
                "roots": [str(root) for root in roots],
                "directories": directories,
            }
        )
    except (RuntimeError, OSError) as e:
        return jsonify(error=str(e)), 400


@app.get("/api/projects/<int:project_id>/logs/<kind>")
def logs(project_id, kind):
    project_or_404(project_id)
    path = project_log_path(project_id, kind)
    try:
        return jsonify(text=read_log_tail(path))
    except FileNotFoundError:
        return jsonify(text="暂无日志")


@app.get("/api/projects/<int:project_id>/diagnostics")
def project_diagnostics(project_id):
    project = project_or_404(project_id)
    snapshot = one("SELECT items FROM project_diagnostics WHERE project_id=?", (project_id,))
    if snapshot is None:
        items, _ = runtime_diagnostics(project_id)
    else:
        items = json.loads(snapshot["items"])
        if any("raw" not in item for item in items):
            from_log, _ = runtime_diagnostics(project_id)
            fields = ("level", "source", "message")
            raw_by_diagnostic = {tuple(item[key] for key in fields): item["raw"] for item in from_log}
            for item in items:
                if "raw" not in item:
                    item["raw"] = raw_by_diagnostic.get(tuple(item[key] for key in fields), "")
    return jsonify(items=items, root_path=str(Path(project["root_path"]).expanduser().resolve()))


@app.get("/api/projects/<int:project_id>/logs/summary")
def log_summary(project_id):
    project_or_404(project_id)
    sizes = {}
    for kind in LOG_LABELS:
        path = project_log_path(project_id, kind)
        try:
            sizes[f"{kind}_size"] = path.stat().st_size
        except FileNotFoundError:
            sizes[f"{kind}_size"] = 0
    return jsonify(sizes)


@app.get("/api/storage/logs")
def storage_logs():
    project_id = request.args.get("project_id", type=int)
    kind = request.args.get("kind") or ""
    if kind and kind not in LOG_LABELS:
        return jsonify(error="不支持的日志类型"), 400
    sort = request.args.get("sort") or "size_desc"
    if sort not in {"size_desc", "size_asc"}:
        return jsonify(error="不支持的排序方式"), 400
    page = request.args.get("page", 1, type=int)
    page_size = request.args.get("page_size", 20, type=int)
    if page < 1 or page_size < 1 or page_size > 100:
        return jsonify(error="分页参数不合法"), 400
    entries = managed_log_entries(project_id, kind, sort)
    page = min(page, max(1, (len(entries) + page_size - 1) // page_size))
    start = (page - 1) * page_size
    return jsonify(
        {
            "items": entries[start : start + page_size],
            "total": len(entries),
            "page": page,
            "page_size": page_size,
        }
    )


@app.post("/api/storage/logs/delete")
def delete_storage_logs():
    data = request.get_json(force=True)
    names = data.get("names") or []
    if not isinstance(names, list) or not names:
        return jsonify(error="请至少选择一个日志文件"), 400
    entries = {item["name"]: item for item in managed_log_entries()}
    deleted = []
    for name in names:
        if not isinstance(name, str) or name not in entries:
            continue
        path = LOG_DIR / name
        try:
            path.unlink()
            deleted.append(entries[name])
        except OSError as exc:
            return jsonify(error=f"删除日志失败：{exc}"), 400
    if not deleted:
        return jsonify(error="没有可删除的日志文件"), 400
    for item in deleted:
        audit(item["project_id"], "删除日志文件", item["name"])
    return jsonify(deleted=len(deleted))


@app.post("/api/projects/<int:project_id>/logs/<kind>/clear")
def clear_log(project_id, kind):
    project_or_404(project_id)
    path = project_log_path(project_id, kind)
    try:
        with path.open("r+b") as stream:
            stream.truncate(0)
    except FileNotFoundError:
        pass
    audit(project_id, f"清除{LOG_LABELS[kind]}", str(path))
    return jsonify(ok=True)


@app.get("/api/projects/<int:project_id>/deployments")
def deployments(project_id):
    return jsonify(
        rows(
            "SELECT * FROM deployments WHERE project_id=? ORDER BY id DESC LIMIT 50", (project_id,)
        )
    )


@app.post("/api/projects/<int:project_id>/rollback/<int:deployment_id>")
def rollback(project_id, deployment_id):
    p = project_or_404(project_id)
    d = one(
        "SELECT * FROM deployments WHERE id=? AND project_id=? AND status='success' AND revision IS NOT NULL",
        (deployment_id, project_id),
    )
    if not d:
        audit(project_id, "回滚失败", "未找到可回退的成功版本")
        return jsonify(error="未找到可回退的成功版本"), 404
    try:
        return jsonify(deployment_id=queue_deploy(p, revision=d["revision"], action="rollback"))
    except RuntimeError as exc:
        audit(project_id, "回滚失败", str(exc))
        return jsonify(error=str(exc)), 400


def operation_log_page(page, page_size, **options):
    result = operation_log.page(page, page_size, **options)
    project_ids = {item["project_id"] for item in result["items"] if item["project_id"] is not None}
    names = {}
    if project_ids:
        placeholders = ",".join("?" for _ in project_ids)
        names = {project["id"]: project["name"] for project in rows(
            f"SELECT id, name FROM projects WHERE id IN ({placeholders})", tuple(project_ids),
        )}
    for item in result["items"]:
        item["project_name"] = names.get(item["project_id"])
    return result


@app.get("/api/operations")
def operations():
    return jsonify(operation_log_page(1, 100, by_time=False)["items"])


@app.route("/api/operation-log-settings", methods=["GET", "PUT"])
def operation_log_settings():
    try:
        if request.method == "PUT":
            payload = request.get_json(silent=True)
            if not isinstance(payload, dict) or type(payload.get("limit_mb")) is not int:
                raise ValueError("请输入至少 1 MB 的整数")
            limit_mb = operation_log.configure(payload["limit_mb"])
            audit(None, "设置操作记录上限", f"{limit_mb} M")
        settings = operation_log.usage()
    except ValueError as exc:
        return jsonify(error=str(exc)), 400
    except OSError:
        return jsonify(error="操作记录设置读取或保存失败"), 503
    return jsonify(settings), 200, {"Cache-Control": "no-store"}


@app.get("/api/system-records")
def system_records():
    try:
        page = max(1, int(request.args.get("page", 1)))
    except ValueError:
        return jsonify(error="页码必须是整数"), 400
    section = request.args.get("section", "operations")
    page_size = request.args.get("page_size", 30, type=int)
    sort = request.args.get("sort", "desc")
    if page_size not in (10, 20, 30, 50) or sort not in ("asc", "desc"):
        return jsonify(error="分页或排序参数无效"), 400
    if section not in {"operations", "tasks"}:
        return jsonify(error="不支持的记录分类"), 400
    try:
        if section == "tasks":
            result = app.extensions["issue_task_history"].page(page, page_size)
        else:
            result = operation_log_page(page, page_size, sort=sort)
    except (OSError, ValueError, sqlite3.Error):
        return jsonify(error="系统记录读取失败，请稍后重试"), 503
    return jsonify(result), 200, {"Cache-Control": "no-store"}


@app.post("/webhook/<int:project_id>/<secret>")
def webhook(project_id, secret):
    p = project_or_404(project_id)
    if not p["is_git"]:
        return jsonify(message="非 Git 项目不支持自动更新代码"), 202
    if not hmac.compare_digest(secret, p["webhook_secret"]):
        abort(403)
    body = request.get_data()
    if p["git_webhook_secret"]:
        sig = request.headers.get("X-Hub-Signature-256", "")
        expected = (
            "sha256=" + hmac.new(p["git_webhook_secret"].encode(), body, hashlib.sha256).hexdigest()
        )
        if not hmac.compare_digest(sig, expected):
            abort(403)
    payload = request.get_json(silent=True) or {}
    ref = payload.get("ref", "")
    if not p["auto_deploy"]:
        return jsonify(message="自动更新代码未开启"), 202
    if ref and ref not in (p["branch"], "refs/heads/" + p["branch"]):
        return jsonify(message="分支不匹配，已忽略"), 202
    try:
        return jsonify(deployment_id=queue_deploy(p, "webhook", user_initiated=False)), 202
    except RuntimeError as e:
        return jsonify(message=str(e)), 202


def monitor():
    while True:
        time.sleep(20)
        for p in rows("SELECT * FROM projects WHERE auto_restart=1"):
            if dependency_update_running(p["id"]):
                continue
            state = one("SELECT * FROM process_state WHERE project_id=?", (p["id"],))
            if state and state["expected_running"] and not alive(state["pid"]):
                try:
                    start_project(p, record_operation=False)
                except Exception:
                    app.logger.exception("Unable to automatically restart project %s", p["id"])


def terminal_session_name(project_id):
    return f"release-lite-project-{project_id}" if project_id else "release-lite-shell"


def dependency_terminal_session_name(project_id):
    return f"release-lite-dependencies-{project_id}"


def terminal_exports(project, env):
    """Pass the selected runtime into panes of an already-running tmux server."""
    keys = {
        "PATH",
        "VIRTUAL_ENV",
        "NVM_DIR",
        "NVM_BIN",
        "RELEASE_LITE_PROJECT_ID",
        *env_dict(project.get("env_vars", "")).keys(),
    }
    return "".join(f"export {key}={shlex.quote(env[key])}; " for key in sorted(keys) if key in env)


def launch_project_terminal(project, root, env, logfile, command):
    if not shutil.which("tmux"):
        raise RuntimeError("启动项目需要 tmux，请先安装")
    name = terminal_session_name(project["id"])
    close_project_terminal(project["id"])
    shell = os.environ.get("SHELL", "/bin/zsh")
    # tmux server 会保留创建时的环境；不能只依赖 subprocess 的 env，
    # 否则已有 tmux server 可能仍用旧 Node.js 的 PATH。把运行环境写入 pane 命令，
    # 确保 pnpm/corepack 与项目所选的 Node 版本一致。
    exports = terminal_exports(project, env)
    # 新建 tmux 会话会立刻执行命令；若稍后才 pipe-pane，快速启动/退出的
    # 命令输出会完全错过。先让 pane 等待，再连接日志管道并显式放行。
    channel = f"release-lite-project-{project['id']}-{uuid.uuid4().hex}"
    # 由 pane 的 Shell 执行整段命令，保留管道、条件和顺序执行的语义。
    shell_command = f"tmux wait-for {shlex.quote(channel)}; {exports}{command}"
    subprocess.run(
        ["tmux", "new-session", "-d", "-s", name, "-c", str(root), shell, "-lc", shell_command],
        check=True,
        env=env,
    )
    try:
        subprocess.run(
            ["tmux", "pipe-pane", "-o", "-t", name, pane_log_command(logfile, project["id"], channel)], check=True
        )
        write(
            """INSERT INTO project_diagnostics(project_id,run_id) VALUES(?,?)
               ON CONFLICT(project_id) DO UPDATE SET run_id=excluded.run_id,
               items='[]',item_count=0,alert_version=0""",
            (project["id"], channel),
        )
        subprocess.run(["tmux", "wait-for", "-S", channel], check=True)
        for _ in range(10):
            result = subprocess.run(
                ["tmux", "display-message", "-p", "-t", name, "#{pane_pid}"],
                stdout=subprocess.PIPE,
                stderr=subprocess.DEVNULL,
                text=True,
            )
            if result.returncode == 0 and result.stdout.strip().isdigit():
                return name, int(result.stdout.strip())
            time.sleep(0.05)
    except Exception:
        close_project_terminal(project["id"])
        raise
    close_project_terminal(project["id"])
    raise RuntimeError("项目终端未能启动，请查看运行日志")


def run_dependency_terminal(project, root, env, logfile, command):
    if not shutil.which("tmux"):
        raise RuntimeError("更新依赖需要 tmux，请先安装")
    name = dependency_terminal_session_name(project["id"])
    subprocess.run(
        ["tmux", "kill-session", "-t", name], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL
    )
    shell = os.environ.get("SHELL", "/bin/zsh")
    exports = terminal_exports(project, env)
    result_file = LOG_DIR / f"project-{project['id']}-dependencies.result"
    try:
        result_file.unlink()
    except FileNotFoundError:
        pass
    start_channel = f"release-lite-dependencies-start-{project['id']}-{uuid.uuid4().hex}"
    shell_command = f'tmux wait-for {shlex.quote(start_channel)}; {exports}{command}; status=$?; printf \'%s\' "$status" > {shlex.quote(str(result_file))}; exit "$status"'
    subprocess.run(
        ["tmux", "new-session", "-d", "-s", name, "-c", str(root), shell, "-lc", shell_command],
        check=True,
        env=env,
    )
    try:
        subprocess.run(
            ["tmux", "pipe-pane", "-o", "-t", name, pane_log_command(logfile)], check=True
        )
        subprocess.run(["tmux", "wait-for", "-S", start_channel], check=True)
        while not result_file.exists():
            if not tmux_session_exists(name):
                raise RuntimeError("依赖更新终端已关闭")
            time.sleep(0.1)
        status = result_file.read_text(encoding="utf-8").strip()
        if status != "0":
            raise RuntimeError(f"更新 Node.js 依赖失败，退出码 {status or '-'}")
    finally:
        try:
            result_file.unlink()
        except FileNotFoundError:
            pass


def close_project_terminal(project_id):
    if not shutil.which("tmux"):
        return False
    name = terminal_session_name(project_id)
    result = subprocess.run(
        ["tmux", "kill-session", "-t", name], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL
    )
    return result.returncode == 0


def tmux_session_exists(name):
    return (
        shutil.which("tmux")
        and subprocess.run(
            ["tmux", "has-session", "-t", name],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        ).returncode
        == 0
    )


def managed_tmux_sessions():
    if not shutil.which("tmux"):
        return []
    result = subprocess.run(
        [
            "tmux",
            "list-sessions",
            "-F",
            "#{session_name}\t#{session_created_string}\t#{session_windows}\t#{session_attached}",
        ],
        stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL,
        text=True,
    )
    sessions = []
    for line in result.stdout.splitlines():
        name, created_at, windows, attached = (line.split("\t") + ["", "", "", ""])[:4]
        if not name.startswith("release-lite-"):
            continue
        project_id = None
        kind = "shell"
        if name.startswith("release-lite-project-"):
            kind = "project"
        elif name.startswith("release-lite-dependencies-"):
            kind = "dependencies"
        if kind != "shell":
            try:
                project_id = int(name.rsplit("-", 1)[1])
            except ValueError:
                continue
        project = (
            one("SELECT id,name,root_path FROM projects WHERE id=?", (project_id,))
            if project_id
            else None
        )
        sessions.append(
            {
                "name": name,
                "created_at": created_at,
                "windows": int(windows or 0),
                "attached": bool(int(attached or 0)),
                "project_id": project_id,
                "project_name": project["name"] if project else None,
                "kind": kind,
                "root_path": project["root_path"] if project else str(Path.home()),
            }
        )
    return sessions


@app.get("/api/tmux/sessions")
def tmux_sessions_list():
    return jsonify(sessions=managed_tmux_sessions())


@app.delete("/api/tmux/sessions/<session_name>")
def tmux_session_delete(session_name):
    if not session_name.startswith("release-lite-"):
        abort(404)
    managed = {item["name"]: item for item in managed_tmux_sessions()}
    session = managed.get(session_name)
    if not session:
        abort(404)
    if session["kind"] == "project":
        stop_project(project_or_404(session["project_id"]), record_operation=False)
    else:
        subprocess.run(
            ["tmux", "kill-session", "-t", session_name],
            check=True,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.PIPE,
            text=True,
        )
    audit(session.get("project_id"), "关闭 Tmux 会话", session_name)
    return jsonify(ok=True)


def close_terminal_connection(sid):
    with terminal_sessions_guard:
        terminal = terminal_sessions.pop(sid, None)
    if not terminal:
        return
    try:
        os.close(terminal["master_fd"])
    except OSError:
        pass
    if terminal["process"].poll() is None:
        terminal["process"].terminate()


def terminal_reader(sid, master_fd, process):
    try:
        while process.poll() is None:
            try:
                data = os.read(master_fd, 4096)
            except OSError:
                break
            if not data:
                break
            socketio.emit(
                "terminal_output", {"data": data.decode("utf-8", errors="replace")}, to=sid
            )
    finally:
        socketio.emit("terminal_closed", {}, to=sid)
        close_terminal_connection(sid)


@socketio.on("terminal_open")
def terminal_open(data):
    sid = request.sid
    close_terminal_connection(sid)
    try:
        project_id = int(data.get("project_id")) if data and data.get("project_id") else None
        if not project_id:
            raise RuntimeError("请从项目详情中打开终端")
        project = project_or_404(project_id)
        session_type = (data.get("session_type") or "project") if data else "project"
        if session_type == "dependencies":
            if not dependency_update_running(project_id):
                raise RuntimeError("当前没有依赖更新任务")
            session_name = dependency_terminal_session_name(project_id)
        else:
            if not process_info(project)["running"]:
                raise RuntimeError("项目未运行，请先启动项目")
            session_name = terminal_session_name(project_id)
        if not tmux_session_exists(session_name):
            raise RuntimeError("终端会话不存在，请重启项目后重试")
        rows = max(1, int(data.get("rows", 24)))
        cols = max(1, int(data.get("cols", 80)))
        master_fd, slave_fd = pty.openpty()
        # 必须在 tmux attach 前设置初始 PTY 尺寸；否则 tmux 会把默认的 24 行
        # 客户端尺寸当成上限，导致浏览器只能缩小、无法放大终端窗口。
        size = struct.pack("HHHH", rows, cols, 0, 0)
        fcntl.ioctl(slave_fd, termios.TIOCSWINSZ, size)
        process = subprocess.Popen(
            ["tmux", "attach-session", "-t", session_name],
            stdin=slave_fd,
            stdout=slave_fd,
            stderr=slave_fd,
            start_new_session=True,
            close_fds=True,
        )
        os.close(slave_fd)
        with terminal_sessions_guard:
            terminal_sessions[sid] = {
                "master_fd": master_fd,
                "process": process,
                "session_name": session_name,
            }
        socketio.start_background_task(terminal_reader, sid, master_fd, process)
        socketio.emit("terminal_ready", {"session": session_name}, to=sid)
    except Exception as exc:
        socketio.emit("terminal_error", {"message": str(exc)}, to=sid)


@socketio.on("terminal_input")
def terminal_input(data):
    with terminal_sessions_guard:
        terminal = terminal_sessions.get(request.sid)
    if terminal and data:
        try:
            os.write(terminal["master_fd"], data.get("data", "").encode())
        except OSError:
            pass


@socketio.on("terminal_resize")
def terminal_resize(data):
    with terminal_sessions_guard:
        terminal = terminal_sessions.get(request.sid)
    if terminal and data:
        try:
            rows, cols = int(data.get("rows", 24)), int(data.get("cols", 80))
            size = struct.pack("HHHH", rows, cols, 0, 0)
            fcntl.ioctl(terminal["master_fd"], termios.TIOCSWINSZ, size)
            # tmux attach 是独立的会话进程，ioctl 本身不会通知它重读 PTY 尺寸。
            os.killpg(terminal["process"].pid, signal.SIGWINCH)
            # 仅调整浏览器 PTY 时，tmux 可能继续沿用初始的 25 行窗口。
            # 显式调整会话窗口，确保前端输入的列数、行数真正生效。
            subprocess.run(
                [
                    "tmux",
                    "resize-window",
                    "-t",
                    terminal["session_name"],
                    "-x",
                    str(cols),
                    "-y",
                    str(rows),
                ],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
            )
        except (OSError, ValueError):
            pass


@socketio.on("disconnect")
def terminal_disconnect():
    close_terminal_connection(request.sid)


def migrate_project_names(connection):
    unique_name = connection.execute(
        """SELECT 1 FROM pragma_index_list('projects') AS idx
           WHERE idx.origin='u'
             AND (SELECT group_concat(name) FROM pragma_index_info(idx.name))='name'"""
    ).fetchone()
    if not unique_name:
        return

    sequence = connection.execute("SELECT seq FROM sqlite_sequence WHERE name='projects'").fetchone()
    connection.execute(PROJECTS_SCHEMA.format(table="projects_without_unique_name"))
    columns = ",".join(
        row["name"]
        for row in connection.execute("PRAGMA table_info(projects_without_unique_name)")
    )
    connection.execute(
        f"INSERT INTO projects_without_unique_name ({columns}) SELECT {columns} FROM projects"
    )
    connection.execute("DROP TABLE projects")
    connection.execute("ALTER TABLE projects_without_unique_name RENAME TO projects")
    if sequence is not None:
        # 保留历史最大 ID，避免新项目复用已删除项目的 ID。
        connection.execute("DELETE FROM sqlite_sequence WHERE name='projects'")
        connection.execute(
            "INSERT INTO sqlite_sequence(name, seq) VALUES ('projects', ?)", (sequence["seq"],)
        )


def init():
    with closing(db()) as c:
        c.executescript(SCHEMA)
        # 重建项目表期间保留按项目 ID 关联的记录。
        c.execute("PRAGMA foreign_keys = OFF")
        c.execute("BEGIN IMMEDIATE")
        columns = {row[1] for row in c.execute("PRAGMA table_info(projects)")}
        migrations = {
            "is_git": "ALTER TABLE projects ADD COLUMN is_git INTEGER NOT NULL DEFAULT 1",
            "runtime": "ALTER TABLE projects ADD COLUMN runtime TEXT NOT NULL DEFAULT 'python'",
            "python_executable": "ALTER TABLE projects ADD COLUMN python_executable TEXT DEFAULT 'python3'",
            "venv_path": "ALTER TABLE projects ADD COLUMN venv_path TEXT DEFAULT '.venv'",
            "requirements_file": "ALTER TABLE projects ADD COLUMN requirements_file TEXT DEFAULT 'requirements.txt'",
            "auto_install_dependencies": "ALTER TABLE projects ADD COLUMN auto_install_dependencies INTEGER NOT NULL DEFAULT 1",
            "node_version": "ALTER TABLE projects ADD COLUMN node_version TEXT DEFAULT ''",
            "node_dependency_command": "ALTER TABLE projects ADD COLUMN node_dependency_command TEXT DEFAULT ''",
            "subprojects_enabled": "ALTER TABLE projects ADD COLUMN subprojects_enabled INTEGER NOT NULL DEFAULT 0",
            "subprojects": "ALTER TABLE projects ADD COLUMN subprojects TEXT DEFAULT ''",
        }
        for column, statement in migrations.items():
            if column not in columns:
                c.execute(statement)
        migrate_project_names(c)
        binding_columns = {row[1] for row in c.execute("PRAGMA table_info(requirement_project_bindings)")}
        if "subproject" not in binding_columns:
            c.execute("ALTER TABLE requirement_project_bindings ADD COLUMN subproject TEXT NOT NULL DEFAULT ''")
        process_columns = {row[1] for row in c.execute("PRAGMA table_info(process_state)")}
        if "subproject" not in process_columns:
            c.execute("ALTER TABLE process_state ADD COLUMN subproject TEXT DEFAULT ''")
        c.commit()


init()
with closing(db()) as connection:
    operation_log.migrate(connection)
app.extensions["audit_user_operation"] = audit
init_issue_management(app, DATA_DIR, socketio, DB_PATH)
if __name__ == "__main__":
    threading.Thread(target=monitor, daemon=True).start()
    socketio.run(app, host="::", port=int(os.environ.get("PORT", 22993)), debug=False)
