# SPDX-License-Identifier: Apache-2.0
"""T6.1a (bridge trả cụm đúng kích thước cho client thử) và T6.6 (từ chối, đóng, không lộ khoá) trên cổng thật."""

from __future__ import annotations

import json
import logging
import time
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any

import numpy as np
import numpy.typing as npt
import pytest
from conftest import KEY, build_tiny_act, needs_lerobot
from websockets.exceptions import ConnectionClosed, InvalidStatus
from websockets.sync.client import connect
from websockets.sync.connection import Connection

from policy_bridge import protocol as p
from policy_bridge.auth import Authenticator
from policy_bridge.images import encode_jpeg
from policy_bridge.policies import FakePolicy
from policy_bridge.server import BridgeLimits

CAM = p.CameraSpec("front", 64, 48)


def fake(**kw: Any) -> FakePolicy:
    return FakePolicy(chunk_size=kw.pop("chunk_size", 50), cameras=(CAM,), **kw)


def hello(ws: Connection, key: str = KEY) -> dict[str, Any]:
    ws.send(p.hello_key(key))
    msg = p.decode_text(ws.recv(timeout=5))
    assert msg.type == "welcome"
    return msg.body


def obs(seq: int, state: npt.NDArray[Any], img: npt.NDArray[np.uint8], encoding: str = "jpeg", tick: int = 0) -> bytes:
    data = encode_jpeg(img) if encoding == "jpeg" else img.tobytes()
    part = p.ImagePart("front", encoding, img.shape[1], img.shape[0], data)  # type: ignore[arg-type]
    return p.encode_obs(p.ObsMessage(seq, tick, 1000.0, state.astype(np.float32), (part,)))


def recv_bin(ws: Connection, timeout: float = 5) -> p.ObsMessage | p.ActionsMessage:
    data = ws.recv(timeout=timeout)
    assert isinstance(data, bytes), data
    return p.decode_binary(data)


def close_code(ws: Connection, timeout: float = 6) -> tuple[int, list[Any], float]:
    """Đọc tới khi đóng; trả mã đóng, các thông điệp nhận được trước đó, và thời gian chờ."""
    got: list[Any] = []
    t0 = time.monotonic()
    try:
        while True:
            got.append(ws.recv(timeout=timeout))
    except ConnectionClosed as e:
        code = e.rcvd.code if e.rcvd is not None else -1
        return code, got, time.monotonic() - t0


# ---------------------------------------------------------------- T6.1a


def test_t6_1a_policy_gia_tra_cum_dung_kich_thuoc(run_bridge: Any) -> None:
    rb = run_bridge(fake())
    with connect(rb.url) as ws:
        w = hello(ws)
        assert w["spec"]["chunkSize"] == 50
        assert w["spec"]["cameras"] == [{"name": "front", "width": 64, "height": 48}]
        state = np.arange(6, dtype=np.float32) * 10
        img = np.full((48, 64, 3), 128, np.uint8)
        ws.send(obs(1, state, img, tick=300))
        a = recv_bin(ws)
        assert isinstance(a, p.ActionsMessage)
        assert (a.seq, a.tick) == (1, 300)
        assert a.actions.shape == (50, 6)
        bright = 128 / 255
        want = state[None, :] + 0.1 * np.arange(1, 51, dtype=np.float32)[:, None] + bright
        np.testing.assert_allclose(a.actions, want, atol=2 / 255)
        assert a.inference_ms >= 0


@needs_lerobot
def test_t6_1a_act_tren_cpu_qua_bridge(run_bridge: Any, tmp_path: Path) -> None:
    from policy_bridge.lerobot_policy import LeRobotPolicy

    ckpt = build_tiny_act(tmp_path / "act", 48, 64, chunk=30)
    rb = run_bridge(LeRobotPolicy(ckpt, actions_per_chunk=25))
    with connect(rb.url) as ws:
        w = hello(ws)
        spec = w["spec"]
        assert spec["policyType"] == "act"
        assert spec["chunkSize"] == 25
        assert len(spec["actionNames"]) == 6
        rng = np.random.default_rng(0)
        img = rng.integers(0, 256, (48, 64, 3), dtype=np.uint8)
        ws.send(obs(5, rng.normal(0, 20, 6), img, encoding="raw", tick=7))
        a = recv_bin(ws, 60)
        assert isinstance(a, p.ActionsMessage)
        assert a.actions.shape == (25, 6)
        assert a.tick == 7
        assert np.isfinite(a.actions).all()
        print(f"T6.1a ACT tí hon CPU: cụm {a.actions.shape}, suy luận {a.inference_ms:.1f} ms")


def test_loi_hinh_dang_ban_ron_reset_ping(run_bridge: Any) -> None:
    policy = fake(delay_ms=300)
    rb = run_bridge(policy)
    with connect(rb.url) as ws:
        hello(ws)
        img = np.zeros((48, 64, 3), np.uint8)
        ws.send(obs(1, np.zeros(5), img))
        e = p.decode_text(ws.recv(timeout=5))
        assert (e.type, e.body["code"], e.body["seq"]) == ("error", "policy.shape_mismatch", 1)
        ws.send(obs(2, np.zeros(6), np.zeros((40, 64, 3), np.uint8)))
        assert p.decode_text(ws.recv(timeout=5)).body["code"] == "policy.shape_mismatch"
        ws.send(obs(3, np.zeros(6), img))
        ws.send(obs(4, np.zeros(6), img))
        busy = p.decode_text(ws.recv(timeout=5))
        assert (busy.body["code"], busy.body["seq"]) == ("policy.busy", 4)
        ws.send(p.encode_text("ping", seq=11))
        assert p.decode_text(ws.recv(timeout=5)).body == {"type": "pong", "v": 1, "seq": 11}
        first = recv_bin(ws)
        assert isinstance(first, p.ActionsMessage)
        assert first.seq == 3
        before = policy.resets
        ws.send(p.encode_text("reset", seq=12))
        assert p.decode_text(ws.recv(timeout=5)).body == {"type": "reset_ok", "v": 1, "seq": 12}
        assert policy.resets == before + 1


# ---------------------------------------------------------------- T6.6


def test_t6_6_khoa_sai_bi_dong_khong_nhan_du_lieu(run_bridge: Any) -> None:
    rb = run_bridge(fake())
    with connect(rb.url) as ws:
        ws.send(p.hello_key(KEY + "sai"))
        code, got, _ = close_code(ws)
    assert code == p.CLOSE["unauthorized"]
    assert got == []


def test_t6_6_token_het_han_bi_tu_choi(run_bridge: Any) -> None:
    clock = [1_767_225_600_000]
    auth = Authenticator(KEY, now_ms=lambda: clock[0])
    rb = run_bridge(fake(), auth=auth)
    with connect(rb.url) as ws:
        token = hello(ws)["token"]
    with connect(rb.url) as ws:
        ws.send(p.hello_token(token))
        assert p.decode_text(ws.recv(timeout=5)).type == "welcome"
    clock[0] += 8 * 3600 * 1000
    with connect(rb.url) as ws:
        ws.send(p.hello_token(token))
        code, got, _ = close_code(ws)
    assert (code, got) == (p.CLOSE["unauthorized"], [])


def test_t6_6_khong_gui_hello_bi_dong_trong_5_giay(run_bridge: Any) -> None:
    rb = run_bridge(fake(), BridgeLimits())  # thời hạn mặc định của giao thức
    with connect(rb.url) as ws:
        code, got, waited = close_code(ws, timeout=10)
    print(f"T6.6 đóng kết nối im lặng sau {waited:.2f} s")
    assert code == p.CLOSE["auth_timeout"]
    assert got == []
    assert waited <= 5.0


@pytest.mark.parametrize(
    ("first", "want"),
    [
        (b"FBR1\x00\x00\x00\x00", p.CLOSE["unauthorized"]),
        ('{"type":"ping","v":1,"seq":1}', p.CLOSE["unauthorized"]),
        ('{"type":"hello","v":1}', p.CLOSE["unauthorized"]),
        ("không phải json", p.CLOSE["unauthorized"]),
        ('{"type":"hello","v":2,"key":"x"}', p.CLOSE["version_mismatch"]),
        ("x" * (p.HELLO_MAX_BYTES + 1), 1009),
    ],
)
def test_t6_6_thong_diep_dau_sai(run_bridge: Any, first: str | bytes, want: int) -> None:
    rb = run_bridge(fake())
    with connect(rb.url, max_size=None) as ws:
        ws.send(first)
        code, got, _ = close_code(ws)
    assert (code, got) == (want, [])


def test_t6_6_khoa_khong_qua_url_chi_hai_duong_dan(run_bridge: Any) -> None:
    rb = run_bridge(fake())
    for path in [f"/ws?key={KEY}", "/", "/ws/"]:
        with pytest.raises(InvalidStatus) as e:
            connect(f"ws://127.0.0.1:{rb.port}{path}").close()
        assert e.value.response.status_code == 404
    with urllib.request.urlopen(f"http://127.0.0.1:{rb.port}/healthz", timeout=5) as r:
        assert r.read() == b"ok\n"
    with pytest.raises(urllib.error.HTTPError):
        urllib.request.urlopen(f"http://127.0.0.1:{rb.port}/metrics", timeout=5)


def test_t6_6_khoa_va_token_khong_vao_log(run_bridge: Any, caplog: pytest.LogCaptureFixture) -> None:
    caplog.set_level(logging.DEBUG)
    rb = run_bridge(fake())
    with connect(rb.url) as ws:
        token = hello(ws)["token"]
        ws.send(obs(1, np.zeros(6), np.zeros((48, 64, 3), np.uint8)))
        ws.recv(timeout=5)
    with connect(rb.url) as ws:
        ws.send(p.hello_token(token))
        ws.recv(timeout=5)
    with connect(rb.url) as ws:
        ws.send(p.hello_key(KEY + "sai"))
        close_code(ws)
    text = "\n".join(r.getMessage() for r in caplog.records)
    assert "xác thực" in text
    assert KEY not in text
    assert token not in text
    assert token.split(".")[3] not in text


def test_phien_moi_thay_phien_cu(run_bridge: Any) -> None:
    rb = run_bridge(fake())
    with connect(rb.url) as a:
        hello(a)
        with connect(rb.url) as b:
            hello(b)
            code, _, _ = close_code(a)
            assert code == p.CLOSE["replaced"]
            b.send(p.encode_text("ping", seq=1))
            assert p.decode_text(b.recv(timeout=5)).type == "pong"


def test_token_het_han_khi_dang_noi(run_bridge: Any) -> None:
    rb = run_bridge(fake(), auth=Authenticator(KEY, ttl_s=1))
    with connect(rb.url) as ws:
        hello(ws)
        code, _, waited = close_code(ws, timeout=5)
    assert code == p.CLOSE["session_expired"]
    assert waited <= 2.0


def _silent(url: str, n: int) -> list[Connection]:
    conns: list[Connection] = [connect(url) for _ in range(n)]
    time.sleep(0.2)
    return conns


def _hello_ok_within(url: str, limit_s: float) -> float:
    t0 = time.monotonic()
    with connect(url) as ws:
        hello(ws)
    dt = time.monotonic() - t0
    assert dt < limit_s
    return dt


@pytest.mark.parametrize(
    ("limits", "n"),
    [
        (BridgeLimits(fail_delay_s=0.05), 20),  # mặc định: trần theo IP 8, trần tổng 256
        (BridgeLimits(max_pending=16, max_pending_per_ip=None, fail_delay_s=0.05), 40),  # như sau proxy
    ],
    ids=["mac-dinh", "sau-proxy"],
)
def test_ket_noi_im_lang_khong_chan_hello_hop_le(run_bridge: Any, limits: BridgeLimits, n: int) -> None:
    """Kịch bản QC: nhiều kết nối mở rồi im lặng; client có khoá đúng vẫn vào ngay, kết nối im lặng cũ nhất bị đóng."""
    rb = run_bridge(fake(), limits)
    silent = _silent(rb.url, n)
    dt = _hello_ok_within(rb.url, 1.0)
    print(f"hello hợp lệ vào sau {dt * 1000:.0f} ms khi có {n} kết nối im lặng")
    code, got, _ = close_code(silent[0])
    assert (code, got) == (p.CLOSE["overloaded"], [])
    for c in silent:
        c.close()


def test_hello_sai_khoa_hang_loat_khong_chan_hello_hop_le(run_bridge: Any) -> None:
    rb = run_bridge(fake(), BridgeLimits(fail_delay_s=1.0, max_pending_per_ip=None))
    bad = [connect(rb.url) for _ in range(30)]
    for ws in bad:
        ws.send(p.hello_key(KEY + "sai"))
    time.sleep(0.1)
    _hello_ok_within(rb.url, 0.9)  # không phải chờ hết 1 s của các kết nối sai khoá
    for ws in bad:
        assert close_code(ws)[0] == p.CLOSE["unauthorized"]


def test_json_long_sau_sau_xac_thuc(run_bridge: Any, caplog: pytest.LogCaptureFixture) -> None:
    caplog.set_level(logging.INFO)
    rb = run_bridge(fake())
    with connect(rb.url) as ws:
        hello(ws)
        ws.send("[" * 200_000 + "]" * 200_000)
        code, _, _ = close_code(ws)
    assert code == p.CLOSE["protocol_error"]
    assert not [r for r in caplog.records if r.levelno >= logging.ERROR]


def test_bat_tay_hong_khong_ghi_error(run_bridge: Any, caplog: pytest.LogCaptureFixture) -> None:
    import socket

    caplog.set_level(logging.INFO)
    rb = run_bridge(fake())
    s = socket.create_connection(("127.0.0.1", rb.port))
    s.sendall(b"GET /ws HTTP/1.1\r\nHost: x\r\n")  # bắt tay dở dang rồi ngắt
    s.close()
    time.sleep(0.3)
    assert not [r for r in caplog.records if r.levelno >= logging.ERROR and r.name.startswith("websockets")]


class _BadPolicy(FakePolicy):
    def __init__(self, out: npt.NDArray[np.float32]) -> None:
        super().__init__(chunk_size=50, cameras=(CAM,))
        self.out = out

    def infer(self, obs: Any) -> npt.NDArray[np.float32]:
        return self.out


@pytest.mark.parametrize(
    "out",
    [np.zeros((49, 6), np.float32), np.zeros((50, 5), np.float32), np.full((50, 6), np.nan, np.float32)],
    ids=["thieu-buoc", "sai-chieu", "nan"],
)
def test_cum_sai_cua_policy_khong_duoc_gui(run_bridge: Any, out: npt.NDArray[np.float32]) -> None:
    rb = run_bridge(_BadPolicy(out))
    with connect(rb.url) as ws:
        hello(ws)
        ws.send(obs(1, np.zeros(6), np.zeros((48, 64, 3), np.uint8)))
        e = p.decode_text(ws.recv(timeout=5))
    assert (e.type, e.body["code"]) == ("error", "policy.inference_failed")


def test_thong_diep_sau_xac_thuc_sai_loai(run_bridge: Any) -> None:
    rb = run_bridge(fake())
    with connect(rb.url) as ws:
        hello(ws)
        ws.send(json.dumps({"type": "hello", "v": 1, "key": KEY}))
        code, _, _ = close_code(ws)
    assert code == p.CLOSE["protocol_error"]
