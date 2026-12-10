from concurrent.futures import TimeoutError

from flask import Blueprint, current_app, jsonify, request, send_file

from .cli import SyncError
from .service import IssueBusyError, IssueService, validate_record_id
from .preferences import PreferenceStore
from .scheduled_fixes import ScheduledBugFixes
from .task_history import TaskHistory


blueprint = Blueprint(
    "issue_management",
    __name__,
    template_folder="templates",
    static_folder="static",
    static_url_path="/issue-management/static",
)


def init_app(app, data_dir, socketio, database):
    def notify_snapshot_changed(revision):
        socketio.emit("issue_snapshot_changed", {"revision": revision}, namespace="/issues")

    def notify_bug_snapshot_changed(revision, sync_id, automatic):
        socketio.emit(
            "issue_bug_snapshot_changed",
            {"revision": revision, "sync_id": sync_id, "automatic": automatic},
            namespace="/issues",
        )

    task_history = TaskHistory(database)
    app.extensions["issue_task_history"] = task_history
    service = IssueService(
        data_dir / "issues",
        on_snapshot_changed=notify_snapshot_changed,
        on_bug_snapshot_changed=notify_bug_snapshot_changed,
        task_history=task_history,
    )

    @socketio.on("connect", namespace="/issues")
    def send_snapshot_version(auth=None):
        socketio.emit(
            "issue_snapshot_changed",
            {"revision": service.snapshot_version()},
            namespace="/issues",
            to=request.sid,
        )

    preferences = PreferenceStore(data_dir / "issues")
    service.scheduled_fixes = ScheduledBugFixes(service)
    app.extensions["issue_management"] = service
    app.extensions["issue_preferences"] = preferences
    app.register_blueprint(blueprint)
    service.scheduled_fixes.start()
    service.start_auto_sync(preferences)


def json_payload(error):
    payload = request.get_json(silent=True)
    if not isinstance(payload, dict):
        raise ValueError(error)
    return payload


def uncached_json(*args, **kwargs):
    response = jsonify(*args, **kwargs)
    response.headers["Cache-Control"] = "no-store"
    return response


@blueprint.errorhandler(ValueError)
def invalid_request(exc):
    return jsonify(error=str(exc)), 400


@blueprint.errorhandler(IssueBusyError)
def issue_busy(exc):
    return jsonify(error=str(exc)), 409


@blueprint.errorhandler(SyncError)
def sync_failed(exc):
    return uncached_json(error=str(exc)), 502


@blueprint.get("/api/issues/home-summary")
def issue_home_summary():
    preferences = current_app.extensions["issue_preferences"]
    saved = preferences.access("overview")
    requirements = preferences.access("requirements")
    filters = {
        "q": saved["filters"].get("q", ""),
        "date_to_today": saved["filters"].get("date_to_today", "0"),
        "condition_filter": saved["condition_filter"],
    }
    if request.args.get("condition_filter") is not None:
        filters = request.args.to_dict()
        if "project" in request.args:
            filters["project"] = request.args.getlist("project")
    else:
        for key in ("created_from", "created_to", "date_to_today"):
            if key in request.args:
                filters[key] = request.args[key]
    return uncached_json(
        current_app.extensions["issue_management"].home_summary(
            filters, include_family=requirements["filters"].get("include_family") == "1"
        )
    )


@blueprint.get("/api/issues/data")
def issue_data():
    service = current_app.extensions["issue_management"]
    kind = request.args.get("kind", "overview")
    if kind not in ("overview", "requirements", "bugs"):
        return jsonify(error="不支持的页面类型"), 400
    try:
        page = max(1, int(request.args.get("page", 1)))
    except ValueError:
        return jsonify(error="页码必须是整数"), 400
    return uncached_json(
        service.query(
            kind,
            request.args,
            page,
            status_only=request.args.get("status_only") == "1",
            count_only=kind == "bugs" and request.args.get("count_only") == "1",
            notifications_only=kind == "bugs" and request.args.get("notifications_only") == "1",
        )
    )


def audit_request(label, details=""):
    audit = current_app.extensions.get("audit_user_operation")
    if audit is not None:
        audit(None, label, details)


@blueprint.post("/api/issues/sync")
def issue_sync():
    service = current_app.extensions["issue_management"]
    sync_id = service.start_sync()
    audit_request("手动同步需求与 Bug")
    return uncached_json(sync_id=sync_id, syncing=True)


def submit_issue_task(name, action, label, details=""):
    service = current_app.extensions["issue_management"]
    task_id, future = service.submit_business(name, action)
    audit = current_app.extensions.get("audit_user_operation")
    if audit is not None:
        operator = request.headers.get("X-Operator") or "web"

        def log_result(completed):
            fields = [details] if details else []
            try:
                result = completed.result()
            except Exception as exc:
                outcome = "结果待确认" if getattr(exc, "uncertain", False) else "失败"
            else:
                outcome = "完成"
                if result.get("updated_count") is not None:
                    fields.append(f"{result['updated_count']} 条")
                elif "created" in result and not result["created"]:
                    fields.append("使用已有群聊")
            audit(None, f"{label}{outcome}", " · ".join(fields), operator)

        future.add_done_callback(log_result)
    try:
        return uncached_json(future.result(timeout=0.5))
    except TimeoutError:
        return uncached_json(task_id=task_id), 202


@blueprint.get("/api/issues/tasks/<task_id>")
def issue_task(task_id):
    future, state = current_app.extensions["issue_management"].business_result(task_id)
    if future is None:
        return uncached_json(error="任务状态已失效，请刷新数据后检查结果"), 404
    if not future.done():
        return uncached_json(task_id=task_id, state=state), 202
    return uncached_json(future.result())


@blueprint.route("/api/issues/requirement-priorities", methods=["GET", "PUT"])
def requirement_priority_configuration():
    service = current_app.extensions["issue_management"]
    if request.method == "GET":
        result = service.requirement_priority_configuration()
    else:
        payload = json_payload("优先级配置格式不正确")
        result = service.configure_requirement_priorities(
            payload.get("levels"), payload.get("revision")
        )
    audit_request("更新需求优先级配置")
    return uncached_json(result)


@blueprint.put("/api/issues/requirements/<record_id>/priority")
def update_requirement_priority(record_id):
    payload = json_payload("需求优先级参数格式不正确")
    result = current_app.extensions["issue_management"].set_requirement_priority(
        record_id, payload.get("priority")
    )
    audit_request("修改需求优先级", record_id)
    return jsonify(result)


@blueprint.post("/api/issues/requirements/submit-testing")
def submit_requirements():
    payload = json_payload("提测参数格式不正确")
    action = current_app.extensions["issue_management"].prepare_requirement_update(
        payload.get("records"), None, submitting_testing=True,
    )
    return submit_issue_task("submit-requirements", action, "需求提测", "测试中")


@blueprint.post("/api/issues/requirements/status")
def update_requirement_statuses():
    payload = json_payload("状态更新参数格式不正确")
    action = current_app.extensions["issue_management"].prepare_requirement_update(
        payload.get("records"), payload.get("status"),
    )
    return submit_issue_task("requirement-status", action, "更新需求状态", payload["status"])


@blueprint.post("/api/issues/bugs/<record_id>/status")
def update_bug_status(record_id):
    payload = json_payload("状态更新参数格式不正确")
    action = current_app.extensions["issue_management"].prepare_bug_status_update(
        [{"id": record_id, "expected_status": payload.get("expected_status")}],
        payload.get("status"), single_id=record_id,
    )
    return submit_issue_task("bug-status", action, "更新 Bug 状态", f"{record_id} · {payload['status']}")


@blueprint.post("/api/issues/bugs/status")
def update_bug_statuses():
    payload = json_payload("状态更新参数格式不正确")
    action = current_app.extensions["issue_management"].prepare_bug_status_update(
        payload.get("records"), payload.get("status"),
    )
    return submit_issue_task("bug-status", action, "更新 Bug 状态", payload["status"])


@blueprint.post("/api/issues/bugs/<record_id>/discussion")
def create_bug_discussion(record_id):
    validate_record_id(record_id, "Bug ")
    action = current_app.extensions["issue_management"].create_bug_discussion
    return submit_issue_task("bug-discussion", lambda: action(record_id), "创建 Bug 讨论群", record_id)


@blueprint.get("/api/issues/bugs/scheduled-fixes")
def scheduled_bug_fixes():
    return uncached_json(current_app.extensions["issue_management"].scheduled_fixes.state())


@blueprint.route("/api/issues/bugs/<record_id>/scheduled-fix", methods=["PUT", "DELETE"])
def schedule_bug_fix(record_id):
    scheduler = current_app.extensions["issue_management"].scheduled_fixes
    if request.method == "DELETE":
        result = scheduler.cancel(record_id)
        audit_request("取消定时修复 Bug", record_id)
    else:
        payload = json_payload("定时修复参数格式不正确")
        result = scheduler.schedule(
            record_id, payload.get("minutes"), payload.get("expected_status")
        )
        audit_request("设置定时修复 Bug", f"{record_id} · {payload['minutes']} 分钟")
    return uncached_json(result)


@blueprint.post("/api/issues/requirements/<record_id>/discussion")
def create_requirement_discussion(record_id):
    validate_record_id(record_id, "父需求")
    action = current_app.extensions["issue_management"].create_requirement_discussion
    return submit_issue_task("requirement-discussion", lambda: action(record_id), "创建需求讨论群", record_id)


@blueprint.post("/api/issues/<kind>/<record_id>/discussion/access")
def access_discussion(kind, record_id):
    return uncached_json(
        current_app.extensions["issue_management"].access_discussion(kind, record_id)
    )


@blueprint.get("/api/issues/bugs/<record_id>/attachments/<file_token>")
def bug_attachment(record_id, file_token):
    try:
        path, mime_type = current_app.extensions["issue_management"].attachment(
            record_id, file_token
        )
        response = send_file(
            path, mimetype=mime_type, download_name=path.name, conditional=True, max_age=300
        )
        response.headers["Cache-Control"] = "private, max-age=300"
        response.headers["X-Content-Type-Options"] = "nosniff"
        return response
    except FileNotFoundError as exc:
        return uncached_json(error=str(exc)), 404


def notify_issue_sync_settings():
    socketio = current_app.extensions.get("socketio")
    if socketio is not None:
        socketio.emit("issue_sync_settings_changed", {}, namespace="/issues")


@blueprint.route("/api/issues/auto-sync-settings", methods=["GET", "PUT"])
def issue_auto_sync_settings():
    payload = json_payload("自动同步设置格式不正确") if request.method == "PUT" else None
    try:
        settings = current_app.extensions["issue_preferences"].auto_sync_configuration(payload)
        range_changed = settings.pop("range_changed")
        if payload is not None:
            if "range_months" in payload:
                audit_request("设置数据同步范围", f"最近 {settings['range_months']} 个月")
            if "interval_minutes" in payload:
                audit_request("设置自动同步间隔", f"{settings['interval_minutes']} 分钟")
        if range_changed:
            current_app.extensions["issue_management"].start_sync()
            notify_issue_sync_settings()
        return uncached_json(settings)
    except OSError:
        return jsonify(error="自动同步设置读取或保存失败，请重试"), 503


@blueprint.route("/api/issues/preferences/<kind>", methods=["GET", "PUT", "PATCH"])
def issue_preferences(kind):
    if kind not in ("overview", "requirements", "bugs"):
        return jsonify(error="不支持的页面类型"), 400
    payload = json_payload("页面配置格式不正确") if request.method in ("PUT", "PATCH") else None
    try:
        patch = request.method == "PATCH"
        result = current_app.extensions["issue_preferences"].access(kind, payload, patch=patch)
        if patch:
            audit_request("开启自动同步" if result["auto_sync"] else "关闭自动同步")
            notify_issue_sync_settings()
        return uncached_json(result)
    except OSError:
        return jsonify(error="筛选设置读取或保存失败，请重试"), 503
