import hashlib
import re
import tempfile
import unittest
from pathlib import Path

from fastapi.testclient import TestClient

from gpu_monitor.main import STATIC_DIR, _render_index_html, create_app
from gpu_monitor.models import ServerSnapshot


class ApiTests(unittest.TestCase):
    def test_static_index_loads(self) -> None:
        app = create_test_app()
        client = TestClient(app)

        response = client.get("/")

        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.headers.get("cache-control"), "no-cache")
        self.assertIn("GPU Monitor", response.text)
        self.assertNotIn("refresh-button", response.text)

        css_hash = hashlib.sha256((STATIC_DIR / "styles.css").read_bytes()).hexdigest()[:12]
        js_hash = hashlib.sha256((STATIC_DIR / "app.js").read_bytes()).hexdigest()[:12]
        self.assertIn(f'href="/static/styles.css?v={css_hash}"', response.text)
        self.assertIn(f'src="/static/app.js?v={js_hash}"', response.text)

    def test_static_assets_use_no_cache_and_preserve_etag_revalidation(self) -> None:
        app = create_test_app()
        client = TestClient(app)

        for asset_path in ("/static/styles.css", "/static/app.js"):
            response = client.get(asset_path)
            self.assertEqual(response.status_code, 200)
            self.assertEqual(response.headers.get("cache-control"), "no-cache")
            etag = response.headers.get("etag")
            self.assertIsNotNone(etag)

            revalidated = client.get(asset_path, headers={"If-None-Match": etag})
            self.assertEqual(revalidated.status_code, 304)
            self.assertEqual(revalidated.headers.get("cache-control"), "no-cache")

    def test_render_index_html_updates_asset_hash_when_content_changes(self) -> None:
        with tempfile.TemporaryDirectory() as tmp_dir:
            static_dir = Path(tmp_dir)
            (static_dir / "index.html").write_text(
                '<link rel="stylesheet" href="/static/styles.css" />'
                '<script src="/static/app.js"></script>',
                encoding="utf-8",
            )
            (static_dir / "styles.css").write_text("body { color: black; }", encoding="utf-8")
            (static_dir / "app.js").write_text("console.log(1);", encoding="utf-8")

            first_html = _render_index_html(static_dir)
            (static_dir / "styles.css").write_text("body { color: blue; }", encoding="utf-8")
            second_html = _render_index_html(static_dir)

            first_css = re.search(r'/static/styles\.css\?v=([0-9a-f]{12})', first_html)
            second_css = re.search(r'/static/styles\.css\?v=([0-9a-f]{12})', second_html)
            first_js = re.search(r'/static/app\.js\?v=([0-9a-f]{12})', first_html)
            second_js = re.search(r'/static/app\.js\?v=([0-9a-f]{12})', second_html)

            self.assertIsNotNone(first_css)
            self.assertIsNotNone(second_css)
            self.assertNotEqual(first_css.group(1), second_css.group(1))
            self.assertEqual(first_js.group(1), second_js.group(1))

    def test_server_api_routes_are_registered(self) -> None:
        app = create_test_app()

        paths = {route.path for route in app.routes}

        self.assertNotIn("/api/servers/refresh", paths)
        self.assertNotIn("/api/servers/{server_name}/refresh", paths)
        self.assertIn("/api/snapshots", paths)
        self.assertIn("/api/config", paths)

    def test_snapshots_endpoint_returns_cached_snapshots(self) -> None:
        app = create_test_app()
        app.state.device_monitor = FakeMonitor()
        client = TestClient(app)

        response = client.get("/api/snapshots")

        self.assertEqual(response.status_code, 200)
        self.assertEqual(len(response.json()), 1)
        self.assertEqual(response.json()[0]["name"], "gpu-a")

    def test_config_api_returns_poll_interval_seconds(self) -> None:
        app = create_test_app()
        app.state.config = {
            "poll_interval_seconds": 25,
            "servers": ["gpu-a", "gpu-b"],
        }
        client = TestClient(app)

        response = client.get("/api/config")

        self.assertEqual(response.status_code, 200)
        self.assertEqual(
            response.json(),
            {"poll_interval_seconds": 25, "servers": ["gpu-a", "gpu-b"]},
        )


def create_test_app():
    with tempfile.TemporaryDirectory() as tmp_dir:
        config_path = Path(tmp_dir) / "servers.toml"
        config_path.write_text(
            'poll_interval_seconds = 20\n[[servers]]\nHost = "gpu-a"\n',
            encoding="utf-8",
        )
        return create_app(config_path)


class FakeMonitor:
    def __init__(self) -> None:
        self.snapshot = ServerSnapshot(name="gpu-a")

    def get_snapshots(self) -> list[ServerSnapshot]:
        return [self.snapshot]
