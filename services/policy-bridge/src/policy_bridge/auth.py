# SPDX-License-Identifier: Apache-2.0
"""Khoá chia sẻ → token phiên HMAC (C13, mục "Xác thực").

- Khoá đọc từ file quyền 0600 (nhóm và người khác không đọc được), tối thiểu `MIN_KEY_LENGTH` ký tự.
- So khoá trong thời gian hằng: so SHA-256 của hai bên bằng `hmac.compare_digest`, nên thời gian không phụ
  thuộc độ dài hay tiền tố trùng.
- Token `v1.<expMs>.<nonce>.<mac>` là bearer 8 giờ, ký bằng khoá con dẫn xuất từ khoá chia sẻ và chữ ký policy: đổi
  khoá hoặc đổi model thì token cũ mất hiệu lực; khởi động lại bridge với cùng khoá và cùng model thì token còn hạn
  vẫn dùng được. Không có cách thu hồi riêng một token.
- Không lớp nào ở đây ghi log, và `__repr__` không lộ khoá.
"""

from __future__ import annotations

import base64
import hashlib
import hmac
import os
import secrets
import stat
import time
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path

from .protocol import MIN_KEY_LENGTH, TOKEN_TTL_S

_TOKEN_KEY_LABEL = b"faibotic-bridge/token-key/v1"
_TOKEN_MAC_LABEL = "faibotic-bridge/token/v1"  # noqa: S105 (nhãn tách miền, không phải bí mật)
_MAX_TOKEN_LEN = 128


class KeyFileError(Exception):
    pass


def _b64(b: bytes) -> str:
    return base64.urlsafe_b64encode(b).rstrip(b"=").decode("ascii")


def _unb64(s: str) -> bytes:
    if (
        not s
        or len(s) > 64
        or any(c not in "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_" for c in s)
    ):
        raise ValueError("base64url sai")
    return base64.urlsafe_b64decode(s + "=" * (-len(s) % 4))


def generate_key() -> str:
    """Khoá mới: 32 byte ngẫu nhiên, base64url không đệm (43 ký tự)."""
    return _b64(secrets.token_bytes(32))


def write_key_file(path: Path) -> str:
    """Tạo file khoá mới quyền 0600; không ghi đè file đã có."""
    key = generate_key()
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(fd, "w", encoding="ascii") as f:
        f.write(key + "\n")
    return key


def read_key_file(path: Path) -> str:
    """Đọc khoá; từ chối file nhóm hoặc người khác đọc được, khoá quá ngắn, hoặc có ký tự điều khiển."""
    try:
        st = path.stat()
    except OSError as e:
        raise KeyFileError(f"không đọc được file khoá: {path}") from e
    if not stat.S_ISREG(st.st_mode):
        raise KeyFileError("file khoá phải là file thường")
    if st.st_mode & 0o077:
        raise KeyFileError(f"file khoá phải có quyền 0600 (chmod 600 {path})")
    key = path.read_text(encoding="utf-8").strip()
    if len(key) < MIN_KEY_LENGTH:
        raise KeyFileError(f"khoá phải dài ít nhất {MIN_KEY_LENGTH} ký tự")
    if any(ord(c) < 0x20 or ord(c) == 0x7F for c in key):
        raise KeyFileError("khoá có ký tự điều khiển")
    return key


@dataclass(frozen=True)
class Session:
    token: str
    expires_at_ms: int


class Authenticator:
    """Kiểm khoá, cấp và kiểm token. `now_ms` thay được trong test."""

    def __init__(
        self,
        key: str,
        ttl_s: int = TOKEN_TTL_S,
        now_ms: Callable[[], int] = lambda: int(time.time() * 1000),
        context: bytes = b"",
    ) -> None:
        """`context`: dữ liệu gắn vào khoá ký token (bridge truyền SHA-256 của `PolicySpec`), để token cấp cho một
        model không dùng được khi bridge chạy lại với model khác."""
        kb = key.encode("utf-8")
        self._key_digest = hashlib.sha256(kb).digest()
        self._token_key = hmac.new(kb, _TOKEN_KEY_LABEL + b"|" + context, hashlib.sha256).digest()
        self._ttl_ms = ttl_s * 1000
        self._now_ms = now_ms

    def __repr__(self) -> str:
        return "Authenticator(<ẩn>)"

    def now_ms(self) -> int:
        """Đồng hồ dùng để cấp và kiểm token (ms Unix)."""
        return self._now_ms()

    def _mac(self, exp_ms: int, nonce: str) -> bytes:
        msg = f"{_TOKEN_MAC_LABEL}|{exp_ms}|{nonce}".encode("ascii")
        return hmac.new(self._token_key, msg, hashlib.sha256).digest()

    def check_key(self, candidate: str) -> bool:
        digest = hashlib.sha256(candidate.encode("utf-8", "surrogatepass")).digest()
        return hmac.compare_digest(digest, self._key_digest)

    def issue(self) -> Session:
        exp = self._now_ms() + self._ttl_ms
        nonce = _b64(secrets.token_bytes(16))
        return Session(token=f"v1.{exp}.{nonce}.{_b64(self._mac(exp, nonce))}", expires_at_ms=exp)

    def verify_token(self, token: str) -> Session | None:
        """Token hợp lệ và còn hạn thì trả phiên; ngược lại `None` (không phân biệt lý do với bên ngoài)."""
        if len(token) > _MAX_TOKEN_LEN:
            return None
        parts = token.split(".")
        if len(parts) != 4 or parts[0] != "v1" or not parts[1].isdigit() or len(parts[1]) > 16:
            return None
        exp = int(parts[1])
        try:
            _unb64(parts[2])
            mac = _unb64(parts[3])
        except ValueError:
            return None
        if not hmac.compare_digest(mac, self._mac(exp, parts[2])):
            return None
        now = self._now_ms()
        # Token có hạn xa hơn TTL không thể do khoá này cấp đúng cách: từ chối.
        if exp <= now or exp > now + self._ttl_ms + 60_000:
            return None
        return Session(token=token, expires_at_ms=exp)

    def check_hello(self, key: str | None, token: str | None) -> Session | None:
        if key is not None:
            return self.issue() if self.check_key(key) else None
        if token is not None:
            return self.verify_token(token)
        return None
