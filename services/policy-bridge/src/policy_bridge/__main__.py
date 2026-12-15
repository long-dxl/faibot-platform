# SPDX-License-Identifier: Apache-2.0
"""Dòng lệnh: `python -m policy_bridge gen-key <file>` và `python -m policy_bridge serve ...`."""

from __future__ import annotations

import argparse
import asyncio
import hashlib
import ipaddress
import logging
import signal
import ssl
import sys
from pathlib import Path

from . import DEFAULT_PORT
from .auth import Authenticator, KeyFileError, read_key_file, write_key_file
from .policies import BridgePolicy, FakePolicy
from .protocol import CameraSpec, dumps
from .server import Bridge, BridgeLimits, listening_port

log = logging.getLogger("policy_bridge")


def _is_loopback(host: str) -> bool:
    if host == "localhost":
        return True
    try:
        return ipaddress.ip_address(host).is_loopback
    except ValueError:
        return False


def _camera(s: str) -> CameraSpec:
    name, _, size = s.partition("=")
    w, _, h = size.partition("x")
    if not name or not w.isdigit() or not h.isdigit():
        raise argparse.ArgumentTypeError("camera dạng <tên>=<rộng>x<cao>, ví dụ front=640x480")
    return CameraSpec(name, int(w), int(h))


def build_parser() -> argparse.ArgumentParser:
    ap = argparse.ArgumentParser(prog="policy_bridge", description="Cầu nối policy LeRobot 0.6.1 qua WebSocket.")
    sub = ap.add_subparsers(dest="cmd", required=True)

    g = sub.add_parser("gen-key", help="tạo file khoá chia sẻ mới (quyền 0600, không ghi đè)")
    g.add_argument("file", type=Path)

    s = sub.add_parser("serve", help="chạy bridge")
    s.add_argument("--key-file", type=Path, required=True, help="file khoá chia sẻ, quyền 0600")
    s.add_argument("--host", default="127.0.0.1")
    s.add_argument("--port", type=int, default=DEFAULT_PORT, help="0: chọn cổng trống")
    s.add_argument("--tls-cert", type=Path, help="chứng chỉ (ví dụ từ `tailscale cert`)")
    s.add_argument("--tls-key", type=Path)
    s.add_argument(
        "--behind-proxy",
        action="store_true",
        help="TLS do proxy phía trước đảm nhận (Cloudflare Tunnel, cổng công khai của HF Jobs)",
    )
    s.add_argument("--policy", choices=["fake", "lerobot"], default="fake")
    s.add_argument("--checkpoint", help="thư mục hoặc repo `pretrained_model` của LeRobot (--policy lerobot)")
    s.add_argument("--device", default="cpu")
    s.add_argument("--actions-per-chunk", type=int)
    s.add_argument("--fps", type=float, default=30)
    s.add_argument("--state-names", nargs="+")
    s.add_argument("--fake-chunk", type=int, default=50)
    s.add_argument("--fake-delay-ms", type=float, default=0)
    s.add_argument("--fake-camera", type=_camera, action="append", help="lặp lại được; mặc định front=640x480")
    s.add_argument("--fake-task", action="store_true", help="policy giả đòi câu lệnh ngôn ngữ")
    s.add_argument("--print-port", action="store_true", help="in `PORT <số>` khi đã mở cổng (cho test)")
    s.add_argument("--verbose", action="store_true")
    return ap


def make_policy(a: argparse.Namespace) -> BridgePolicy:
    if a.policy == "fake":
        return FakePolicy(
            chunk_size=a.fake_chunk,
            cameras=tuple(a.fake_camera or [CameraSpec("front", 640, 480)]),
            fps=a.fps,
            needs_task=a.fake_task,
            delay_ms=a.fake_delay_ms,
        )
    if not a.checkpoint:
        raise SystemExit("--policy lerobot cần --checkpoint")
    from .lerobot_policy import LeRobotPolicy

    names = tuple(a.state_names) if a.state_names else None
    return LeRobotPolicy(
        a.checkpoint, device=a.device, actions_per_chunk=a.actions_per_chunk, fps=a.fps, state_names=names
    )


async def _serve(a: argparse.Namespace, bridge: Bridge, ctx: ssl.SSLContext | None) -> None:
    stop = asyncio.Event()
    loop = asyncio.get_running_loop()
    for sig in (signal.SIGINT, signal.SIGTERM):
        loop.add_signal_handler(sig, stop.set)
    async with bridge.serve(a.host, a.port, ssl=ctx) as server:
        port = listening_port(server)
        scheme = "wss" if ctx else "ws"
        log.info("bridge mở %s://%s:%d/ws (policy %s)", scheme, a.host, port, bridge.policy.spec.policy_type)
        if a.print_port:
            print(f"PORT {port}", flush=True)
        await stop.wait()
    bridge.close()


def main(argv: list[str] | None = None) -> int:
    a = build_parser().parse_args(argv)
    logging.basicConfig(
        level=logging.DEBUG if getattr(a, "verbose", False) else logging.INFO,
        format="%(asctime)s %(levelname)s %(message)s",
        stream=sys.stderr,
    )
    if a.cmd == "gen-key":
        try:
            write_key_file(a.file)
        except FileExistsError:
            print(f"{a.file} đã có; không ghi đè", file=sys.stderr)
            return 1
        print(f"đã tạo {a.file} (quyền 0600); chuyển khoá cho người dùng Studio qua kênh riêng", file=sys.stderr)
        return 0

    if bool(a.tls_cert) != bool(a.tls_key):
        print("--tls-cert và --tls-key phải đi cùng nhau", file=sys.stderr)
        return 2
    if not a.tls_cert and not a.behind_proxy and not _is_loopback(a.host):
        print(
            "Từ chối mở ws:// không mã hoá trên địa chỉ không phải loopback. Dùng --tls-cert/--tls-key "
            "(tailscale cert) hoặc --behind-proxy khi TLS do tunnel đảm nhận.",
            file=sys.stderr,
        )
        return 2
    try:
        key = read_key_file(a.key_file)
    except KeyFileError as e:
        print(str(e), file=sys.stderr)
        return 2
    ctx = None
    if a.tls_cert:
        ctx = ssl.create_default_context(ssl.Purpose.CLIENT_AUTH)
        ctx.minimum_version = ssl.TLSVersion.TLSv1_2
        ctx.load_cert_chain(a.tls_cert, a.tls_key)
    policy = make_policy(a)
    spec_digest = hashlib.sha256(dumps(policy.spec.to_json()).encode("utf-8")).digest()
    limits = BridgeLimits(max_pending_per_ip=None) if a.behind_proxy else BridgeLimits()
    bridge = Bridge(policy, Authenticator(key, context=spec_digest), limits)
    del key
    asyncio.run(_serve(a, bridge, ctx))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
