from contextlib import asynccontextmanager
import hashlib
from importlib.metadata import PackageNotFoundError, version as package_version
from importlib.resources import files
from pathlib import Path
import re

from fastapi import FastAPI, Request
from fastapi.responses import HTMLResponse
from fastapi.staticfiles import StaticFiles

from gpu_monitor.config import load_config
from gpu_monitor.models import ServerSnapshot
from gpu_monitor.monitor import DeviceMonitor
from gpu_monitor.ssh_client import SSHMonitorClient

STATIC_DIR = files("gpu_monitor") / "static"
_STATIC_ASSET_PATTERN = re.compile(r'(["\'])/static/([^"\'?#]+)\1')


class NoCacheStaticFiles(StaticFiles):
    def file_response(self, *args, **kwargs):
        response = super().file_response(*args, **kwargs)
        response.headers.setdefault("Cache-Control", "no-cache")
        return response


def _render_index_html(static_dir=None) -> str:
    target_dir = STATIC_DIR if static_dir is None else static_dir
    html = (target_dir / "index.html").read_text(encoding="utf-8")

    def _version_asset(match: re.Match[str]) -> str:
        quote, asset_path = match.group(1), match.group(2)
        parts = [part for part in asset_path.split("/") if part]
        if not parts or ".." in parts:
            return match.group(0)
        asset_file = target_dir.joinpath(*parts)
        if not asset_file.is_file():
            return match.group(0)
        digest = hashlib.sha256(asset_file.read_bytes()).hexdigest()[:12]
        return f"{quote}/static/{asset_path}?v={digest}{quote}"

    return _STATIC_ASSET_PATTERN.sub(_version_asset, html)


def _get_app_version() -> str:
    try:
        return package_version("gpu-server-monitor")
    except PackageNotFoundError:
        return "0.0.0"


def create_app(config_path: Path) -> FastAPI:
    @asynccontextmanager
    async def lifespan(app: FastAPI):
        servers, poll_interval_seconds = load_config(config_path)
        app.state.config = {
            "poll_interval_seconds": poll_interval_seconds,
            "servers": [server.host for server in servers],
        }
        ssh_client = SSHMonitorClient(servers)
        device_monitor = DeviceMonitor(
            servers,
            ssh_client,
            poll_interval_seconds=poll_interval_seconds,
        )
        app.state.device_monitor = device_monitor
        device_monitor.start()
        try:
            yield
        finally:
            await device_monitor.stop()
            ssh_client.close()

    app = FastAPI(title="GPU Monitor", version=_get_app_version(), lifespan=lifespan)
    app.mount("/static", NoCacheStaticFiles(directory=str(STATIC_DIR)), name="static")

    @app.get("/api/snapshots", response_model=list[ServerSnapshot])
    async def get_snapshots(request: Request) -> list[ServerSnapshot]:
        return request.app.state.device_monitor.get_snapshots()

    @app.get("/api/config")
    async def get_config(request: Request) -> dict[str, int | list[str]]:
        return request.app.state.config

    @app.get("/", response_class=HTMLResponse)
    async def index() -> HTMLResponse:
        return HTMLResponse(
            _render_index_html(),
            headers={"Cache-Control": "no-cache"},
        )

    return app
