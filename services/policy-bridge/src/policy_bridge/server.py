# SPDX-License-Identifier: Apache-2.0
"""Máy chủ WebSocket của policy-bridge (C13).

An toàn theo OWASP WebSocket Security Cheat Sheet:
- Xác thực trong thông điệp đầu; trước đó không gửi gì; hết `auth_timeout_s` thì đóng.
- Giới hạn cỡ thông điệp: `HELLO_MAX_BYTES` trước xác thực, `max_message_bytes` sau đó (thư viện đóng 1009).
- Giới hạn số kết nối chưa xác thực; sai khoá thì chờ `fail_delay_s` rồi mới đóng (làm chậm dò khoá).
- So khoá thời gian hằng (`auth.py`); log không chứa khoá, token, đường dẫn hay nội dung thông điệp.
- Chỉ `/ws` và `/healthz`; đường dẫn khác (kể cả `/ws?...`) trả 404.
"""

from __future__ import annotations

import asyncio
import contextlib
import itertools
import logging
import time
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from http import HTTPStatus
from typing import Any

import numpy as np
from websockets.asyncio.server import Server, ServerConnection, serve
from websockets.exceptions import ConnectionClosed
from websockets.http11 import Request, Response

from . import protocol as p
from .auth import Authenticator, Session
from .images import ImageError, decode_image
from .policies import BridgePolicy, PolicyInput

log = logging.getLogger("policy_bridge")


@dataclass(frozen=True)
class BridgeLimits:
    auth_timeout_s: float = p.AUTH_TIMEOUT_S
    hello_max_bytes: int = p.HELLO_MAX_BYTES
    max_message_bytes: int = p.MAX_MESSAGE_BYTES
    #: Trần tổng số kết nối chưa xác thực. Vượt trần thì kết nối chờ lâu nhất bị đóng (`overloaded`), không phải
    #: kết nối mới: client hợp lệ gửi `hello` ngay sau khi mở nên luôn vào được, trừ khi kẻ tấn công mở được hơn
    #: `max_pending` kết nối trong đúng khoảng một lượt đi-về của client đó.
    max_pending: int = 256
    #: Trần kết nối chưa xác thực trên mỗi địa chỉ IP (cũng đuổi kết nối cũ nhất). `None`: tắt, dùng khi bridge đứng
    #: sau proxy (mọi kết nối cùng một IP của proxy).
    max_pending_per_ip: int | None = 8
    fail_delay_s: float = 1.0
    #: Trần số kết nối đang chờ đóng sau khi sai khoá; vượt thì đóng ngay, không chờ `fail_delay_s`.
    max_failing: int = 64
    idle_timeout_s: float = 120.0


class _Closed(Exception):
    def __init__(self, reason: str) -> None:
        self.reason = reason


class Bridge:
    def __init__(self, policy: BridgePolicy, auth: Authenticator, limits: BridgeLimits | None = None) -> None:
        self.policy = policy
        self.auth = auth
        self.limits = limits or BridgeLimits()
        self._executor = ThreadPoolExecutor(max_workers=1, thread_name_prefix="policy")
        self._policy_lock = asyncio.Lock()
        # Kết nối chưa xác thực theo thứ tự mở (cũ trước) → địa chỉ IP. Rời khỏi đây ngay khi nhận thông điệp đầu,
        # nên chờ `fail_delay_s` hay kiểm khoá không chiếm chỗ của kết nối đang chờ.
        self._pending: dict[ServerConnection, str] = {}
        self._failing = 0
        self._active: ServerConnection | None = None
        self._ids = itertools.count(1)
        self._tasks: set[asyncio.Task[None]] = set()

    # ------------------------------------------------------------ HTTP

    def process_request(self, conn: ServerConnection, request: Request) -> Response | None:
        if request.path == p.HEALTH_PATH:
            return conn.respond(HTTPStatus.OK, "ok\n")
        if request.path != p.WS_PATH:
            return conn.respond(HTTPStatus.NOT_FOUND, "")
        return None

    # ------------------------------------------------------------ kết nối

    async def handler(self, ws: ServerConnection) -> None:
        cid = next(self._ids)
        peer = _peer(ws)
        self._admit(ws, peer)
        try:
            session = await self._authenticate(ws, cid, peer)
        finally:
            self._pending.pop(ws, None)
        if session is None:
            return
        await self._serve_session(ws, cid, session)

    def _admit(self, ws: ServerConnection, peer: str) -> None:
        """Ghi nhận kết nối chờ xác thực; quá trần thì đuổi kết nối chờ cũ nhất (toàn cục, rồi theo IP)."""
        lim = self.limits
        if lim.max_pending_per_ip is not None:
            same = [c for c, ip in self._pending.items() if ip == peer]
            while len(same) >= lim.max_pending_per_ip:
                self._evict(same.pop(0), "quá nhiều kết nối chờ từ một địa chỉ")
        while len(self._pending) >= lim.max_pending:
            self._evict(next(iter(self._pending)), "quá nhiều kết nối chờ xác thực")
        self._pending[ws] = peer

    def _evict(self, ws: ServerConnection, why: str) -> None:
        self._pending.pop(ws, None)
        log.info("đóng một kết nối chưa xác thực: %s", why)
        self._spawn(ws.close(p.CLOSE["overloaded"]))

    async def _authenticate(self, ws: ServerConnection, cid: int, peer: str) -> Session | None:
        ws.protocol.max_size = self.limits.hello_max_bytes
        try:
            first = await asyncio.wait_for(ws.recv(), self.limits.auth_timeout_s)
        except TimeoutError:
            log.info("kết nối %d từ %s: không xác thực trong hạn", cid, peer)
            self._pending.pop(ws, None)
            await ws.close(p.CLOSE["auth_timeout"])
            return None
        except ConnectionClosed as e:
            log.info("kết nối %d từ %s: đóng trước khi xác thực (%s)", cid, peer, _code(e))
            return None
        self._pending.pop(ws, None)
        session: Session | None = None
        how = "khoá"
        if isinstance(first, str):
            try:
                msg = p.decode_text(first)
            except p.ProtocolError as e:
                if e.close == "version_mismatch":
                    log.info("kết nối %d từ %s: sai phiên bản giao thức", cid, peer)
                    await ws.close(p.CLOSE["version_mismatch"])
                    return None
                msg = None
            if msg is not None and msg.type == "hello":
                key = msg.body.get("key")
                token = msg.body.get("token")
                session = self.auth.check_hello(key, token)
                how = "khoá" if key is not None else "token"
        if session is None:
            log.warning("kết nối %d từ %s: xác thực thất bại", cid, peer)
            if self._failing < self.limits.max_failing:
                self._failing += 1
                try:
                    await asyncio.sleep(self.limits.fail_delay_s)
                finally:
                    self._failing -= 1
            await ws.close(p.CLOSE["unauthorized"])
            return None
        log.info("kết nối %d từ %s: xác thực bằng %s", cid, peer, how)
        return session

    async def _serve_session(self, ws: ServerConnection, cid: int, session: Session) -> None:
        old, self._active = self._active, ws
        if old is not None:
            log.info("kết nối %d thay phiên cũ", cid)
            # Không chờ: kết nối cũ có thể đã chết mà chưa ai biết (nối lại sau khi đứt mạng).
            self._spawn(old.close(p.CLOSE["replaced"]))
        ws.protocol.max_size = self.limits.max_message_bytes
        expiry = asyncio.create_task(self._expire(ws, cid, session.expires_at_ms))
        busy: asyncio.Task[None] | None = None
        try:
            # Phiên mới luôn bắt đầu với trạng thái policy đã xoá (client không cần gửi reset sau khi nối lại).
            async with self._policy_lock:
                await asyncio.get_running_loop().run_in_executor(self._executor, self.policy.reset)
            await ws.send(
                p.welcome(session.token, session.expires_at_ms, self.policy.spec, self.limits.max_message_bytes)
            )
            while True:
                data = await asyncio.wait_for(ws.recv(), self.limits.idle_timeout_s)
                if isinstance(data, str):
                    msg = p.decode_text(data)
                    seq = int(msg.body.get("seq", 0))
                    if msg.type == "ping":
                        await ws.send(p.encode_text("pong", seq=seq))
                    elif msg.type == "reset":
                        self._spawn(self._reset(ws, seq))
                    else:
                        raise _Closed("protocol_error")
                    continue
                obs = p.decode_binary(data)
                if not isinstance(obs, p.ObsMessage):
                    raise _Closed("protocol_error")
                if busy is not None and not busy.done():
                    await ws.send(p.error(obs.seq, "policy.busy", "đang suy luận"))
                    continue
                busy = asyncio.create_task(self._infer(ws, obs))
        except p.ProtocolError as e:
            log.info("kết nối %d: thông điệp sai dạng", cid)
            await ws.close(p.CLOSE[e.close if e.close in p.CLOSE else "protocol_error"])
        except _Closed as e:
            log.info("kết nối %d: thông điệp sai loại", cid)
            await ws.close(p.CLOSE[e.reason])
        except TimeoutError:
            log.info("kết nối %d: không hoạt động quá lâu", cid)
            await ws.close(1000)
        except ConnectionClosed as e:
            log.info("kết nối %d: đóng (%s)", cid, _code(e))
        except (RecursionError, ValueError, TypeError, KeyError) as e:
            # Thông điệp lạ lọt qua bộ kiểm (ví dụ JSON lồng quá sâu): đóng như sai dạng, không in traceback.
            log.info("kết nối %d: thông điệp không xử lý được (%s)", cid, type(e).__name__)
            await ws.close(p.CLOSE["protocol_error"])
        finally:
            expiry.cancel()
            if busy is not None:
                with contextlib.suppress(BaseException):
                    await busy
            if self._active is ws:
                self._active = None

    def _spawn(self, coro: Any) -> None:
        task: asyncio.Task[None] = asyncio.create_task(coro)
        self._tasks.add(task)
        task.add_done_callback(self._tasks.discard)

    async def _expire(self, ws: ServerConnection, cid: int, expires_at_ms: int) -> None:
        await asyncio.sleep(max(0.0, (expires_at_ms - self.auth.now_ms()) / 1000))
        log.info("kết nối %d: token hết hạn", cid)
        await ws.close(p.CLOSE["session_expired"])

    # ------------------------------------------------------------ policy

    def _check(self, obs: p.ObsMessage) -> str | None:
        spec = self.policy.spec
        if obs.state.size != len(spec.state_names):
            return "state sai chiều"
        want = {c.name: c for c in spec.cameras}
        got = {im.name for im in obs.images}
        if got != set(want) or len(obs.images) != len(want):
            return "thiếu hoặc thừa camera"
        for im in obs.images:
            c = want[im.name]
            if (im.width, im.height) != (c.width, c.height):
                return f"ảnh {im.name} sai cỡ"
        if spec.needs_task and not obs.task:
            return "thiếu task"
        return None

    def _check_actions(self, actions: Any) -> str | None:
        """Cụm phải đúng (`chunk_size`, số tên action), float32 hữu hạn, như `PolicySpec` đã gửi trong `welcome`."""
        spec = self.policy.spec
        want = (spec.chunk_size, len(spec.action_names))
        if not isinstance(actions, np.ndarray) or actions.shape != want:
            return f"cụm sai hình dạng, cần {want}"
        if not np.isfinite(actions).all():
            return "cụm có NaN hoặc vô cực"
        return None

    async def _infer(self, ws: ServerConnection, obs: p.ObsMessage) -> None:
        problem = self._check(obs)
        if problem is None:
            try:
                images = {im.name: decode_image(im) for im in obs.images}
            except ImageError as e:
                problem = str(e)
        if problem is not None:
            with contextlib.suppress(ConnectionClosed):
                await ws.send(p.error(obs.seq, "policy.shape_mismatch", problem))
            return
        inp = PolicyInput(state=obs.state, images=images, task=obs.task)
        loop = asyncio.get_running_loop()
        t0 = time.perf_counter()
        try:
            async with self._policy_lock:
                actions = await loop.run_in_executor(self._executor, self.policy.infer, inp)
        except Exception as e:
            log.error("suy luận lỗi: %s", type(e).__name__)
            with contextlib.suppress(ConnectionClosed):
                await ws.send(p.error(obs.seq, "policy.inference_failed", type(e).__name__))
            return
        ms = (time.perf_counter() - t0) * 1000
        bad = self._check_actions(actions)
        if bad is not None:
            log.error("policy trả cụm sai: %s", bad)
            with contextlib.suppress(ConnectionClosed):
                await ws.send(p.error(obs.seq, "policy.inference_failed", bad))
            return
        msg = p.ActionsMessage(seq=obs.seq, tick=obs.tick, actions=actions, inference_ms=ms)
        with contextlib.suppress(ConnectionClosed):
            await ws.send(p.encode_actions(msg))

    async def _reset(self, ws: ServerConnection, seq: int) -> None:
        loop = asyncio.get_running_loop()
        async with self._policy_lock:
            await loop.run_in_executor(self._executor, self.policy.reset)
        with contextlib.suppress(ConnectionClosed):
            await ws.send(p.encode_text("reset_ok", seq=seq))

    # ------------------------------------------------------------ chạy

    def serve(self, host: str, port: int, ssl: Any = None) -> Any:
        """Trả context manager `serve` của websockets; `max_size` đầu tiên là cỡ `hello`.

        Logger `websockets` bị giữ ở mức WARNING: ở mức DEBUG nó in nội dung khung, gồm cả `hello`.
        """
        logging.getLogger("websockets").setLevel(logging.WARNING)
        server_log = logging.getLogger("websockets.server")
        if not any(isinstance(f, _QuietHandshakeFailures) for f in server_log.filters):
            server_log.addFilter(_QuietHandshakeFailures())
        return serve(
            self.handler,
            host,
            port,
            ssl=ssl,
            process_request=self.process_request,
            max_size=self.limits.hello_max_bytes,
            max_queue=4,
            open_timeout=self.limits.auth_timeout_s,
            ping_interval=20,
            ping_timeout=20,
            close_timeout=2,
            server_header=None,
        )

    def close(self) -> None:
        self._executor.shutdown(wait=False, cancel_futures=True)


class _QuietHandshakeFailures(logging.Filter):
    """Bắt tay hỏng (máy quét cổng, kết nối bị ngắt giữa chừng) là chuyện thường trên cổng công khai: hạ ERROR kèm
    traceback của websockets xuống một dòng INFO."""

    def filter(self, record: logging.LogRecord) -> bool:
        if record.getMessage().startswith("opening handshake failed"):
            record.levelno, record.levelname = logging.INFO, "INFO"
            record.exc_info, record.exc_text = None, None
        return True


def _peer(ws: ServerConnection) -> str:
    addr: Any = ws.remote_address
    return str(addr[0]) if isinstance(addr, tuple) and addr else "?"


def _code(e: ConnectionClosed) -> str:
    r = e.rcvd or e.sent
    return str(r.code) if r is not None else "không mã"


def listening_port(server: Server) -> int:
    for sock in server.sockets:
        return int(sock.getsockname()[1])
    raise RuntimeError("máy chủ chưa mở cổng")
