#!/usr/bin/env python3
"""Run one rclone serve s3 process per tenant. Isolation stays process-level."""
from __future__ import annotations

import json
import os
import signal
import socket
import subprocess
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

CONFIG_DIR = Path(os.environ.get("STORAGEFLOW_CONFIG_DIR", "/config"))
CACHE_DIR = Path(os.environ.get("STORAGEFLOW_CACHE_DIR", "/cache"))
CONTROL_PORT = int(os.environ.get("GATEWAYS_CONTROL_PORT", "8090"))
TOKEN = os.environ.get("PLANE_CONTROL_TOKEN", "")
HOSTED = os.environ.get("HOSTED_TENANT", "acme")
WRITE_BACK = os.environ.get("VFS_WRITE_BACK", "5s")
CACHE_MAX = os.environ.get("VFS_CACHE_MAX_SIZE", "20G")

children: dict[str, subprocess.Popen] = {}
ports: dict[str, int] = {}
mounts: dict[str, subprocess.Popen] = {}
lock = threading.Lock()
config_fingerprint = ""


def load_config() -> tuple[dict, str]:
    encrypted = Path(os.environ.get("STORAGEFLOW_ENCRYPTED_MOUNT", "/encrypted"))
    age = os.environ.get("SOPS_AGE_KEY", "")
    tenants_sops = encrypted / "tenants.json.sops"
    rclone_sops = encrypted / "rclone.json.sops"
    if age and tenants_sops.exists() and rclone_sops.exists():
        tenants = json.loads(subprocess.check_output(["sops", "-d", "--output-type", "json", str(tenants_sops)], text=True))
        rclone = json.loads(subprocess.check_output(["sops", "-d", "--output-type", "json", str(rclone_sops)], text=True))["rclone_conf"]
        return tenants, rclone
    tenants = json.loads((CONFIG_DIR / "tenants.json").read_text())
    rclone = json.loads((CONFIG_DIR / "rclone.json").read_text())["rclone_conf"]
    return tenants, rclone


def write_runtime(tenants: dict, rclone_conf: str) -> Path:
    runtime = Path("/run/secrets")
    runtime.mkdir(parents=True, exist_ok=True)
    tenants_path = runtime / "tenants.json"
    rclone_path = runtime / "rclone.conf"
    tenants_path.write_text(json.dumps(tenants))
    rclone_path.write_text(rclone_conf)
    tenants_path.chmod(0o600)
    rclone_path.chmod(0o600)
    return runtime


def auth_key(tenants_path: Path, tenant: str) -> str:
    helper = Path("/auth-proxy/authkeys.py")
    return subprocess.check_output(["python3", str(helper), str(tenants_path), tenant], text=True).strip()


def assign_port(slug: str) -> int:
    if slug in ports:
        return ports[slug]
    if slug == HOSTED:
        ports[slug] = 8080
        return 8080
    used = set(ports.values())
    port = 8081
    while port in used:
        port += 1
    ports[slug] = port
    return port


def stop_child(slug: str) -> None:
    proc = children.pop(slug, None)
    if not proc:
        return
    proc.send_signal(signal.SIGTERM)
    try:
        proc.wait(timeout=8)
    except subprocess.TimeoutExpired:
        proc.kill()


def start_tenant(slug: str, runtime: Path, tenants: dict, force: bool = False) -> None:
    current = children.get(slug)
    if current and current.poll() is None and not force:
        return
    stop_child(slug)
    port = assign_port(slug)
    env = os.environ.copy()
    env["RCLONE_AUTH_KEY"] = auth_key(runtime / "tenants.json", slug)
    CACHE_DIR.joinpath(slug).mkdir(parents=True, exist_ok=True)
    children[slug] = subprocess.Popen(
        [
            "rclone",
            "serve",
            "s3",
            f"gateway-{slug}:",
            "--config",
            str(runtime / "rclone.conf"),
            "--addr",
            f":{port}",
            "--force-path-style",
            "--etag-hash",
            "MD5",
            "--cache-dir",
            str(CACHE_DIR / slug),
            "--vfs-cache-mode",
            "full",
            "--vfs-write-back",
            WRITE_BACK,
            "--vfs-cache-max-size",
            CACHE_MAX,
        ],
        env=env,
    )


def reload() -> None:
    global config_fingerprint
    tenants, rclone_conf = load_config()
    fingerprint = json.dumps({"tenants": tenants, "rclone": rclone_conf}, sort_keys=True)
    changed = fingerprint != config_fingerprint
    runtime = write_runtime(tenants, rclone_conf)
    wanted = [name for name in tenants.keys() if name != "admin"]
    with lock:
        for slug in list(children):
            if slug not in wanted:
                stop_child(slug)
        for slug in wanted:
            start_tenant(slug, runtime, tenants, force=changed)
    config_fingerprint = fingerprint


def start_mount(name: str) -> None:
    tenants, rclone_conf = load_config()
    runtime = write_runtime(tenants, rclone_conf)
    target = Path("/mnt/media") / name
    target.mkdir(parents=True, exist_ok=True)
    mounts[name] = subprocess.Popen(
        [
            "rclone",
            "mount",
            f"{name}:",
            str(target),
            "--config",
            str(runtime / "rclone.conf"),
            "--allow-non-empty",
            "--vfs-cache-mode",
            "full",
            "--vfs-write-back",
            WRITE_BACK,
            "--cache-dir",
            str(CACHE_DIR / "mounts" / name),
        ]
    )


class Handler(BaseHTTPRequestHandler):
    def log_message(self, format: str, *args) -> None:  # noqa: A003
        return

    def _auth(self) -> bool:
        if not TOKEN:
            return True
        return self.headers.get("X-Plane-Token") == TOKEN

    def _send(self, code: int, body: dict) -> None:
        payload = json.dumps(body).encode()
        self.send_response(code)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)

    def do_GET(self) -> None:  # noqa: N802
        if self.path == "/health":
            ready = False
            try:
                socket.create_connection(("127.0.0.1", 8080), 2).close()
                ready = True
            except OSError:
                ready = False
            self._send(200 if ready else 503, {"ok": ready, "tenants": sorted(children)})
            return
        if not self._auth():
            self._send(401, {"error": "unauthorized"})
            return
        if self.path == "/tenants":
            self._send(200, {"tenants": {slug: {"port": ports.get(slug), "pid": proc.pid} for slug, proc in children.items()}})
            return
        self._send(404, {"error": "not found"})

    def do_POST(self) -> None:  # noqa: N802
        if not self._auth():
            self._send(401, {"error": "unauthorized"})
            return
        if self.path == "/reload":
            reload()
            self._send(200, {"ok": True})
            return
        if self.path.startswith("/mounts/"):
            name = self.path.split("/", 2)[-1]
            start_mount(name)
            self._send(200, {"ok": True})
            return
        self._send(404, {"error": "not found"})


def wait_for_config() -> None:
    for _ in range(60):
        encrypted = Path(os.environ.get("STORAGEFLOW_ENCRYPTED_MOUNT", "/encrypted"))
        if (CONFIG_DIR / "tenants.json").exists() and (CONFIG_DIR / "rclone.json").exists():
            return
        if os.environ.get("SOPS_AGE_KEY") and (encrypted / "tenants.json.sops").exists() and (encrypted / "rclone.json.sops").exists():
            return
        time.sleep(1)
    raise SystemExit("storageflow: gateway config is missing")


def main() -> None:
    wait_for_config()
    reload()
    server = ThreadingHTTPServer(("0.0.0.0", CONTROL_PORT), Handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    while True:
        time.sleep(2)
        with lock:
            for slug, proc in list(children.items()):
                if proc.poll() is not None:
                    reload()
                    break


if __name__ == "__main__":
    main()
