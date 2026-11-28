"""Lightweight host agent that reports system metrics to PulseOps."""

from __future__ import annotations

import argparse
import json
import logging
import platform
import time
import urllib.error
import urllib.request

import psutil

LOG = logging.getLogger("pulseops.agent")


def sample() -> dict[str, float | int | str]:
    """Collect a single cross-platform host metrics sample."""
    root = "C:\\" if platform.system() == "Windows" else "/"
    memory = psutil.virtual_memory()
    disk = psutil.disk_usage(root)
    load = psutil.getloadavg()[0] if hasattr(psutil, "getloadavg") else 0.0
    return {
        "cpu_percent": psutil.cpu_percent(interval=0.25),
        "memory_percent": memory.percent,
        "memory_total_bytes": memory.total,
        "disk_percent": disk.percent,
        "disk_total_bytes": disk.total,
        "load_1m": load,
        "uptime_seconds": int(time.time() - psutil.boot_time()),
    }


def send_sample(base_url: str, server_id: str, token: str) -> None:
    body = json.dumps(sample()).encode("utf-8")
    request = urllib.request.Request(
        f"{base_url.rstrip('/')}/api/v1/ingest/{server_id}",
        data=body,
        headers={"Content-Type": "application/json", "X-Agent-Token": token},
        method="POST",
    )
    with urllib.request.urlopen(request, timeout=10) as response:
        if response.status >= 300:
            raise RuntimeError(f"PulseOps returned HTTP {response.status}")


def run() -> None:
    parser = argparse.ArgumentParser(description="PulseOps distributed host agent")
    parser.add_argument("--url", required=True, help="Central PulseOps URL")
    parser.add_argument("--server-id", required=True, help="Server ID from enrollment")
    parser.add_argument("--token", required=True, help="One-time enrollment token")
    parser.add_argument("--interval", type=int, default=5, help="Sampling interval in seconds")
    args = parser.parse_args()
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
    while True:
        try:
            send_sample(args.url, args.server_id, args.token)
            LOG.info("Metrics sent for %s", args.server_id)
        except (OSError, urllib.error.URLError, RuntimeError) as exc:
            LOG.warning("Could not send metrics: %s", exc)
        time.sleep(max(2, args.interval))


if __name__ == "__main__":
    run()
