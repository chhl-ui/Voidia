"""Zemax 常驻 ZOS-API 薄 CLI 客户端。

特点：
- 默认直连已运行的常驻守护进程（毫秒级热响应，零冷启动）；
- 统一支持 --json 输出供 PRTS / 脚本解析，默认输出紧凑易读表格；
- 不在任何失败路径误杀用户既有 OpticStudio GUI 进程。
"""

from __future__ import annotations

import argparse
import ctypes
import json
import os
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from typing import Any

# Keep this a pure HTTP client. Importing the `zemax_control` package would
# execute its __init__ (connection -> clr/pythonnet/.NET diagnostics pipes),
# which a restricted local sandbox denies. daemon.py has the same default;
# keep the value in sync without importing the package.
DEFAULT_ENDPOINT_PATH = os.path.join(r"C:\voidia-workspace", ".zemax-daemon.endpoint.json")

DEFAULT_VENV_PYTHON = r"C:\Users\Administrator\.venvs\zemax-api\Scripts\python.exe"


def read_endpoint(endpoint_path: str) -> dict[str, Any] | None:
    try:
        with open(endpoint_path, "r", encoding="utf-8") as fh:
            data = json.load(fh)
        if not isinstance(data, dict):
            return None
        if not data.get("host") or not data.get("port") or not data.get("token"):
            return None
        return data
    except Exception:
        return None


def http_rpc(
    ep: dict[str, Any],
    method: str,
    path: str,
    body: dict[str, Any] | None = None,
    timeout: float = 300.0,
) -> tuple[int, dict[str, Any]]:
    url = f"http://{ep['host']}:{int(ep['port'])}{path}"
    data = None
    headers = {
        "Authorization": f"Bearer {ep['token']}",
        "Accept": "application/json",
    }
    if body is not None:
        data = json.dumps(body, ensure_ascii=False).encode("utf-8")
        headers["Content-Type"] = "application/json; charset=utf-8"
    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            raw = resp.read().decode("utf-8")
            return int(resp.status), json.loads(raw)
    except urllib.error.HTTPError as err:
        try:
            raw = err.read().decode("utf-8", errors="replace")
            try:
                parsed = json.loads(raw)
            except Exception:
                parsed = {"ok": False, "error": raw or str(err)}
            return int(err.code), parsed
        finally:
            try:
                err.close()
            except Exception:
                pass


def probe_running(endpoint_path: str, timeout: float = 2.0) -> tuple[dict[str, Any] | None, dict[str, Any] | None]:
    ep = read_endpoint(endpoint_path)
    if ep is None:
        return None, None
    try:
        code, data = http_rpc(ep, "GET", "/health", timeout=timeout)
        if code == 200 and data.get("ok"):
            return ep, data
    except Exception:
        pass
    return ep, None


def _resolve_python() -> str:
    # Prefer the invoking interpreter (so owner-configured pythonExe is respected);
    # fall back to DEFAULT_VENV_PYTHON only when needed.
    if sys.executable and os.path.isfile(sys.executable):
        return sys.executable
    if os.path.isfile(DEFAULT_VENV_PYTHON):
        return DEFAULT_VENV_PYTHON
    return sys.executable


def _pid_alive(pid: int) -> bool:
    if not isinstance(pid, int) or pid <= 0:
        return False
    if os.name == "nt":
        PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
        STILL_ACTIVE = 259
        handle = ctypes.windll.kernel32.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, False, pid)
        if not handle:
            return False
        try:
            code = ctypes.c_ulong(0)
            if not ctypes.windll.kernel32.GetExitCodeProcess(handle, ctypes.byref(code)):
                return False
            return code.value == STILL_ACTIVE
        finally:
            ctypes.windll.kernel32.CloseHandle(handle)
    try:
        os.kill(pid, 0)
        return True
    except OSError:
        return False


def cmd_start(ns: argparse.Namespace) -> tuple[int, dict[str, Any]]:
    ep, live = probe_running(ns.endpoint)
    if live is not None:
        cur_mode = live.get("mode")
        if cur_mode != ns.mode:
            return 2, {
                "ok": False,
                "error": f"常驻服务已在 {cur_mode} 模式运行 (pid={live.get('pid')})，请先执行 stop 再切换到 {ns.mode}",
                "health": live,
            }
        return 0, {"ok": True, "reused": True, "endpoint": ns.endpoint, "health": live}

    # 清理失效的陈旧端点文件
    if ep is not None:
        try:
            os.remove(ns.endpoint)
        except Exception:
            pass

    daemon_py = os.path.join(os.path.dirname(os.path.abspath(__file__)), "daemon.py")
    log_path = f"{ns.endpoint}.log"
    os.makedirs(os.path.dirname(os.path.abspath(ns.endpoint)), exist_ok=True)
    cmd = [
        _resolve_python(),
        daemon_py,
        "--mode", ns.mode,
        "--instance", str(ns.instance),
        "--endpoint", os.path.abspath(ns.endpoint),
        "--idle-timeout", str(ns.idle_timeout),
    ]
    for root in (ns.allow_write_root or []):
        cmd.extend(["--allow-write-root", root])
    if getattr(ns, "readonly", False):
        cmd.append("--readonly")
        if getattr(ns, "readonly_snapshot", None):
            cmd.extend(["--readonly-snapshot", os.path.abspath(ns.readonly_snapshot)])
        if getattr(ns, "readonly_probe", None):
            cmd.extend(["--readonly-probe", os.path.abspath(ns.readonly_probe)])

    creationflags = 0
    if os.name == "nt":
        creationflags = (
            getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0)
            | getattr(subprocess, "DETACHED_PROCESS", 0)
            | getattr(subprocess, "CREATE_NO_WINDOW", 0)
        )

    t0 = time.perf_counter()
    with open(log_path, "wb") as log_fh:
        proc = subprocess.Popen(
            cmd,
            stdin=subprocess.DEVNULL,
            stdout=log_fh,
            stderr=log_fh,
            close_fds=True,
            creationflags=creationflags,
        )

    deadline = time.time() + float(ns.timeout)
    while time.time() < deadline:
        rc = proc.poll()
        if rc is not None:
            tail = ""
            try:
                with open(log_path, "r", encoding="utf-8", errors="replace") as fh:
                    tail = fh.read()[-1200:].strip()
            except Exception:
                pass
            return 1, {"ok": False, "error": f"守护进程启动失败 (exit={rc})", "log": tail}
        _, live = probe_running(ns.endpoint, timeout=1.5)
        if live is not None:
            wall_ms = round((time.perf_counter() - t0) * 1000.0, 2)
            return 0, {
                "ok": True,
                "reused": False,
                "start_wall_ms": wall_ms,
                "endpoint": os.path.abspath(ns.endpoint),
                "health": live,
            }
        time.sleep(0.2)

    # Timed out waiting for readiness: stop only the daemon process this call
    # spawned. Otherwise a failed start leaves an owned instance behind while
    # the host has no endpoint to confirm or clean it up.
    try:
        if proc.poll() is None:
            proc.terminate()
            try:
                proc.wait(timeout=5.0)
            except Exception:
                proc.kill()
    except Exception:
        pass
    return 1, {"ok": False, "error": f"等待守护进程就绪超时 ({ns.timeout}s)，日志见 {log_path}"}


def _require_endpoint(endpoint_path: str) -> dict[str, Any]:
    ep = read_endpoint(endpoint_path)
    if ep is None:
        raise RuntimeError(f"未发现运行中的 Zemax 守护进程（缺少 {endpoint_path}）；请先运行 zemax-cli start")
    return ep


def _parse_kv_pairs(pairs: list[str] | None) -> dict[str, Any]:
    out: dict[str, Any] = {}
    for item in pairs or []:
        if "=" not in item:
            raise ValueError(f"参数格式应为 key=value，收到: {item}")
        k, v = item.split("=", 1)
        k = k.strip()
        if not k:
            raise ValueError(f"参数名不能为空: {item}")
        low = v.strip().lower()
        if low in ("true", "on", "yes"):
            out[k] = True
        elif low in ("false", "off", "no"):
            out[k] = False
        else:
            try:
                out[k] = int(v) if v.strip().isdigit() else float(v)
            except ValueError:
                out[k] = v
    return out


def _print_human(cmd: str, data: dict[str, Any]) -> None:
    if not data.get("ok"):
        sys.stderr.write(f"[zemax-cli] ERROR: {data.get('error', 'unknown error')}\n")
        if data.get("log"):
            sys.stderr.write(f"{data['log']}\n")
        return

    if cmd == "start":
        h = data.get("health") or {}
        tag = "复用已有常驻实例" if data.get("reused") else f"已启动新常驻实例 (wall={data.get('start_wall_ms')}ms, connect={h.get('connect_ms')}ms)"
        print(f"[zemax] {tag} | pid={h.get('pid')} mode={h.get('mode')} version={h.get('connection', {}).get('version')}")
        return

    if cmd == "status":
        sys_info = data.get("system") or {}
        print(
            f"[zemax] running pid={data.get('pid')} mode={data.get('mode')} "
            f"uptime={data.get('uptime_sec')}s reqs={data.get('requests')} "
            f"connect_ms={data.get('connect_ms')} rpc_ms={data.get('rpc_ms')}"
        )
        if sys_info:
            print(
                f"  system: {sys_info.get('system_name') or '(unnamed)'} | "
                f"rows={sys_info.get('lde_rows')} | needs_save={sys_info.get('needs_save')} | "
                f"file={sys_info.get('system_file') or '(unsaved)'}"
            )
        return

    if cmd == "inspect":
        if "summary" in data:
            s = data["summary"]
            print(f"System: {s.get('system_name')} | mode={s.get('mode')} | rows={s.get('lde_rows')} | file={s.get('system_file')}")
        if "lde" in data:
            lde = data["lde"]
            print(f"LDE ({lde.get('total_rows')} surfaces):")
            print(f"{'Row':>3}  {'Type':<14}  {'Radius':>12}  {'Thickness':>12}  {'Glass':<12}  {'SemiDia':>10}  Comment")
            for row in lde.get("surfaces", []):
                print(
                    f"{row['row']:>3}  {str(row['type'])[:14]:<14}  {row['radius']:>12.4g}  "
                    f"{row['thickness']:>12.4g}  {str(row['glass'])[:12]:<12}  {row['semi_diameter']:>10.4g}  {row.get('comment', '')}"
                )
        if "mfe" in data:
            mfe = data["mfe"]
            print(f"MFE ({mfe.get('total_operands')} operands):")
            for op in mfe.get("operands", []):
                print(f"  #{op['row']:>3} {op['type']:<8} target={op['target']} weight={op['weight']} value={op['value']}")
        return

    if cmd == "run":
        if data.get("stdout"):
            sys.stdout.write(data["stdout"])
            if not data["stdout"].endswith("\n"):
                sys.stdout.write("\n")
        if data.get("stderr"):
            sys.stderr.write(data["stderr"])
        if data.get("result"):
            print(f"[result] {json.dumps(data['result'], ensure_ascii=False)}")
        print(f"[zemax] run ok ({data.get('elapsed_ms')}ms, rpc={data.get('rpc_ms')}ms)")
        return

    print(json.dumps(data, ensure_ascii=False, indent=2))


def main(argv: list[str] | None = None) -> int:
    raw_argv = list(sys.argv[1:] if argv is None else argv)
    # --json is documented as a global option, but users and older skills
    # often put it after the subcommand. Accept it in either position.
    if "--json" in raw_argv:
        raw_argv = ["--json"] + [a for a in raw_argv if a != "--json"]
    parser = argparse.ArgumentParser(prog="zemax-cli", description="Zemax 常驻 ZOS-API 薄 CLI")
    parser.add_argument("--endpoint", default=DEFAULT_ENDPOINT_PATH, help="守护进程端点文件路径")
    parser.add_argument("--json", action="store_true", help="输出紧凑 JSON")
    sub = parser.add_subparsers(dest="cmd", required=True)

    p_start = sub.add_parser("start", help="启动或复用常驻 ZOS-API 守护进程")
    p_start.add_argument("--mode", choices=("standalone", "extension"), default="standalone")
    p_start.add_argument("--instance", type=int, default=0)
    p_start.add_argument("--idle-timeout", type=float, default=1800.0)
    p_start.add_argument("--timeout", type=float, default=60.0)
    p_start.add_argument("--allow-write-root", action="append", default=None)
    p_start.add_argument("--readonly", action="store_true")
    p_start.add_argument("--readonly-snapshot", default=None)
    p_start.add_argument("--readonly-probe", default=None)

    sub.add_parser("status", help="查看守护进程与当前光学系统状态")

    p_open = sub.add_parser("open", help="打开 .zmx 镜头文件")
    p_open.add_argument("path")

    p_new = sub.add_parser("new", help="创建新光学系统")
    p_new.add_argument("--mode", choices=("Sequential", "NonSequential"), default="Sequential")

    p_insp = sub.add_parser("inspect", help="查看当前系统摘要 / LDE / MFE")
    p_insp.add_argument("what", nargs="?", choices=("summary", "lde", "mfe", "all"), default="summary")
    p_insp.add_argument("--max-rows", type=int, default=100)

    p_set = sub.add_parser("set-surface", help="修改指定表面参数或优化变量")
    p_set.add_argument("row", type=int)
    p_set.add_argument("--radius", type=float, default=None)
    p_set.add_argument("--thickness", type=float, default=None)
    p_set.add_argument("--conic", type=float, default=None)
    p_set.add_argument("--glass", default=None)
    p_set.add_argument("--comment", default=None)
    p_set.add_argument("--semi-diameter", type=float, default=None)
    p_set.add_argument("--var", action="append", default=None, help="例如 radius=on thickness=off")

    p_save = sub.add_parser("save", help="保存或另存为 .zmx（受工作区写路径守卫）")
    p_save.add_argument("path", nargs="?", default=None)

    p_close = sub.add_parser("close", help="关闭当前系统（默认不静默保存）")
    p_close.add_argument("--save", action="store_true")

    p_run = sub.add_parser("run", help="在常驻热会话内执行 Python 光学脚本或内联代码")
    p_run.add_argument("script", nargs="?", default=None, help="Python 脚本路径")
    p_run.add_argument("-c", "--code", default=None, help="单行内联 Python 代码片段")
    p_run.add_argument("--stdin", action="store_true", help="从标准输入读取多行 Python 代码")
    p_run.add_argument("--arg", action="append", default=None, help="透传给脚本 args 字典的 key=value")
    p_run.add_argument("--args-json", default=None, help="透传给脚本 args 字典的 JSON 对象（精确保留类型）")
    p_run.add_argument("--timeout", type=float, default=300.0, help="脚本执行超时秒数（1..3600，默认 300）")

    sub.add_parser("close-tool", help="取消并关闭当前占用的 ZOS-API 工具句柄（无需重启守护进程）")

    sub.add_parser("first-order", help="只读守护：打开固定快照并执行固定探针")

    p_stop = sub.add_parser("stop", help="优雅关停常驻守护进程并释放自身 ZOS 句柄")
    p_stop.add_argument("--timeout", type=float, default=15.0)

    ns = parser.parse_args(raw_argv)

    try:
        if ns.cmd == "start":
            rc, data = cmd_start(ns)
        elif ns.cmd == "status":
            _, live = probe_running(ns.endpoint, timeout=3.0)
            if live is None:
                rc, data = 1, {"ok": False, "running": False, "endpoint": ns.endpoint}
            else:
                rc, data = 0, live
        elif ns.cmd == "stop":
            ep, live = probe_running(ns.endpoint, timeout=2.0)
            if live is None:
                if ep is not None:
                    try:
                        os.remove(ns.endpoint)
                    except Exception:
                        pass
                rc, data = 0, {"ok": True, "stopped": False, "note": "not running"}
            else:
                daemon_pid = int(ep.get("pid") or live.get("pid") or 0)
                code, resp = http_rpc(ep, "POST", "/shutdown", {}, timeout=10.0)
                deadline = time.time() + float(ns.timeout)
                while time.time() < deadline and (os.path.exists(ns.endpoint) or _pid_alive(daemon_pid)):
                    time.sleep(0.1)
                exited = not _pid_alive(daemon_pid)
                endpoint_removed = not os.path.exists(ns.endpoint)
                rc = 0 if (code == 200 and exited and endpoint_removed) else 1
                data = {
                    **resp,
                    "endpoint_removed": endpoint_removed,
                    "process_exited": exited,
                }
        else:
            ep = _require_endpoint(ns.endpoint)
            if ns.cmd == "open":
                code, data = http_rpc(ep, "POST", "/open", {"path": os.path.abspath(ns.path)})
            elif ns.cmd == "new":
                code, data = http_rpc(ep, "POST", "/new", {"mode": ns.mode})
            elif ns.cmd == "inspect":
                q = urllib.parse.urlencode({"what": ns.what, "max_rows": ns.max_rows})
                code, data = http_rpc(ep, "GET", f"/inspect?{q}")
            elif ns.cmd == "set-surface":
                vars_map = _parse_kv_pairs(ns.var)
                payload: dict[str, Any] = {
                    "row": ns.row,
                    "radius": ns.radius,
                    "thickness": ns.thickness,
                    "conic": ns.conic,
                    "glass": ns.glass,
                    "comment": ns.comment,
                    "semi_diameter": ns.semi_diameter,
                    **({"vars": {k: bool(v) for k, v in vars_map.items()}} if vars_map else {}),
                }
                code, data = http_rpc(ep, "POST", "/set-surface", payload)
            elif ns.cmd == "save":
                code, data = http_rpc(ep, "POST", "/save", {"path": os.path.abspath(ns.path) if ns.path else None})
            elif ns.cmd == "close":
                code, data = http_rpc(ep, "POST", "/close", {"save": bool(ns.save)})
            elif ns.cmd == "close-tool":
                code, data = http_rpc(ep, "POST", "/close-tool", {})
            elif ns.cmd == "run":
                if not (1.0 <= float(ns.timeout) <= 3600.0):
                    raise ValueError("--timeout 必须在 1..3600 秒之间")
                script_args = _parse_kv_pairs(ns.arg)
                if ns.args_json is not None:
                    parsed_args = json.loads(ns.args_json)
                    if not isinstance(parsed_args, dict):
                        raise ValueError("--args-json 必须是 JSON 对象")
                    script_args.update(parsed_args)
                inline_code = sys.stdin.read() if ns.stdin else ns.code
                payload = {
                    **({"script_path": os.path.abspath(ns.script)} if ns.script else {}),
                    **({"code": inline_code} if inline_code else {}),
                    "args": script_args,
                    "timeout_sec": float(ns.timeout),
                }
                code, data = http_rpc(ep, "POST", "/run", payload, timeout=float(ns.timeout) + 5.0)
            elif ns.cmd == "first-order":
                code, data = http_rpc(ep, "POST", "/first-order", {})
            else:
                code, data = 400, {"ok": False, "error": f"unknown command: {ns.cmd}"}
            rc = 0 if (code == 200 and data.get("ok")) else 1
    except Exception as exc:
        rc = 1
        data = {"ok": False, "error": str(exc)}

    if ns.json:
        print(json.dumps(data, ensure_ascii=False))
    else:
        _print_human(ns.cmd, data)
    return rc


if __name__ == "__main__":
    raise SystemExit(main())
