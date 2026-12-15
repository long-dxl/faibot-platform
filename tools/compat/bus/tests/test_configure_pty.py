# SPDX-License-Identifier: Apache-2.0
"""T1.8 (phía Python): `SOFollower.configure()` và `SOLeader.configure()` của LeRobot 0.6.1 chạy trên
VirtualStsBus qua pty, từ trạng thái đầu `fixtures/configure-init.json`.

Chuỗi lệnh ghi (thanh ghi, ID, giá trị, thứ tự) và ảnh chụp toàn bộ bộ nhớ servo sau cùng (cả bản lưu EEPROM)
phải trùng `fixtures/configure-lerobot.json`. Test TS của HAL (`packages/hal/test/configure.test.ts`) chạy
`configure()` trên bus ảo cùng trạng thái đầu và đòi trùng cùng file, trừ một lệnh soft start đã khai.
`UPDATE_FIXTURES=1` ghi lại file.
"""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
import time
from pathlib import Path
from typing import Any

import pytest
import serial.serialposix
from lerobot.motors.feetech import FeetechMotorsBus

BUS = Path(__file__).resolve().parent.parent
ROOT = BUS.parent.parent.parent
INIT = BUS / "fixtures" / "configure-init.json"
EXPECTED = BUS / "fixtures" / "configure-lerobot.json"

INSTR = {0x03: "WRITE", 0x04: "REG_WRITE", 0x83: "SYNC_WRITE"}


def _allow_pty_baudrate(monkeypatch: pytest.MonkeyPatch) -> None:
    """Như test_vbus_pty: pty của macOS từ chối baud 1.000.000; bỏ bước đặt baud riêng, không đổi byte."""
    if sys.platform == "darwin":
        monkeypatch.setattr(serial.serialposix.Serial, "_set_special_baudrate", lambda self, b: None)


def _packets(data: list[int]) -> list[list[int]]:
    """Tách luồng byte host gửi thành từng gói FF FF ID LEN ..."""
    out, i = [], 0
    while i + 4 <= len(data):
        if data[i] != 0xFF or data[i + 1] != 0xFF:
            i += 1
            continue
        n = data[i + 3]
        out.append(data[i : i + 4 + n])
        i += 4 + n
    return out


def writes_of(wire: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Lệnh ghi theo thứ tự trên dây: mỗi servo một dòng (SYNC_WRITE tách theo ID)."""
    host: list[int] = []
    for w in wire:
        if w["dir"] == "host->bus":
            host.extend(w["bytes"])
    out: list[dict[str, Any]] = []
    for p in _packets(host):
        sid, instr, params = p[2], p[4], p[5:-1]
        if instr in (0x03, 0x04):
            out.append({"inst": INSTR[instr], "id": sid, "addr": params[0], "data": params[1:]})
        elif instr == 0x83:
            addr, size = params[0], params[1]
            for k in range(2, len(params), size + 1):
                data = params[k + 1 : k + 1 + size]
                out.append({"inst": "SYNC_WRITE", "id": params[k], "addr": addr, "data": data})
    return out


def _run(role: str, tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> dict[str, Any]:
    node = shutil.which("node")
    if node is None:
        pytest.skip("không có node")
    log = tmp_path / f"{role}-wire.jsonl"
    dump = tmp_path / f"{role}-dump.json"
    proc = subprocess.Popen(
        [
            node,
            str(ROOT / "packages/sim/bin/vbus-serve.ts"),
            "--init",
            str(INIT),
            "--python",
            sys.executable,
            "--log",
            str(log),
            "--dump",
            str(dump),
        ],
        stdout=subprocess.PIPE,
        text=True,
    )
    try:
        assert proc.stdout is not None
        line = proc.stdout.readline().strip()
        assert line.startswith("VBUS_PTY="), line
        port = line.removeprefix("VBUS_PTY=")
        _allow_pty_baudrate(monkeypatch)
        if role == "follower":
            from lerobot.robots.so_follower import SOFollower, SOFollowerRobotConfig

            dev: Any = SOFollower(SOFollowerRobotConfig(port=port, id="t18", calibration_dir=tmp_path))
        else:
            from lerobot.teleoperators.so_leader import SOLeader, SOLeaderTeleopConfig

            dev = SOLeader(SOLeaderTeleopConfig(port=port, id="t18", calibration_dir=tmp_path))
        _connect(dev.bus)
        dev.configure()
        time.sleep(0.3)  # bus ảo ghi xong nhật ký dây
        dev.bus.disconnect(disable_torque=False)
    finally:
        proc.terminate()
        proc.wait(timeout=10)
    wire = [json.loads(x) for x in log.read_text().splitlines()]
    return {"writes": writes_of(wire), "registers": json.loads(dump.read_text())}


def _connect(bus: FeetechMotorsBus) -> None:
    """Lần trả lời đầu của bus ảo có thể chậm (Node vừa khởi động, máy tải nặng): thử handshake vài lần."""
    deadline = time.monotonic() + 20
    while True:
        try:
            bus.connect()
            return
        except Exception:
            if time.monotonic() > deadline:
                raise
            if bus.port_handler.is_open:
                bus.port_handler.closePort()
            time.sleep(0.5)


def test_lerobot_configure_on_vbus(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    got = {role: _run(role, tmp_path, monkeypatch) for role in ("follower", "leader")}
    if os.environ.get("UPDATE_FIXTURES") == "1":
        EXPECTED.write_text(json.dumps(got) + "\n")
    expected = json.loads(EXPECTED.read_text())
    assert got["follower"]["writes"] == expected["follower"]["writes"]
    assert got["leader"]["writes"] == expected["leader"]["writes"]
    assert got["follower"]["registers"] == expected["follower"]["registers"]
    assert got["leader"]["registers"] == expected["leader"]["registers"]
    # follower bật lại torque và Lock; leader để tắt torque
    for sid, snap in got["follower"]["registers"].items():
        assert snap["mem"][40] == 1, sid
        assert snap["mem"][55] == 1, sid
    for sid, snap in got["leader"]["registers"].items():
        assert snap["mem"][40] == 0, sid
