"""Zemax 常驻守护进程与薄 CLI 验证套件（离线单测 + --live 真机端到端验收）。"""

from __future__ import annotations

import concurrent.futures
import json
import os
import subprocess
import sys
import tempfile
import threading
import time
import unittest
import urllib.error
import urllib.request

_PKG_PARENT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if _PKG_PARENT not in sys.path:
    sys.path.insert(0, _PKG_PARENT)

from zemax_control.cli import http_rpc, read_endpoint
from zemax_control.daemon import PathPolicy, ZemaxDaemonServer

SAMPLE_COOKE = r"D:\Program Files\ANSYS Inc\v261\Zemax OpticStudio\ZemaxData\Samples\Sequential\Objectives\Cooke 40 degree field.zmx"
CLI_CMD = os.path.join(os.path.dirname(os.path.abspath(__file__)), "zemax-cli.cmd")


class _FakeLde:
    def __init__(self, record_tid):
        self._record_tid = record_tid
        self.rows = [
            {"row": 0, "type": "Standard", "comment": "OBJ", "radius": 1e10, "thickness": 1e10, "glass": "", "semi_diameter": 0.0, "conic": 0.0},
            {"row": 1, "type": "Standard", "comment": "L1F", "radius": 22.0, "thickness": 3.2, "glass": "SK16", "semi_diameter": 9.5, "conic": 0.0},
            {"row": 2, "type": "Standard", "comment": "IMG", "radius": 1e10, "thickness": 0.0, "glass": "", "semi_diameter": 15.0, "conic": 0.0},
        ]
        self.vars: dict[tuple[int, str], bool] = {}

    @property
    def number_of_rows(self):
        return len(self.rows)

    def get_surface_at(self, row):
        self._record_tid()
        return dict(self.rows[int(row)])

    def set_surface(self, row, radius=None, thickness=None, glass=None, semi_diameter=None):
        self._record_tid()
        s = self.rows[int(row)]
        if radius is not None:
            s["radius"] = float(radius)
        if thickness is not None:
            s["thickness"] = float(thickness)
        if glass is not None:
            s["glass"] = str(glass)
        if semi_diameter is not None:
            s["semi_diameter"] = float(semi_diameter)
        return True

    def set_variable(self, row, param, value=True):
        self._record_tid()
        self.vars[(int(row), str(param))] = bool(value)
        return True


class _FakeSystem:
    def __init__(self, record_tid, file_path=""):
        self._record_tid = record_tid
        self.system_id = 1
        self.system_file = file_path
        self.system_name = os.path.basename(file_path) if file_path else "Untitled"
        self.mode = "Sequential"
        self.is_non_axial = False
        self.needs_save = False
        self.lde = _FakeLde(record_tid)
        self.closed_save_arg = None

    def get_info(self):
        self._record_tid()
        return {
            "system_id": self.system_id,
            "system_file": self.system_file,
            "system_name": self.system_name,
            "mode": self.mode,
            "is_non_axial": self.is_non_axial,
            "needs_save": self.needs_save,
            "lde_rows": self.lde.number_of_rows,
        }

    def get_lde_summary(self, max_rows=100):
        self._record_tid()
        return {"total_rows": len(self.lde.rows), "truncated": False, "surfaces": list(self.lde.rows[:max_rows])}

    def get_mfe_summary(self, max_rows=100):
        self._record_tid()
        return {"total_operands": 0, "truncated": False, "operands": []}

    def save(self):
        self._record_tid()
        if not self.system_file:
            raise RuntimeError("no file")
        with open(self.system_file, "w", encoding="utf-8") as fh:
            fh.write("FAKE_ZMX_SAVED")
        self.needs_save = False
        return True

    def save_as(self, path):
        self._record_tid()
        self.system_file = path
        self.system_name = os.path.basename(path)
        return self.save()

    def close(self, save=False):
        self._record_tid()
        self.closed_save_arg = save
        return True


class _FakeConnection:
    def __init__(self):
        self.connected = False
        self.disconnected = False
        self.connect_tid = None
        self.call_tids: set[int] = set()
        self.active_sys: _FakeSystem | None = None

    def _record_tid(self):
        self.call_tids.add(threading.get_ident())

    def connect(self, mode="standalone", instance_id=0):
        self.connect_tid = threading.get_ident()
        self._record_tid()
        self.connected = True
        self.active_sys = _FakeSystem(self._record_tid, "")
        return {"connected": True, "mode": mode, "instance_id": instance_id, "version": "Fake-26.1", "license": "Valid"}

    def is_connected(self):
        return self.connected

    def primary_system(self):
        self._record_tid()
        return self.active_sys

    def load_system(self, path):
        self._record_tid()
        self.active_sys = _FakeSystem(self._record_tid, path)
        return self.active_sys

    def create_new_system(self, mode="Sequential"):
        self._record_tid()
        self.active_sys = _FakeSystem(self._record_tid, "")
        self.active_sys.mode = mode
        return self.active_sys

    def disconnect(self):
        self._record_tid()
        self.connected = False
        self.disconnected = True


class OfflineDaemonCliTests(unittest.TestCase):
    def test_path_policy_blocks_samples_and_outside_roots(self):
        with tempfile.TemporaryDirectory(prefix="zemax-pp-") as tmp:
            policy = PathPolicy(write_roots=[tmp])
            ok_target = os.path.join(tmp, "out", "lens.zmx")
            self.assertEqual(policy.check_write(ok_target), os.path.abspath(ok_target))
            with self.assertRaises(PermissionError):
                policy.check_write(r"C:\Users\Administrator\Documents\Zemax\Samples\Sequential\foo.zmx")
            with self.assertRaises(PermissionError):
                policy.check_write(r"D:\Program Files\ANSYS Inc\v261\Zemax OpticStudio\hack.zmx")
            with self.assertRaises(PermissionError):
                policy.check_write(r"C:\Windows\Temp\outside.zmx")

    def test_daemon_auth_sta_affinity_run_isolation_and_cleanup(self):
        with tempfile.TemporaryDirectory(prefix="zemax-daemon-test-") as tmp:
            ep_path = os.path.join(tmp, "ep.json")
            fake = _FakeConnection()
            daemon = ZemaxDaemonServer(
                mode="standalone",
                endpoint_path=ep_path,
                idle_timeout_sec=30.0,
                write_roots=[tmp],
                connection_factory=lambda: fake,
            )

            ready = threading.Event()
            worker_tid_box: dict[str, int] = {}

            def run_sta():
                worker_tid_box["tid"] = threading.get_ident()
                daemon.start()
                ready.set()
                daemon.serve_loop()

            sta_thread = threading.Thread(target=run_sta, daemon=True)
            sta_thread.start()
            self.assertTrue(ready.wait(timeout=5.0), "daemon failed to become ready")

            ep = read_endpoint(ep_path)
            self.assertIsNotNone(ep)
            assert ep is not None

            # 1) Unauthenticated request must fail with 401
            bad_ep = {**ep, "token": "wrong-token"}
            code, body = http_rpc(bad_ep, "GET", "/health")
            self.assertEqual(code, 401)
            self.assertFalse(body["ok"])

            # 2) Concurrent HTTP requests must all execute strictly on the STA worker thread
            def hit_inspect(i):
                return http_rpc(ep, "GET", "/inspect?what=lde")

            with concurrent.futures.ThreadPoolExecutor(max_workers=8) as pool:
                results = list(pool.map(hit_inspect, range(12)))
            for code, data in results:
                self.assertEqual(code, 200)
                self.assertTrue(data["ok"])
                self.assertEqual(data["lde"]["total_rows"], 3)
            self.assertEqual(fake.call_tids, {worker_tid_box["tid"]}, "all ZOS calls must run on STA thread")

            # 3) Write guard blocks saving to Samples
            code, err = http_rpc(ep, "POST", "/save", {"path": SAMPLE_COOKE})
            self.assertEqual(code, 403)
            self.assertFalse(err["ok"])

            # 2) Valid save inside allowed temp root succeeds
            save_target = os.path.join(tmp, "saved.zmx")
            code, res = http_rpc(ep, "POST", "/save", {"path": save_target})
            self.assertEqual(code, 200)
            self.assertTrue(os.path.isfile(save_target))

            # 2b) Bad max_rows returns HTTP 400 instead of crashing handler thread
            code, bad_insp = http_rpc(ep, "GET", "/inspect?what=lde&max_rows=abc")
            self.assertEqual(code, 400)
            self.assertFalse(bad_insp["ok"])

            # 2c) Closing unsaved unnamed system with save=True returns HTTP 400
            _, _ = http_rpc(ep, "POST", "/new", {"mode": "Sequential"})
            code, bad_close = http_rpc(ep, "POST", "/close", {"save": True})
            self.assertEqual(code, 400)
            self.assertFalse(bad_close["ok"])

            # 2d) Preserving exact types via args payload (negative int, leading-zero string, "on")
            code, res = http_rpc(ep, "POST", "/run", {
                "code": "result['types'] = {k: [type(v).__name__, v] for k, v in args.items()}",
                "args": {"neg": -5, "code": "0012", "word": "on", "flag": True},
            })
            self.assertEqual(code, 200)
            self.assertTrue(res["ok"])
            self.assertEqual(res["result"]["types"]["neg"], ["int", -5])
            self.assertEqual(res["result"]["types"]["code"], ["str", "0012"])
            self.assertEqual(res["result"]["types"]["word"], ["str", "on"])
            self.assertEqual(res["result"]["types"]["flag"], ["bool", True])

            # 5) set-surface + hot run script + exception isolation
            code, res = http_rpc(ep, "POST", "/set-surface", {"row": 1, "radius": 33.5, "vars": {"radius": True}})
            self.assertEqual(code, 200)
            self.assertAlmostEqual(res["surface"]["radius"], 33.5)

            code, res = http_rpc(ep, "POST", "/run", {
                "code": "s = system.lde.get_surface_at(1)\nprint('R=', s['radius'])\nresult['r'] = s['radius'] * args['k']",
                "args": {"k": 2},
            })
            self.assertEqual(code, 200)
            self.assertTrue(res["ok"])
            self.assertIn("R= 33.5", res["stdout"])
            self.assertAlmostEqual(res["result"]["r"], 67.0)

            code, res = http_rpc(ep, "POST", "/run", {"code": "raise RuntimeError('boom-script')"})
            self.assertEqual(code, 200)
            self.assertFalse(res["ok"])
            self.assertIn("boom-script", res["error"])

            # Daemon must still be healthy after a script exception
            code, health = http_rpc(ep, "GET", "/health")
            self.assertEqual(code, 200)
            self.assertTrue(health["ok"])

            # 6) Shutdown removes endpoint and disconnects ZOS cleanly
            code, _ = http_rpc(ep, "POST", "/shutdown", {})
            self.assertEqual(code, 200)
            sta_thread.join(timeout=5.0)
            self.assertFalse(sta_thread.is_alive())
            self.assertTrue(fake.disconnected)
            self.assertFalse(os.path.exists(ep_path))

    def test_current_tool_lifecycle_keep_tool_and_close_tool(self):
        class _FakeTool:
            def __init__(self, tools_owner, name="FakeTool", running=False):
                self._owner = tools_owner
                self._name = name
                self.IsRunning = running
                self.CanCancel = True
                self.Progress = 50 if running else 0
                self.cancelled = False
                self.closed = False

            def GetType(self):
                return type("_T", (), {"Name": self._name})()

            def Cancel(self):
                self.cancelled = True
                self.IsRunning = False
                return True

            def Close(self):
                if self.IsRunning:
                    return False
                self.closed = True
                self._owner._current = None
                return True

        class _FakeToolProxy:
            """Mimics pythonnet returning a new wrapper object on each CurrentTool read."""
            def __init__(self, inner):
                self._inner = inner

            def __getattr__(self, name):
                return getattr(self._inner, name)

            def Equals(self, other):
                return isinstance(other, _FakeToolProxy) and other._inner is self._inner

        class _FakeTools:
            def __init__(self):
                self._current = None

            @property
            def CurrentTool(self):
                return None if self._current is None else _FakeToolProxy(self._current)

            def open_tool(self, name="FakeTool", running=False):
                if self._current is not None:
                    return None
                self._current = _FakeTool(self, name=name, running=running)
                return self.CurrentTool

        fake = _FakeConnection()
        with tempfile.TemporaryDirectory(prefix="zemax-ct-") as tmp:
            ep_path = os.path.join(tmp, "endpoint.json")
            daemon = ZemaxDaemonServer(
                mode="standalone",
                endpoint_path=ep_path,
                idle_timeout_sec=30.0,
                write_roots=[tmp],
                connection_factory=lambda: fake,
            )
            ready = threading.Event()

            def run_sta():
                daemon.start()
                ready.set()
                daemon.serve_loop()

            t = threading.Thread(target=run_sta, daemon=True)
            t.start()
            self.assertTrue(ready.wait(timeout=5.0))
            ep = read_endpoint(ep_path)
            assert ep is not None
            try:
                fake.active_sys.tools = _FakeTools()

                # 1) Unclosed running tool is auto-cancelled and auto-closed on return
                code, res = http_rpc(ep, "POST", "/run", {
                    "code": "system.tools.open_tool('AsyncOpt', running=True)\nresult['opened'] = True",
                })
                self.assertEqual(code, 200)
                self.assertTrue(res["ok"])
                self.assertEqual(res["auto_closed_tool"]["type"], "AsyncOpt")
                self.assertTrue(res["auto_closed_tool"]["cancelled"])
                self.assertTrue(res["auto_closed_tool"]["closed"])
                self.assertIsNone(fake.active_sys.tools.CurrentTool)

                # 2) keep_tool=True preserves tool across calls even if a polling call omits keep_tool
                code, res = http_rpc(ep, "POST", "/run", {
                    "code": "system.tools.open_tool('TolTool', running=True)\nkeep_tool = True",
                })
                self.assertEqual(code, 200)
                self.assertTrue(res["ok"])
                self.assertNotIn("auto_closed_tool", res)
                self.assertIsNotNone(fake.active_sys.tools.CurrentTool)

                code, health = http_rpc(ep, "GET", "/health")
                self.assertEqual(code, 200)
                self.assertEqual(health["current_tool"]["type"], "TolTool")
                self.assertTrue(health["current_tool"]["is_running"])

                # Follow-up poll without keep_tool must NOT close previously kept tool
                code, poll = http_rpc(ep, "POST", "/run", {
                    "code": "result['alive'] = system.tools.CurrentTool is not None",
                })
                self.assertEqual(code, 200)
                self.assertTrue(poll["result"]["alive"])
                self.assertNotIn("auto_closed_tool", poll)
                self.assertIsNotNone(fake.active_sys.tools.CurrentTool)

                # /close-tool cancels and closes it without shutting down daemon
                code, closed = http_rpc(ep, "POST", "/close-tool", {})
                self.assertEqual(code, 200)
                self.assertTrue(closed["ok"])
                self.assertTrue(closed["had_tool"])
                self.assertTrue(closed["cancelled"])
                self.assertTrue(closed["closed"])
                self.assertIsNone(fake.active_sys.tools.CurrentTool)

                # 3) Unhandled exception still auto-closes a newly opened tool even with keep_tool=True
                code, boom = http_rpc(ep, "POST", "/run", {
                    "code": "keep_tool = True\nsystem.tools.open_tool('Leaky')\nraise RuntimeError('fail-open')",
                })
                self.assertEqual(code, 200)
                self.assertFalse(boom["ok"])
                self.assertEqual(boom["auto_closed_tool"]["type"], "Leaky")
                self.assertTrue(boom["auto_closed_tool"]["closed"])
                self.assertIsNone(fake.active_sys.tools.CurrentTool)

                # 4) Explicit timeout_sec validation returns 400
                code, bad_to = http_rpc(ep, "POST", "/run", {"code": "pass", "timeout_sec": 0})
                self.assertEqual(code, 400)
                self.assertFalse(bad_to["ok"])
            finally:
                http_rpc(ep, "POST", "/shutdown", {})
                t.join(timeout=5.0)


def _opticstudio_pids() -> set[int]:
    out = subprocess.run(
        ["pwsh", "-NoProfile", "-Command", "Get-Process -Name '*OpticStudio*' -ErrorAction SilentlyContinue | ForEach-Object { $_.Id }"],
        capture_output=True,
        text=True,
        timeout=10,
    )
    pids: set[int] = set()
    for line in out.stdout.splitlines():
        s = line.strip()
        if s.isdigit():
            pids.add(int(s))
    return pids


def _run_cli(ep_path: str, *args: str, timeout: float = 90.0) -> tuple[int, dict]:
    proc = subprocess.run(
        ["cmd.exe", "/c", CLI_CMD, "--endpoint", ep_path, "--json", *args],
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        timeout=timeout,
    )
    raw = (proc.stdout or "").strip()
    try:
        parsed = json.loads(raw) if raw else {"ok": False, "stderr": proc.stderr}
    except Exception:
        parsed = {"ok": False, "stdout": raw, "stderr": proc.stderr}
    return proc.returncode, parsed


def run_live_acceptance() -> int:
    print("=== Live Zemax Daemon + CLI E2E Acceptance ===")
    before_pids = _opticstudio_pids()
    print(f"Pre-existing OpticStudio PIDs (must remain untouched): {sorted(before_pids)}")
    assert os.path.isfile(SAMPLE_COOKE), f"Missing sample lens: {SAMPLE_COOKE}"

    with tempfile.TemporaryDirectory(prefix="zemax-live-") as tmp:
        ep_path = os.path.join(tmp, "live-ep.json")
        copy_path = os.path.join(tmp, "cooke-copy.zmx")
        try:
            # 1) Cold start standalone daemon (explicitly allow temp root for this test)
            rc, start_res = _run_cli(ep_path, "start", "--mode", "standalone", "--idle-timeout", "180", "--timeout", "60", "--allow-write-root", tmp)
            print("1. start:", json.dumps(start_res, ensure_ascii=False))
            assert rc == 0 and start_res.get("ok"), f"start failed: {start_res}"
            cold_wall_ms = start_res["start_wall_ms"]
            cold_connect_ms = start_res["health"]["connect_ms"]

            # 2) Idempotent reuse
            t0 = time.perf_counter()
            rc, reuse_res = _run_cli(ep_path, "start", "--mode", "standalone")
            reuse_wall_ms = round((time.perf_counter() - t0) * 1000.0, 2)
            assert rc == 0 and reuse_res.get("reused") is True
            print(f"2. start (reuse): wall={reuse_wall_ms}ms")

            # 3) Hot open sample lens (read-only)
            t0 = time.perf_counter()
            rc, open_res = _run_cli(ep_path, "open", SAMPLE_COOKE)
            open_wall_ms = round((time.perf_counter() - t0) * 1000.0, 2)
            assert rc == 0 and open_res.get("ok"), f"open failed: {open_res}"
            print(f"3. open Cooke sample: wall={open_wall_ms}ms rpc={open_res.get('rpc_ms')}ms rows={open_res['system']['lde_rows']}")

            # 4) Hot inspect LDE
            t0 = time.perf_counter()
            rc, insp_res = _run_cli(ep_path, "inspect", "lde")
            insp_wall_ms = round((time.perf_counter() - t0) * 1000.0, 2)
            assert rc == 0 and insp_res.get("ok"), f"inspect failed: {insp_res}"
            rows = insp_res["lde"]["total_rows"]
            assert rows >= 7, f"expected >= 7 surfaces for Cooke triplet, got {rows}"
            print(f"4. inspect lde: wall={insp_wall_ms}ms rpc={insp_res.get('rpc_ms')}ms surfaces={rows}")

            # 5) Guard: saving back over Samples must be blocked
            rc, bad_save = _run_cli(ep_path, "save")
            assert rc != 0 and not bad_save.get("ok"), f"expected save over Samples to fail: {bad_save}"
            print(f"5. write guard blocked Samples overwrite: {bad_save.get('error')}")

            # 6) Hot script execution (.py file) + save copy into temp dir
            script_path = os.path.join(tmp, "probe_cooke.py")
            with open(script_path, "w", encoding="utf-8") as fh:
                fh.write(
                    "info = system.get_info()\n"
                    "s1 = system.lde.get_surface_at(1)\n"
                    "result['rows'] = info['lde_rows']\n"
                    "result['s1_radius'] = round(float(s1['radius']), 4)\n"
                    "result['s1_glass'] = str(s1['glass'])\n"
                    "result['scaled'] = round(float(s1['radius']) * float(args['scale']), 4)\n"
                    "print('hot-script-ok')\n"
                )
            t0 = time.perf_counter()
            rc, run_res = _run_cli(ep_path, "run", script_path, "--arg", "scale=2")
            run_wall_ms = round((time.perf_counter() - t0) * 1000.0, 2)
            assert rc == 0 and run_res.get("ok"), f"run failed: {run_res}"
            assert run_res["result"]["rows"] == rows
            assert abs(run_res["result"]["scaled"] - run_res["result"]["s1_radius"] * 2.0) < 1e-3
            print(f"6. hot run script: wall={run_wall_ms}ms exec={run_res.get('elapsed_ms')}ms result={run_res['result']}")

            rc, save_res = _run_cli(ep_path, "save", copy_path)
            assert rc == 0 and save_res.get("ok") and os.path.isfile(copy_path), f"save copy failed: {save_res}"
            print(f"7. save copy to temp: {copy_path} ({os.path.getsize(copy_path)} bytes)")
        finally:
            rc, stop_res = _run_cli(ep_path, "stop")
            print("8. stop:", json.dumps(stop_res, ensure_ascii=False))
            assert rc == 0 and stop_res.get("endpoint_removed") is True and stop_res.get("process_exited") is True

        # Wait briefly for standalone OpticStudio process to finish exiting
        time.sleep(2.0)
        after_pids = _opticstudio_pids()
        print(f"Post-stop OpticStudio PIDs: {sorted(after_pids)}")
        assert before_pids.issubset(after_pids), f"Pre-existing GUI PIDs were disturbed! before={before_pids} after={after_pids}"
        leaked = after_pids - before_pids
        assert not leaked, f"Leaked standalone OpticStudio PIDs: {leaked}"

    print(
        f"PASS: cold_start={cold_wall_ms}ms (connect={cold_connect_ms}ms) | "
        f"hot_open={open_wall_ms}ms | hot_inspect={insp_wall_ms}ms | hot_run={run_wall_ms}ms | zero leaks"
    )
    return 0


if __name__ == "__main__":
    if "--live" in sys.argv:
        raise SystemExit(run_live_acceptance())
    unittest.main()
