import asyncio
import logging
from collections.abc import Iterable
from dataclasses import replace
from datetime import UTC, datetime

from gpu_monitor.collectors import ascend, nvidia
from gpu_monitor.config import ServerConfig
from gpu_monitor.models import ServerSnapshot
from gpu_monitor.ssh_client import SSHMonitorClient

logger = logging.getLogger(__name__)

_DEFAULT_PROBE_TIMEOUT_SECONDS = 30.0
_FAILURE_RETRY_DELAY_SECONDS = 5.0
_COLLECTORS = {
    "gpu": nvidia.collect,
    "npu": ascend.collect,
}


class DeviceMonitor:
    """Refreshes device metrics on each server via SSH."""

    def __init__(
        self,
        servers: Iterable[ServerConfig],
        ssh_client: SSHMonitorClient,
        *,
        poll_interval_seconds: int = 20,
        probe_timeout_seconds: float = _DEFAULT_PROBE_TIMEOUT_SECONDS,
    ) -> None:
        self._ssh_client = ssh_client
        self._poll_interval_seconds = poll_interval_seconds
        self._probe_timeout_seconds = max(1.0, float(probe_timeout_seconds))
        self._servers_by_host: dict[str, ServerConfig] = {}
        self._snapshots: dict[str, ServerSnapshot] = {}
        for server in servers:
            self._servers_by_host[server.host] = server
            self._snapshots[server.host] = ServerSnapshot(
                name=server.host,
                is_stale=True,
                device_type=server.device_type,
                warnings=["Waiting for first data"],
            )
        self._lock = asyncio.Lock()
        self._in_flight: dict[str, asyncio.Task[bool]] = {}
        self._background_tasks: list[asyncio.Task[None]] = []
        self._last_success_at: dict[str, float] = {}
        self._consecutive_failures: dict[str, int] = {}

    def start(self) -> None:
        if self._background_tasks:
            return
        for server in self._servers_by_host.values():
            task = asyncio.create_task(
                self._poll_loop(server),
                name=f"device-poll-loop:{server.host}",
            )
            self._background_tasks.append(task)

    async def stop(self) -> None:
        tasks: list[asyncio.Task[object]] = [*self._background_tasks, *self._in_flight.values()]
        self._background_tasks.clear()
        for task in tasks:
            task.cancel()
        if tasks:
            await asyncio.gather(*tasks, return_exceptions=True)

    def get_snapshots(self) -> list[ServerSnapshot]:
        return [self._snapshots[host] for host in self._servers_by_host]

    async def refresh_snapshot(
        self, server_name: str, *, force: bool = False
    ) -> ServerSnapshot:
        try:
            server = self._servers_by_host[server_name]
        except KeyError:
            raise KeyError(server_name) from None

        async with self._lock:
            if not force and self._snapshot_is_fresh(server.host):
                return self._snapshots[server.host]

        await self._refresh_server(server, allow_grace=not force)

        async with self._lock:
            return self._snapshots[server.host]

    def _snapshot_is_fresh(self, server_name: str) -> bool:
        succeeded_at = self._last_success_at.get(server_name)
        if succeeded_at is None:
            return False
        age = asyncio.get_running_loop().time() - succeeded_at
        return age < self._poll_interval_seconds

    async def _poll_loop(self, server: ServerConfig) -> None:
        while True:
            succeeded = await self._refresh_server(server, allow_grace=True)
            delay = (
                self._poll_interval_seconds
                if succeeded
                else min(self._poll_interval_seconds, _FAILURE_RETRY_DELAY_SECONDS)
            )
            await asyncio.sleep(delay)

    async def _refresh_server(
        self, server: ServerConfig, *, allow_grace: bool = False
    ) -> bool:
        async with self._lock:
            task = self._in_flight.get(server.host)
            if task is None or task.done():
                task = asyncio.create_task(
                    self._poll_once(server, allow_grace=allow_grace),
                    name=f"device-refresh:{server.host}",
                )
                self._in_flight[server.host] = task

        try:
            return await task
        finally:
            async with self._lock:
                if self._in_flight.get(server.host) is task and task.done():
                    del self._in_flight[server.host]

    async def _poll_once(self, server: ServerConfig, *, allow_grace: bool) -> bool:
        timeout = self._probe_timeout_seconds
        try:
            snapshot = await _COLLECTORS[server.device_type](
                server,
                self._ssh_client,
                timeout=timeout,
            )
            snapshot = replace(snapshot, last_seen=datetime.now(UTC))
        except Exception as exc:
            reason = _format_probe_error(exc, timeout)
            async with self._lock:
                failures = self._consecutive_failures.get(server.host, 0) + 1
                self._consecutive_failures[server.host] = failures
                previous = self._snapshots.get(server.host)
                logger.warning("Polling %s failed (%d): %s", server.host, failures, reason)
                if allow_grace and failures == 1 and previous and previous.devices and not previous.is_stale:
                    return False
                if previous and previous.devices:
                    snapshot = replace(
                        previous,
                        is_stale=True,
                        warnings=[f"Polling failed ({reason}); showing last known data"],
                    )
                else:
                    snapshot = ServerSnapshot(
                        name=server.host,
                        last_seen=None,
                        is_stale=True,
                        device_type=server.device_type,
                        devices=[],
                        warnings=[f"Polling failed ({reason}); no data available"],
                    )
                self._snapshots[server.host] = snapshot
            return False

        async with self._lock:
            self._consecutive_failures[server.host] = 0
            self._last_success_at[server.host] = asyncio.get_running_loop().time()
            self._snapshots[server.host] = snapshot
        return True


def _format_probe_error(exc: Exception, timeout: float) -> str:
    if isinstance(exc, TimeoutError):
        return f"timed out after {timeout:g}s"
    detail = " ".join(str(exc).split())
    if not detail:
        return type(exc).__name__
    return detail[:120]
