# SPDX-License-Identifier: Apache-2.0
"""Máy chủ thử cho cổng công khai của HF Jobs: HTTP /health và WebSocket echo.

Chỉ dùng thư viện chuẩn (image python:3.12 không cần pip install).
Chạy: python echo_ws.py [cổng]   (mặc định 8000). Tự thoát sau PROBE_MAX_SECONDS (mặc định 480).
PROBE_WS_PATH: nếu đặt, chỉ nhận WebSocket đúng đường dẫn này (đường có chuỗi ngẫu nhiên cho cổng công khai);
  sai đường dẫn thì trả HTTP 404, không nâng cấp lên WebSocket.
PROBE_HELLO: nếu đặt, thông điệp đầu tiên phải đúng chuỗi này (mô phỏng bridge xác thực ở thông điệp đầu);
  sai thì đóng với mã 1008, đúng thì trả "ready" rồi mới echo.
Log ra stdout: thời điểm khởi động, mỗi kết nối, số thông điệp; không in header (có thể chứa token).
"""

from __future__ import annotations

import asyncio
import base64
import hashlib
import os
import struct
import sys
import time

GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
T0 = time.monotonic()


def log(msg: str) -> None:
    print(f"[{time.monotonic() - T0:8.3f}s] {msg}", flush=True)


async def read_frame(reader: asyncio.StreamReader) -> tuple[int, bytes]:
    b1, b2 = await reader.readexactly(2)
    opcode = b1 & 0x0F
    masked = b2 & 0x80
    length = b2 & 0x7F
    if length == 126:
        (length,) = struct.unpack("!H", await reader.readexactly(2))
    elif length == 127:
        (length,) = struct.unpack("!Q", await reader.readexactly(8))
    mask = await reader.readexactly(4) if masked else b"\x00\x00\x00\x00"
    data = bytearray(await reader.readexactly(length))
    for i in range(length):
        data[i] ^= mask[i % 4]
    return opcode, bytes(data)


def frame(opcode: int, payload: bytes) -> bytes:
    n = len(payload)
    if n < 126:
        head = struct.pack("!BB", 0x80 | opcode, n)
    elif n < 1 << 16:
        head = struct.pack("!BBH", 0x80 | opcode, 126, n)
    else:
        head = struct.pack("!BBQ", 0x80 | opcode, 127, n)
    return head + payload


async def handle(reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
    try:
        request = await reader.readuntil(b"\r\n\r\n")
    except (asyncio.IncompleteReadError, asyncio.LimitOverrunError):
        writer.close()
        return
    lines = request.decode("latin-1").split("\r\n")
    path = lines[0].split(" ")[1] if " " in lines[0] else "/"
    headers = {k.strip().lower(): v.strip() for k, _, v in (ln.partition(":") for ln in lines[1:] if ln)}
    if headers.get("upgrade", "").lower() != "websocket":
        body = b"ok\n"
        status = "200 OK" if path.startswith("/health") else "404 Not Found"
        log(f"http {path.split('?')[0]} -> {status}")
        writer.write(
            f"HTTP/1.1 {status}\r\nContent-Type: text/plain\r\nContent-Length: {len(body)}\r\n"
            "Access-Control-Allow-Origin: *\r\nConnection: close\r\n\r\n".encode() + body
        )
        await writer.drain()
        writer.close()
        return
    ws_path = os.environ.get("PROBE_WS_PATH")
    if ws_path and path.split("?")[0] != ws_path:
        log("ws rejected: wrong path")
        writer.write(b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
        await writer.drain()
        writer.close()
        return
    accept = base64.b64encode(hashlib.sha1((headers["sec-websocket-key"] + GUID).encode()).digest()).decode()
    writer.write(
        (
            "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n"
            f"Sec-WebSocket-Accept: {accept}\r\n\r\n"
        ).encode()
    )
    await writer.drain()
    log("ws open")
    count = 0
    hello = os.environ.get("PROBE_HELLO")
    try:
        while True:
            opcode, data = await read_frame(reader)
            if opcode == 0x8:
                writer.write(frame(0x8, data[:2]))
                break
            if opcode == 0x9:
                writer.write(frame(0xA, data))
            elif opcode in (0x1, 0x2) and hello is not None:
                if data.decode("utf-8", "replace") != hello:
                    log("ws rejected: wrong hello")
                    writer.write(frame(0x8, struct.pack("!H", 1008)))
                    await writer.drain()
                    break
                hello = None
                writer.write(frame(0x1, b"ready"))
            elif opcode in (0x1, 0x2):
                count += 1
                writer.write(frame(opcode, data))
            await writer.drain()
    except (asyncio.IncompleteReadError, ConnectionError):
        pass
    log(f"ws close after {count} messages")
    writer.close()


async def main(port: int, max_seconds: float) -> None:
    server = await asyncio.start_server(handle, "0.0.0.0", port)
    log(f"listening on :{port}, auto-exit after {max_seconds:.0f}s")
    async with server:
        try:
            await asyncio.wait_for(server.serve_forever(), timeout=max_seconds)
        except (asyncio.TimeoutError, TimeoutError):
            log("max time reached, exiting")


if __name__ == "__main__":
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 8000
    asyncio.run(main(port, float(os.environ.get("PROBE_MAX_SECONDS", "480"))))
