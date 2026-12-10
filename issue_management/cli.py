"""Execute Feishu CLI commands and classify remote failures."""

import json
import logging
import os
import subprocess
import time

logger = logging.getLogger(__name__)


class SyncError(RuntimeError):
    def __init__(self, message, *, uncertain=False):
        super().__init__(message)
        self.uncertain = uncertain


def run_cli(arguments, cwd, domain="base", identity="user"):
    operation = (
        "处理群链接"
        if domain == "api" or arguments[:2] == ["chats", "link"]
        else "建群"
        if arguments[0] == "+chat-create"
        else "邀请群成员"
        if arguments[0] == "chat.members"
        else "更新"
        if arguments[0] == "+record-batch-update"
        else "下载附件"
        if arguments[0] == "+record-download-attachment"
        else "读取"
    )
    executable = os.environ.get("RELEASE_LITE_LARK_CLI", "lark-cli")
    env = {
        **os.environ,
        "LARKSUITE_CLI_NO_UPDATE_NOTIFIER": "1",
        "LARKSUITE_CLI_NO_SKILLS_NOTIFIER": "1",
    }
    started = time.monotonic()
    try:
        result = subprocess.run(
            [executable, domain, *arguments, "--as", identity],
            cwd=cwd,
            capture_output=True,
            text=True,
            timeout=90,
            env=env,
        )
    except FileNotFoundError as exc:
        raise SyncError(
            "飞书连接未配置，请联系管理员"
        ) from exc
    except subprocess.TimeoutExpired as exc:
        raise SyncError(f"飞书{operation}超时，请稍后重试。", uncertain=True) from exc
    finally:
        logger.info("Feishu CLI domain=%s command=%s duration=%.2fs",
                    domain, arguments[0], time.monotonic() - started)
    try:
        payload = json.loads(result.stdout if result.returncode == 0 else result.stderr)
        if not isinstance(payload, dict):
            raise ValueError("Unexpected CLI response")
    except ValueError as exc:
        raise SyncError(
            "飞书响应异常，请检查连接与登录状态", uncertain=True
        ) from exc
    if result.returncode != 0 or payload.get("ok") is False:
        error = payload.get("error") or {}
        if not isinstance(error, dict):
            error = {}
        if error.get("type") == "authorization" or error.get("missing_scopes"):
            if arguments[:2] == ["chats", "link"]:
                raise SyncError("无法获取入群链接，请检查飞书登录状态与群分享权限")
            if domain == "api":
                raise SyncError(
                    "群操作权限不足，请检查飞书登录状态与对应接口权限"
                )
            if domain == "im":
                if arguments[0] == "chat.members":
                    raise SyncError(
                        "无法邀请群成员，请检查飞书登录状态与邀请权限"
                    )
                raise SyncError(
                    "无法创建群聊，请检查飞书登录状态与建群权限"
                )
            raise SyncError(
                "飞书登录失效或权限不足，请重新授权"
            )
        if error.get("type") == "network":
            raise SyncError("无法连接飞书，请检查网络后重试", uncertain=True)
        raise SyncError(f"飞书{operation}失败，请检查登录状态与访问权限")
    return payload
