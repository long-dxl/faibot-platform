# SPDX-License-Identifier: Apache-2.0
"""T6.6 (phần đơn vị): khoá chia sẻ, token phiên HMAC 8 giờ, file khoá 0600."""

from __future__ import annotations

import os
from pathlib import Path

import pytest
from conftest import KEY

from policy_bridge.auth import Authenticator, KeyFileError, read_key_file, write_key_file
from policy_bridge.protocol import TOKEN_TTL_S


class Clock:
    def __init__(self) -> None:
        self.t = 1_767_225_600_000

    def __call__(self) -> int:
        return self.t


def test_khoa_dung_sai() -> None:
    a = Authenticator(KEY)
    assert a.check_key(KEY)
    assert not a.check_key(KEY + "x")
    assert not a.check_key(KEY[:-1])
    assert not a.check_key("")
    assert not a.check_key("\ud800")  # surrogate lẻ không làm hàm ném
    assert KEY not in repr(a)


def test_token_8_gio_roi_het_han() -> None:
    clock = Clock()
    a = Authenticator(KEY, now_ms=clock)
    s = a.issue()
    assert s.expires_at_ms == clock.t + TOKEN_TTL_S * 1000
    assert TOKEN_TTL_S == 8 * 3600
    assert KEY not in s.token
    assert a.verify_token(s.token) == s
    clock.t = s.expires_at_ms - 1
    assert a.verify_token(s.token) is not None
    clock.t = s.expires_at_ms
    assert a.verify_token(s.token) is None


def test_token_sai_hoac_khoa_khac() -> None:
    clock = Clock()
    a = Authenticator(KEY, now_ms=clock)
    s = a.issue()
    other = Authenticator(KEY + "-khac", now_ms=clock)
    assert other.verify_token(s.token) is None
    v, exp, nonce, mac = s.token.split(".")
    assert a.verify_token(f"{v}.{int(exp) + 1}.{nonce}.{mac}") is None
    flipped = ("A" if mac[0] != "A" else "B") + mac[1:]
    assert a.verify_token(f"{v}.{exp}.{nonce}.{flipped}") is None
    for bad in ["", "v1", "v2." + s.token[3:], s.token + ".x", "v1.abc.x.y", s.token + "A" * 200]:
        assert a.verify_token(bad) is None


def test_token_con_dung_sau_khoi_dong_lai_cung_khoa() -> None:
    clock = Clock()
    s = Authenticator(KEY, now_ms=clock).issue()
    assert Authenticator(KEY, now_ms=clock).verify_token(s.token) == s


def test_token_gan_voi_model() -> None:
    clock = Clock()
    s = Authenticator(KEY, now_ms=clock, context=b"spec-a").issue()
    assert Authenticator(KEY, now_ms=clock, context=b"spec-a").verify_token(s.token) == s
    assert Authenticator(KEY, now_ms=clock, context=b"spec-b").verify_token(s.token) is None


def test_hello_khong_gia_han_token() -> None:
    clock = Clock()
    a = Authenticator(KEY, now_ms=clock)
    s = a.issue()
    clock.t += 3_600_000
    again = a.check_hello(None, s.token)
    assert again is not None
    assert again.expires_at_ms == s.expires_at_ms


def test_file_khoa(tmp_path: Path) -> None:
    f = tmp_path / "bridge.key"
    key = write_key_file(f)
    assert len(key) == 43
    assert (f.stat().st_mode & 0o777) == 0o600
    assert read_key_file(f) == key
    with pytest.raises(FileExistsError):
        write_key_file(f)
    os.chmod(f, 0o640)
    with pytest.raises(KeyFileError, match="0600"):
        read_key_file(f)
    short = tmp_path / "short.key"
    short.write_text("ngan\n")
    os.chmod(short, 0o600)
    with pytest.raises(KeyFileError, match="ít nhất"):
        read_key_file(short)
    with pytest.raises(KeyFileError):
        read_key_file(tmp_path / "khong-co.key")
