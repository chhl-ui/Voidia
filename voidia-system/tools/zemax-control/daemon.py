"""单实例常驻 ZOS-API 守护进程（本地回环 HTTP + 主线程 STA 串行调度）。

设计不变量：
1. 所有 ZOS-API / .NET 调用严格在创建连接的同一主线程串行执行，杜绝跨线程崩溃；
2. 仅绑定 127.0.0.1 随机空闲端口 + 32 字节一次性 Bearer Token，listen 成功后原子发布端点；
3. 退出严格逆序：先删端点 -> 停 HTTP -> 释放 ZOS 句柄；绝不 taskkill 用户既有 OpticStudio GUI；
4. 写路径收敛在允许工作目录（默认 C:\\voidia-workspace 与临时目录；显式传入 --allow-write-root 时仅限传入目录），严禁覆盖 Samples 或安装目录。
"""

from __future__ import annotations

import argparse
import atexit
import contextlib
import hmac
import io
import json
import math
import os
import queue
import secrets
import signal
import sys
import tempfile
import threading
import time
import traceback
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any, Callable
from urllib.parse import parse_qs, urlparse

DEFAULT_WORKSPACE = r"C:\voidia-workspace"
DEFAULT_ENDPOINT_PATH = os.path.join(DEFAULT_WORKSPACE, ".zemax-daemon.endpoint.json")
MAX_CAPTURE_CHARS = 64 * 1024
MAX_REQUEST_BODY_BYTES = 1024 * 1024
MAX_ERROR_CHARS = 16 * 1024

FORBIDDEN_WRITE_SUBSTRINGS = (
    os.path.normcase(r"\Zemax\Samples"),
    os.path.normcase(r"\ANSYS Inc"),
    os.path.normcase(r"\Program Files"),
)


def _norm_real(path: str) -> str:
    return os.path.normcase(os.path.realpath(os.path.abspath(path)))


def is_within(target: str, root: str) -> bool:
    t = _norm_real(target)
    r = _norm_real(root)
    try:
        return os.path.commonpath([t, r]) == r
    except ValueError:
        return False


def _sanitize_json(obj: Any) -> Any:
    """把 Python / .NET / numpy 值递归规整为严格 JSON 可序列化对象。"""
    if obj is None or isinstance(obj, (bool, int, str)):
        return obj
    if isinstance(obj, float):
        if math.isnan(obj) or math.isinf(obj):
            return str(obj)
        return obj
    if isinstance(obj, dict):
        return {str(k): _sanitize_json(v) for k, v in obj.items()}
    if isinstance(obj, (list, tuple, set)):
        return [_sanitize_json(v) for v in obj]
    # 兼容 numpy 标量/数组
    if hasattr(obj, "item") and callable(getattr(obj, "item")):
        try:
            return _sanitize_json(obj.item())
        except Exception:
            pass
    if hasattr(obj, "tolist") and callable(getattr(obj, "tolist")):
        try:
            return _sanitize_json(obj.tolist())
        except Exception:
            pass
    return str(obj)


class PathPolicy:
    """写路径守卫：允许读取外部样例，禁止写入受保护目录或工作区之外。"""

    def __init__(self, write_roots: list[str] | None = None):
        roots = write_roots or [DEFAULT_WORKSPACE, tempfile.gettempdir()]
        self.write_roots = [os.path.abspath(r) for r in roots if r]

    def check_write(self, raw_path: str) -> str:
        if not raw_path or not isinstance(raw_path, str):
            raise ValueError("保存路径不能为空")
        abs_path = os.path.abspath(raw_path)
        norm = _norm_real(abs_path)
        for bad in FORBIDDEN_WRITE_SUBSTRINGS:
            if bad in norm:
                raise PermissionError(f"禁止写入受保护目录: {abs_path}")
        if not any(is_within(abs_path, root) for root in self.write_roots):
            allowed = ", ".join(self.write_roots)
            raise PermissionError(f"写路径越出允许工作目录 ({allowed}): {abs_path}")
        return abs_path


class ZemaxDaemonState:
    """主线程独占持有的 ZOS-API 会话状态。"""

    def __init__(
        self,
        connection_factory: Callable[[], Any],
        mode: str = "standalone",
        instance_id: int = 0,
        path_policy: PathPolicy | None = None,
    ):
        self._connection_factory = connection_factory
        self.mode = mode
        self.instance_id = int(instance_id)
        self.path_policy = path_policy or PathPolicy()
        self.conn: Any = None
        self.connect_info: dict[str, Any] = {}
        self.system: Any = None
        self.started_at = time.time()
        self.connect_ms: float = 0.0
        self.last_activity = self.started_at
        self.request_count = 0

    def start_connection(self) -> dict[str, Any]:
        t0 = time.perf_counter()
        self.conn = self._connection_factory()
        try:
            self.connect_info = self.conn.connect(mode=self.mode, instance_id=self.instance_id)
        except TypeError:
            # 兼容不带参数的旧连接器或简单假对象
            self.connect_info = self.conn.connect()
        self.connect_ms = round((time.perf_counter() - t0) * 1000.0, 2)
        # 优先绑定主系统（extension 直接挂载 GUI 当前镜头，standalone 挂载默认系统）
        if hasattr(self.conn, "primary_system"):
            try:
                self.system = self.conn.primary_system()
            except Exception:
                self.system = None
        return self.health()

    def close_connection(self) -> None:
        self.system = None
        if self.conn is not None:
            try:
                self.conn.disconnect()
            except Exception:
                pass
            self.conn = None

    def _require_system(self) -> Any:
        if self.system is None:
            raise RuntimeError("当前没有打开的光学系统，请先执行 open 或 new")
        return self.system

    @staticmethod
    def _tool_type_name(tool: Any) -> str:
        if tool is None:
            return ""
        try:
            return str(tool.GetType().Name)
        except Exception:
            return type(tool).__name__

    @staticmethod
    def _same_tool(a: Any, b: Any) -> bool:
        if a is b:
            return True
        if a is None or b is None:
            return False
        # pythonnet wraps the same .NET ISystemTool in a fresh Python proxy on each property read;
        # `is` returns False even when both wrap the identical COM/Remoting instance.
        try:
            if hasattr(a, "Equals"):
                return bool(a.Equals(b))
        except Exception:
            pass
        try:
            return bool(a == b)
        except Exception:
            return False

    @staticmethod
    def _current_tool_of(sys_obj: Any) -> Any:
        if sys_obj is None:
            return None
        try:
            tools = getattr(sys_obj, "tools", None)
            if tools is None:
                return None
            return getattr(tools, "CurrentTool", None)
        except Exception:
            return None

    @classmethod
    def _describe_current_tool(cls, sys_obj: Any) -> dict[str, Any] | None:
        tool = cls._current_tool_of(sys_obj)
        if tool is None:
            return None
        info: dict[str, Any] = {"type": cls._tool_type_name(tool)}
        for attr, key in (("IsRunning", "is_running"), ("CanCancel", "can_cancel"), ("Progress", "progress")):
            try:
                info[key] = getattr(tool, attr)
            except Exception:
                pass
        return info

    @classmethod
    def _close_tool(cls, tool: Any) -> dict[str, Any]:
        cancelled = False
        closed = False
        err: str | None = None
        try:
            is_running = bool(getattr(tool, "IsRunning", False))
        except Exception:
            is_running = False
        if is_running:
            try:
                can_cancel = bool(getattr(tool, "CanCancel", True))
            except Exception:
                can_cancel = True
            if can_cancel and hasattr(tool, "Cancel"):
                try:
                    tool.Cancel()
                    cancelled = True
                    deadline = time.time() + 5.0
                    while time.time() < deadline:
                        try:
                            if not bool(getattr(tool, "IsRunning", False)):
                                break
                        except Exception:
                            break
                        time.sleep(0.05)
                except Exception as exc:
                    err = f"cancel failed: {exc}"
        if hasattr(tool, "Close"):
            try:
                res = tool.Close()
                closed = True if res is None else bool(res)
            except Exception as exc:
                err = f"{err}; close failed: {exc}" if err else f"close failed: {exc}"
        out: dict[str, Any] = {"type": cls._tool_type_name(tool), "cancelled": cancelled, "closed": closed}
        if err:
            out["error"] = err
        return out

    def close_current_tool(self) -> dict[str, Any]:
        sys_obj = self._require_system()
        tool = self._current_tool_of(sys_obj)
        if tool is None:
            return {"ok": True, "had_tool": False}
        info = self._close_tool(tool)
        return _sanitize_json({"ok": bool(info.get("closed")), "had_tool": True, **info})

    def health(self) -> dict[str, Any]:
        sys_info = None
        current_tool = None
        if self.system is not None:
            try:
                sys_info = self.system.get_info()
            except Exception as exc:
                sys_info = {"error": str(exc)}
            current_tool = self._describe_current_tool(self.system)
        return _sanitize_json({
            "ok": True,
            "connected": bool(self.conn is not None and self.conn.is_connected()),
            "mode": self.mode,
            "instance_id": self.instance_id,
            "pid": os.getpid(),
            "connect_ms": self.connect_ms,
            "uptime_sec": round(time.time() - self.started_at, 2),
            "requests": self.request_count,
            "connection": self.connect_info,
            "system": sys_info,
            "current_tool": current_tool,
        })

    def open_file(self, path: str) -> dict[str, Any]:
        if not path or not isinstance(path, str):
            raise ValueError("path 不能为空")
        abs_path = os.path.abspath(path)
        if not os.path.exists(abs_path):
            raise FileNotFoundError(f"镜头文件不存在: {abs_path}")
        if self.mode == "extension" and self.system is not None and hasattr(self.system.system, "LoadFile"):
            loaded = self.system.system.LoadFile(abs_path, False)
            if loaded is False:
                raise RuntimeError(f"OpticStudio 加载文件失败: {abs_path}")
        else:
            self.system = self.conn.load_system(abs_path)
        return _sanitize_json({"ok": True, "system": self.system.get_info()})

    def new_system(self, sys_mode: str = "Sequential") -> dict[str, Any]:
        if sys_mode not in ("Sequential", "NonSequential"):
            raise ValueError("sys_mode 仅允许 Sequential 或 NonSequential")
        if self.mode == "extension" and self.system is not None and hasattr(self.system.system, "New"):
            cur_mode = str(getattr(self.system, "mode", "") or "")
            if cur_mode and sys_mode not in cur_mode:
                raise ValueError(f"extension 模式无法把当前 {cur_mode} 主系统直接新建为 {sys_mode}，请先在 GUI 切换模式")
            self.system.system.New(False)
        else:
            self.system = self.conn.create_new_system(sys_mode)
        return _sanitize_json({"ok": True, "system": self.system.get_info()})

    def close_system(self, save: bool = False) -> dict[str, Any]:
        if self.system is None:
            return {"ok": True, "closed": False, "note": "no active system"}
        if save:
            cur_file = str(getattr(self.system, "system_file", "") or "")
            if not cur_file:
                raise ValueError("当前系统尚未命名，请先执行 save <path.zmx> 或使用 save=False 关闭")
            self.path_policy.check_write(cur_file)
        if self.mode == "extension":
            if save:
                self.system.save()
            return {"ok": True, "closed": False, "note": "extension 模式不关闭 GUI 主系统"}
        self.system.close(save=save)
        self.system = None
        return {"ok": True, "closed": True}

    def save_system(self, path: str | None = None) -> dict[str, Any]:
        sys_obj = self._require_system()
        if path:
            target = self.path_policy.check_write(path)
            os.makedirs(os.path.dirname(target), exist_ok=True)
            sys_obj.save_as(target)
            return _sanitize_json({"ok": True, "saved_to": target, "system": sys_obj.get_info()})
        cur_file = str(getattr(sys_obj, "system_file", "") or "")
        if not cur_file:
            raise ValueError("当前系统尚未命名，请提供目标保存路径 (save <path.zmx>)")
        target = self.path_policy.check_write(cur_file)
        sys_obj.save()
        return _sanitize_json({"ok": True, "saved_to": target, "system": sys_obj.get_info()})

    def inspect(self, what: str = "summary", max_rows: int = 100) -> dict[str, Any]:
        sys_obj = self._require_system()
        out: dict[str, Any] = {"ok": True, "what": what}
        if what in ("summary", "all"):
            out["summary"] = sys_obj.get_info()
        if what in ("lde", "all"):
            out["lde"] = sys_obj.get_lde_summary(max_rows=max_rows)
        if what in ("mfe", "all"):
            out["mfe"] = sys_obj.get_mfe_summary(max_rows=max_rows)
        if what not in ("summary", "lde", "mfe", "all"):
            raise ValueError(f"未知 inspect 类型: {what}（允许 summary / lde / mfe / all）")
        return _sanitize_json(out)

    def set_surface(self, payload: dict[str, Any]) -> dict[str, Any]:
        sys_obj = self._require_system()
        if "row" not in payload:
            raise ValueError("缺少参数 row")
        row = int(payload["row"])
        lde = sys_obj.lde
        kwargs: dict[str, Any] = {}
        for key in ("radius", "thickness", "semi_diameter", "conic"):
            if payload.get(key) is not None:
                kwargs[key] = float(payload[key])
        if payload.get("glass") is not None:
            kwargs["glass"] = str(payload["glass"])
        if payload.get("comment") is not None:
            kwargs["comment"] = str(payload["comment"])
        if kwargs:
            lde.set_surface(row, **kwargs)
        vars_map = payload.get("vars")
        if isinstance(vars_map, dict):
            for param, enabled in vars_map.items():
                lde.set_variable(row, str(param), bool(enabled))
        return _sanitize_json({
            "ok": True,
            "surface": lde.get_surface_at(row),
            "needs_save": bool(sys_obj.needs_save),
        })

    def run_script(self, payload: dict[str, Any]) -> dict[str, Any]:
        script_path = payload.get("script_path")
        inline_code = payload.get("code")
        args = payload.get("args") or {}
        if not isinstance(args, dict):
            raise ValueError("args 必须是对象")
        if bool(script_path) == bool(inline_code):
            raise ValueError("必须且只能提供 script_path 或 code 之一")

        filename = "<zemax-inline>"
        if script_path:
            abs_script = os.path.abspath(str(script_path))
            if not os.path.isfile(abs_script):
                raise FileNotFoundError(f"脚本不存在: {abs_script}")
            with open(abs_script, "r", encoding="utf-8") as fh:
                source = fh.read()
            filename = abs_script
        else:
            source = str(inline_code)

        import zemax_control  # 延迟导入供热脚本直接使用 12 个模块

        tool_before = self._current_tool_of(self.system)
        result_box: dict[str, Any] = {}
        env: dict[str, Any] = {
            "__name__": "__zemax_run__",
            "__file__": filename,
            "conn": self.conn,
            "system": self.system,
            "zemax_control": zemax_control,
            "args": dict(args),
            "result": result_box,
            "keep_tool": bool(args.get("keep_tool", False)),
        }
        stdout_buf = io.StringIO()
        stderr_buf = io.StringIO()
        t0 = time.perf_counter()
        ok = True
        error_text: str | None = None
        auto_closed_tool: dict[str, Any] | None = None
        try:
            compiled = compile(source, filename, "exec")
            with contextlib.redirect_stdout(stdout_buf), contextlib.redirect_stderr(stderr_buf):
                exec(compiled, env, env)
            # 若脚本切换了当前系统（给全局变量 system 重新赋值），回写状态
            if "system" in env and env["system"] is not self.system:
                self.system = env["system"]
        except Exception:
            ok = False
            tb = traceback.format_exc()
            if len(tb) > MAX_ERROR_CHARS:
                tb = "...[error truncated]\n" + tb[-MAX_ERROR_CHARS:]
            error_text = tb
        finally:
            tool_after = self._current_tool_of(self.system)
            keep_tool = bool(env.get("keep_tool")) or bool(args.get("keep_tool", False))
            # Auto-close only tools newly opened in this call (unless keep_tool=True and no exception),
            # so previously kept async/stashed tools are never killed by an unrelated polling call.
            if tool_after is not None and not self._same_tool(tool_after, tool_before) and (not ok or not keep_tool):
                auto_closed_tool = self._close_tool(tool_after)

        elapsed_ms = round((time.perf_counter() - t0) * 1000.0, 2)
        out_s = stdout_buf.getvalue()
        err_s = stderr_buf.getvalue()
        if len(out_s) > MAX_CAPTURE_CHARS:
            out_s = out_s[:MAX_CAPTURE_CHARS] + "\n...[stdout truncated]"
        if len(err_s) > MAX_CAPTURE_CHARS:
            err_s = err_s[:MAX_CAPTURE_CHARS] + "\n...[stderr truncated]"
        return _sanitize_json({
            "ok": ok,
            "elapsed_ms": elapsed_ms,
            "stdout": out_s,
            "stderr": err_s,
            "result": env.get("result", result_box),
            **({"auto_closed_tool": auto_closed_tool} if auto_closed_tool is not None else {}),
            **({"error": error_text} if error_text is not None else {}),
        })


class ZemaxDaemonServer:
    """将 HTTP 服务端与主线程 STA 串行工作循环封装为可复用组件。"""

    def __init__(
        self,
        *,
        mode: str = "standalone",
        instance_id: int = 0,
        endpoint_path: str = DEFAULT_ENDPOINT_PATH,
        idle_timeout_sec: float = 1800.0,
        write_roots: list[str] | None = None,
        connection_factory: Callable[[], Any] | None = None,
        readonly: bool = False,
        readonly_snapshot: str | None = None,
        readonly_probe: str | None = None,
    ):
        if connection_factory is None:
            from zemax_control.connection import ZemaxConnection
            connection_factory = ZemaxConnection

        self.mode = mode
        self.instance_id = int(instance_id)
        self.endpoint_path = os.path.abspath(endpoint_path)
        self.idle_timeout_sec = float(idle_timeout_sec)
        self.token = secrets.token_hex(32)
        self.readonly = bool(readonly)
        self.readonly_snapshot = os.path.abspath(readonly_snapshot) if readonly_snapshot else None
        self.readonly_probe = os.path.abspath(readonly_probe) if readonly_probe else None
        self.state = ZemaxDaemonState(
            connection_factory=connection_factory,
            mode=mode,
            instance_id=instance_id,
            path_policy=PathPolicy(write_roots),
        )
        self._task_queue: queue.Queue[tuple[Callable[[], Any], threading.Event, dict[str, Any]]] = queue.Queue()
        self._stop_event = threading.Event()
        self._httpd: ThreadingHTTPServer | None = None
        self._http_thread: threading.Thread | None = None
        self.host = "127.0.0.1"
        self.port = 0
        self._closed = False

    def dispatch_on_main(self, fn: Callable[[], Any], timeout_sec: float = 300.0) -> Any:
        if self._stop_event.is_set():
            raise RuntimeError("守护进程正在关闭")
        done = threading.Event()
        box: dict[str, Any] = {}
        self._task_queue.put((fn, done, box))
        if not done.wait(timeout=timeout_sec):
            raise TimeoutError(f"ZOS-API 请求超时 ({timeout_sec}s)")
        if "error" in box:
            raise box["error"]
        return box.get("value")

    def request_shutdown(self) -> None:
        self._stop_event.set()

    def readonly_first_order(self) -> dict[str, Any]:
        """The only read operation exposed by a PRTS-owned read-only daemon."""
        if not self.readonly:
            raise PermissionError("first-order is only available in readonly mode")
        if not self.readonly_snapshot or not self.readonly_probe:
            raise ValueError("readonly daemon needs snapshot and probe")
        opened = self.state.open_file(self.readonly_snapshot)
        if not isinstance(opened, dict) or opened.get("ok") is not True:
            raise RuntimeError("approved snapshot open failed")
        ran = self.state.run_script({"script_path": self.readonly_probe, "args": {}})
        if not isinstance(ran, dict) or ran.get("ok") is not True:
            raise RuntimeError(str(ran.get("error", "approved probe failed"))[-2000:])
        return {"ok": True, "result": ran.get("result")}

    def _build_handler(self):
        daemon = self

        class Handler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, format: str, *args: Any) -> None:
                return  # 静默标准访问日志，避免污染父进程管道

            def _send_json(self, status: int, body: dict[str, Any]) -> None:
                raw = json.dumps(_sanitize_json(body), ensure_ascii=False).encode("utf-8")
                self.send_response(status)
                self.send_header("Content-Type", "application/json; charset=utf-8")
                self.send_header("Content-Length", str(len(raw)))
                self.send_header("Connection", "close")
                self.end_headers()
                self.wfile.write(raw)

            def _check_auth(self) -> bool:
                auth = self.headers.get("Authorization", "")
                if not auth.startswith("Bearer "):
                    self._send_json(401, {"ok": False, "error": "missing bearer token"})
                    return False
                provided = auth[len("Bearer "):].strip()
                if not hmac.compare_digest(provided, daemon.token):
                    self._send_json(401, {"ok": False, "error": "invalid bearer token"})
                    return False
                return True

            def _read_json_body(self) -> dict[str, Any]:
                length = int(self.headers.get("Content-Length", "0") or "0")
                if length < 0:
                    raise ValueError("无效的 Content-Length")
                if length > MAX_REQUEST_BODY_BYTES:
                    raise ValueError(f"请求体超过上限 ({MAX_REQUEST_BODY_BYTES} bytes)")
                if length == 0:
                    return {}
                raw = self.rfile.read(length)
                data = json.loads(raw.decode("utf-8"))
                if not isinstance(data, dict):
                    raise ValueError("JSON 请求体必须是对象")
                return data

            def _exec(self, fn: Callable[[], dict[str, Any]], timeout_sec: float = 300.0) -> None:
                try:
                    t0 = time.perf_counter()
                    res = daemon.dispatch_on_main(fn, timeout_sec=timeout_sec)
                    if isinstance(res, dict) and "rpc_ms" not in res:
                        res = {**res, "rpc_ms": round((time.perf_counter() - t0) * 1000.0, 2)}
                    self._send_json(200, res)
                except PermissionError as exc:
                    self._send_json(403, {"ok": False, "error": str(exc)})
                except FileNotFoundError as exc:
                    self._send_json(404, {"ok": False, "error": str(exc)})
                except ValueError as exc:
                    self._send_json(400, {"ok": False, "error": str(exc)})
                except Exception as exc:
                    self._send_json(500, {"ok": False, "error": str(exc)})

            def do_GET(self) -> None:
                if not self._check_auth():
                    return
                parsed = urlparse(self.path)
                if daemon.readonly and parsed.path != "/health":
                    self._send_json(403, {"ok": False, "error": "readonly daemon: route not allowed"})
                    return
                if parsed.path == "/health":
                    self._exec(lambda: daemon.state.health())
                    return
                if parsed.path == "/inspect":
                    qs = parse_qs(parsed.query)
                    what = qs.get("what", ["summary"])[0]
                    try:
                        max_rows = int(qs.get("max_rows", ["100"])[0])
                    except ValueError:
                        self._send_json(400, {"ok": False, "error": "max_rows 必须是整数"})
                        return
                    if max_rows < 1 or max_rows > 500:
                        self._send_json(400, {"ok": False, "error": "max_rows 必须在 1..500 之间"})
                        return
                    self._exec(lambda: daemon.state.inspect(what=what, max_rows=max_rows))
                    return
                self._send_json(404, {"ok": False, "error": f"unknown route: {parsed.path}"})

            def do_POST(self) -> None:
                if not self._check_auth():
                    return
                parsed = urlparse(self.path)
                try:
                    body = self._read_json_body()
                except Exception as exc:
                    self._send_json(400, {"ok": False, "error": f"invalid JSON: {exc}"})
                    return

                if daemon.readonly and parsed.path not in ("/first-order", "/shutdown"):
                    self._send_json(403, {"ok": False, "error": "readonly daemon: route not allowed"})
                    return
                if parsed.path == "/first-order":
                    self._exec(lambda: daemon.readonly_first_order())
                    return

                if parsed.path == "/open":
                    self._exec(lambda: daemon.state.open_file(str(body.get("path", ""))))
                    return
                if parsed.path == "/new":
                    self._exec(lambda: daemon.state.new_system(str(body.get("mode", "Sequential"))))
                    return
                if parsed.path == "/close":
                    self._exec(lambda: daemon.state.close_system(bool(body.get("save", False))))
                    return
                if parsed.path == "/save":
                    p = body.get("path")
                    self._exec(lambda: daemon.state.save_system(str(p) if p else None))
                    return
                if parsed.path == "/set-surface":
                    self._exec(lambda: daemon.state.set_surface(body))
                    return
                if parsed.path == "/close-tool":
                    self._exec(lambda: daemon.state.close_current_tool())
                    return
                if parsed.path == "/run":
                    raw_timeout = body.get("timeout_sec")
                    timeout_sec = 300.0
                    if raw_timeout is not None:
                        try:
                            timeout_sec = float(raw_timeout)
                        except (TypeError, ValueError):
                            self._send_json(400, {"ok": False, "error": "timeout_sec 必须是数字"})
                            return
                        if timeout_sec < 1.0 or timeout_sec > 3600.0:
                            self._send_json(400, {"ok": False, "error": "timeout_sec 必须在 1..3600 之间"})
                            return
                    self._exec(lambda: daemon.state.run_script(body), timeout_sec=timeout_sec)
                    return
                if parsed.path == "/shutdown":
                    self._send_json(200, {"ok": True, "stopping": True, "pid": os.getpid()})
                    daemon.request_shutdown()
                    return
                self._send_json(404, {"ok": False, "error": f"unknown route: {parsed.path}"})

        return Handler

    def _publish_endpoint(self) -> None:
        parent = os.path.dirname(self.endpoint_path)
        if parent:
            os.makedirs(parent, exist_ok=True)
        tmp_path = f"{self.endpoint_path}.{os.getpid()}.tmp"
        payload = {
            "version": 1,
            "host": self.host,
            "port": self.port,
            "token": self.token,
            "pid": os.getpid(),
            "mode": self.mode,
            "instance_id": self.instance_id,
            "started_at": self.state.started_at,
        }
        with open(tmp_path, "w", encoding="utf-8") as fh:
            json.dump(payload, fh, ensure_ascii=False)
        os.replace(tmp_path, self.endpoint_path)

    def _remove_endpoint(self) -> None:
        try:
            if os.path.exists(self.endpoint_path):
                # 仅删除属于本进程的端点，防止误删新实例
                try:
                    with open(self.endpoint_path, "r", encoding="utf-8") as fh:
                        cur = json.load(fh)
                    if cur.get("pid") not in (None, os.getpid()):
                        return
                except Exception:
                    pass
                os.remove(self.endpoint_path)
        except Exception:
            pass

    def start(self) -> dict[str, Any]:
        """在主线程建立 ZOS-API 连接、启动本地 HTTP 监听并原子发布端点。"""
        info = self.state.start_connection()
        self._httpd = ThreadingHTTPServer((self.host, 0), self._build_handler())
        self._httpd.daemon_threads = True
        self.port = int(self._httpd.server_address[1])
        self._http_thread = threading.Thread(target=self._httpd.serve_forever, name="zemax-http", daemon=True)
        self._http_thread.start()
        self._publish_endpoint()
        return info

    def serve_loop(self) -> None:
        """主线程 STA 串行事件循环，直到收到停机请求或空闲超时。"""
        try:
            while not self._stop_event.is_set():
                try:
                    fn, done, box = self._task_queue.get(timeout=0.5)
                except queue.Empty:
                    if self.idle_timeout_sec > 0 and (time.time() - self.state.last_activity) >= self.idle_timeout_sec:
                        self._stop_event.set()
                        break
                    continue
                try:
                    self.state.last_activity = time.time()
                    self.state.request_count += 1
                    box["value"] = fn()
                except Exception as exc:
                    box["error"] = exc
                finally:
                    done.set()
        finally:
            self.cleanup()

    def cleanup(self) -> None:
        if self._closed:
            return
        self._closed = True
        self._stop_event.set()
        # 严格逆序：先删端点 -> 停 HTTP -> 拒绝残留队列 -> 释放 ZOS 句柄
        self._remove_endpoint()
        if self._httpd is not None:
            try:
                self._httpd.shutdown()
                self._httpd.server_close()
            except Exception:
                pass
            self._httpd = None
        while True:
            try:
                _, done, box = self._task_queue.get_nowait()
                box["error"] = RuntimeError("守护进程已关闭")
                done.set()
            except queue.Empty:
                break
        self.state.close_connection()


def _drop_stdio_inheritance() -> None:
    """阻止 ZOS 子进程继承守护进程 stdout/stderr 日志句柄。

    cli.py 把日志重定向到 <endpoint>.log；ZOS-API 经 COM/.NET 启动的辅助进程
    会继承可继承句柄并在守护进程退出后继续占用日志文件，导致会话目录无法清理。
    """
    if os.name != "nt":
        return
    try:
        import ctypes
        import msvcrt

        kernel32 = ctypes.windll.kernel32
        for fd in (1, 2):
            handle = msvcrt.get_osfhandle(fd)
            if handle != -1:
                kernel32.SetHandleInformation(ctypes.c_void_p(handle), 0x1, 0)
    except Exception:
        pass


def main(argv: list[str] | None = None) -> int:
    _drop_stdio_inheritance()
    parser = argparse.ArgumentParser(description="Zemax 常驻 ZOS-API 守护进程")
    parser.add_argument("--mode", choices=("standalone", "extension"), default="standalone")
    parser.add_argument("--instance", type=int, default=0, help="extension 模式实例 ID（默认 0）")
    parser.add_argument("--endpoint", default=DEFAULT_ENDPOINT_PATH, help="端点 JSON 发布路径")
    parser.add_argument("--idle-timeout", type=float, default=1800.0, help="空闲自动释放秒数（0 为禁用）")
    parser.add_argument("--allow-write-root", action="append", default=None, help="追加允许写出的根目录")
    parser.add_argument("--readonly", action="store_true", help="只暴露 /health,/first-order,/shutdown（PRTS 专用）")
    parser.add_argument("--readonly-snapshot", default=None, help="只读模式下唯一允许打开的镜头快照")
    parser.add_argument("--readonly-probe", default=None, help="只读模式下唯一允许执行的固定探针")
    ns = parser.parse_args(argv)

    # 确保 C:\prts-workspace 在 sys.path 中以便 import zemax_control
    pkg_parent = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    if pkg_parent not in sys.path:
        sys.path.insert(0, pkg_parent)

    # When --allow-write-root is explicitly provided (e.g. by Voidia's host bridge),
    # confine writes strictly to those roots instead of silently widening to the
    # default workspace or system TEMP directory.
    if ns.allow_write_root:
        write_roots = list(ns.allow_write_root)
    else:
        write_roots = [DEFAULT_WORKSPACE, tempfile.gettempdir()]

    daemon = ZemaxDaemonServer(
        mode=ns.mode,
        instance_id=ns.instance,
        endpoint_path=ns.endpoint,
        idle_timeout_sec=ns.idle_timeout,
        write_roots=write_roots,
        readonly=ns.readonly,
        readonly_snapshot=ns.readonly_snapshot,
        readonly_probe=ns.readonly_probe,
    )
    atexit.register(daemon.cleanup)

    def _on_signal(_signum: int, _frame: Any) -> None:
        daemon.request_shutdown()

    for sig_name in ("SIGINT", "SIGTERM"):
        sig = getattr(signal, sig_name, None)
        if sig is not None:
            try:
                signal.signal(sig, _on_signal)
            except Exception:
                pass

    try:
        info = daemon.start()
        sys.stderr.write(
            f"[zemax-daemon] ready pid={os.getpid()} mode={daemon.mode} "
            f"port={daemon.port} connect_ms={info.get('connect_ms')} endpoint={daemon.endpoint_path}\n"
        )
        sys.stderr.flush()
    except Exception as exc:
        daemon.cleanup()
        sys.stderr.write(f"[zemax-daemon] startup failed: {exc}\n")
        sys.stderr.flush()
        return 1

    daemon.serve_loop()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
