import asyncio
from contextlib import suppress
import re
import subprocess
import sys
import tempfile
from collections.abc import Iterable
from pathlib import Path
from typing import Any

from gpu_monitor.config import ServerConfig


class SSHMonitorClient:
    """Runs GPU monitor probes through the system OpenSSH client."""

    def __init__(self, servers: Iterable[ServerConfig]) -> None:
        self._ssh_args_by_host: dict[str, list[Any]] = {}
        self._temporary_directories: list[tempfile.TemporaryDirectory[str]] = []
        for server in servers:
            self._ssh_args_by_host[server.host] = self._build_ssh_args(server)

    def _build_ssh_args(self, server: ServerConfig) -> list[Any]:
        base_args: list[Any] = ["ssh", "-n", "-T", "-o", "BatchMode=yes"]
        if not server.ssh_options:
            return [*base_args, server.host]

        lines = [f"Host {_format_ssh_config_value(server.host)}"]
        for key, value in server.ssh_options.items():
            lines.append(f"    {_format_ssh_config_key(key)} {_format_ssh_config_value(value)}")

        user_config = Path.home() / ".ssh" / "config"
        if user_config.exists():
            lines.append(f"Include {_format_ssh_config_value(user_config.as_posix(), quote=True)}")

        tmp_dir = tempfile.TemporaryDirectory(prefix="gpu-monitor-ssh-")
        self._temporary_directories.append(tmp_dir)
        config_path = Path(tmp_dir.name) / "config"
        config_path.write_text("\n".join(lines) + "\n", encoding="utf-8")
        return [*base_args, "-F", config_path, server.host]

    def close(self) -> None:
        self._ssh_args_by_host.clear()
        while self._temporary_directories:
            self._temporary_directories.pop().cleanup()

    async def run_probe(
        self,
        server: ServerConfig,
        probe: str,
        *,
        timeout: float | None = 30.0,
    ) -> str:
        kwargs: dict[str, Any] = {
            "stdin": asyncio.subprocess.DEVNULL,
            "stdout": asyncio.subprocess.PIPE,
            "stderr": asyncio.subprocess.PIPE,
        }
        if sys.platform == "win32":
            kwargs["creationflags"] = subprocess.CREATE_NO_WINDOW

        process = await asyncio.create_subprocess_exec(
            *self._ssh_args_by_host[server.host],
            probe,
            **kwargs,
        )
        try:
            stdout_bytes, stderr_bytes = await asyncio.wait_for(
                process.communicate(), timeout=timeout
            )
        except (TimeoutError, asyncio.CancelledError):
            with suppress(ProcessLookupError):
                process.kill()
            await process.wait()
            raise

        if process.returncode != 0:
            stderr_text = stderr_bytes.decode(errors="replace").strip()
            detail = stderr_text.splitlines()[-1].strip() if stderr_text else ""
            message = f"SSH probe failed with exit code {process.returncode}"
            if detail:
                message = f"{message}: {detail}"
            raise RuntimeError(message)
        return stdout_bytes.decode(errors="replace")


def _format_ssh_config_key(key: str) -> str:
    if not re.fullmatch(r"^[a-zA-Z][a-zA-Z0-9_-]*$", key):
        raise ValueError(f"Invalid SSH config key: {key}")
    return key


def _format_ssh_config_value(value: Any, *, quote: bool = False) -> str:
    if isinstance(value, bool):
        text = "yes" if value else "no"
    else:
        text = str(value)

    if any(character in text for character in ("\n", "\r", "\0")):
        raise ValueError("Invalid SSH config value")
    if (
        quote
        or not text
        or any(character.isspace() for character in text)
        or any(character in text for character in ('"', "#", "\\"))
    ):
        escaped = text.replace("\\", "\\\\").replace('"', '\\"')
        return f'"{escaped}"'
    return text

