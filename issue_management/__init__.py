from flask import Blueprint, current_app, jsonify, request, send_file

from .service import IssueBusyError, IssueService, SyncError, parse_date_range
from .preferences import PreferenceStore
from .scheduled_fixes import ScheduledBugFixes


blueprint = Blueprint(
    "issue_management",
    __name__,
    template_folder="templates",
    static_folder="static",
    static_url_path="/issue-management/static",
)


def init_app(app, data_dir):
    service = IssueService(data_dir / "issues")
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
        service.query(kind, request.args, page, status_only=request.args.get("status_only") == "1")
    )


@blueprint.post("/api/issues/sync")
def issue_sync():
    # 仅刷新本地缓存，不向飞书写入任何记录或视图配置。
    service = current_app.extensions["issue_management"]
    kind = request.args.get("kind", "overview")
    if kind not in ("overview", "requirements", "bugs"):
        return jsonify(error="不支持的同步范围"), 400
    date_range = parse_date_range(request.args)
    include_family = kind == "requirements" and request.args.get("include_family") == "1"
    sync_id = service.start_sync(
        date_range, include_requirement_context=include_family, kind=kind
    )
    if not sync_id:
        raise IssueBusyError("正在同步或更新数据，请稍后重试")
    return jsonify({**service.status(date_range, include_family, kind), "sync_id": sync_id})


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
    return uncached_json(result)


@blueprint.put("/api/issues/requirements/<record_id>/priority")
def update_requirement_priority(record_id):
    payload = json_payload("需求优先级参数格式不正确")
    return jsonify(
        current_app.extensions["issue_management"].set_requirement_priority(
            record_id, payload.get("priority")
        )
    )


@blueprint.post("/api/issues/requirements/submit-testing")
def submit_requirements():
    payload = json_payload("提测参数格式不正确")
    return jsonify(
        current_app.extensions["issue_management"].submit_requirements(payload.get("records"))
    )


@blueprint.post("/api/issues/requirements/status")
def update_requirement_statuses():
    payload = json_payload("状态更新参数格式不正确")
    return jsonify(
        current_app.extensions["issue_management"].update_requirement_statuses(
            payload.get("records"), payload.get("status")
        )
    )


@blueprint.post("/api/issues/bugs/<record_id>/status")
def update_bug_status(record_id):
    payload = json_payload("状态更新参数格式不正确")
    return jsonify(
        current_app.extensions["issue_management"].update_bug_status(
            record_id,
            payload.get("status"),
            payload.get("expected_status"),
        )
    )


@blueprint.post("/api/issues/bugs/status")
def update_bug_statuses():
    payload = json_payload("状态更新参数格式不正确")
    return jsonify(
        current_app.extensions["issue_management"].update_bug_statuses(
            payload.get("records"),
            payload.get("status"),
        )
    )


@blueprint.post("/api/issues/bugs/<record_id>/discussion")
def create_bug_discussion(record_id):
    return jsonify(current_app.extensions["issue_management"].create_bug_discussion(record_id))


@blueprint.get("/api/issues/bugs/scheduled-fixes")
def scheduled_bug_fixes():
    return uncached_json(current_app.extensions["issue_management"].scheduled_fixes.state())


@blueprint.route("/api/issues/bugs/<record_id>/scheduled-fix", methods=["PUT", "DELETE"])
def schedule_bug_fix(record_id):
    scheduler = current_app.extensions["issue_management"].scheduled_fixes
    if request.method == "DELETE":
        result = scheduler.cancel(record_id)
    else:
        payload = json_payload("定时修复参数格式不正确")
        result = scheduler.schedule(
            record_id, payload.get("minutes"), payload.get("expected_status")
        )
    return uncached_json(result)


@blueprint.post("/api/issues/requirements/<record_id>/discussion")
def create_requirement_discussion(record_id):
    return jsonify(
        current_app.extensions["issue_management"].create_requirement_discussion(record_id)
    )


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


@blueprint.route("/api/issues/auto-sync-settings", methods=["GET", "PUT"])
def issue_auto_sync_settings():
    payload = json_payload("自动同步设置格式不正确") if request.method == "PUT" else None
    try:
        return uncached_json(
            current_app.extensions["issue_preferences"].auto_sync_configuration(payload)
        )
    except OSError:
        return jsonify(error="自动同步设置读取或保存失败，请重试"), 503


@blueprint.route("/api/issues/preferences/<kind>", methods=["GET", "PUT", "PATCH"])
def issue_preferences(kind):
    if kind not in ("overview", "requirements", "bugs"):
        return jsonify(error="不支持的页面类型"), 400
    payload = json_payload("页面配置格式不正确") if request.method in ("PUT", "PATCH") else None
    try:
        return jsonify(
            current_app.extensions["issue_preferences"].access(
                kind, payload, patch=request.method == "PATCH"
            )
        )
    except OSError:
        return jsonify(error="筛选设置读取或保存失败，请重试"), 503
