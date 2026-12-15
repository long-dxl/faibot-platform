# SPDX-License-Identifier: Apache-2.0
"""T1.3: FeetechMotorsBus LeRobot 0.6.1 (qua SOFollower) chạy calibrate, đọc, ghi trên VirtualStsBus qua pty.

Bus ảo chạy bằng `node packages/sim/bin/vbus-serve.ts` với kịch bản `fixtures/calib-scenario.json`.
Calibration Python tạo ra phải trùng `fixtures/calib-lerobot.json`; test TS của HAL (T1.7) chạy cùng kịch
bản trên bus ảo và đòi trùng cùng file đó.
"""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
import time
from collections.abc import Iterator
from pathlib import Path

import pytest
import serial.serialposix

BUS = Path(__file__).resolve().parent.parent
ROOT = BUS.parent.parent.parent
SCENARIO = BUS / "fixtures" / "calib-scenario.json"
EXPECTED = BUS / "fixtures" / "calib-lerobot.json"


@pytest.fixture
def vbus_port(tmp_path: Path) -> Iterator[tuple[str, Path]]:
    node = shutil.which("node")
    if node is None:
        pytest.skip("không có node")
    log = tmp_path / "wire.jsonl"
    proc = subprocess.Popen(
        [
            node,
            str(ROOT / "packages/sim/bin/vbus-serve.ts"),
            "--scenario",
            str(SCENARIO),
            "--python",
            sys.executable,
            "--log",
            str(log),
        ],
        stdout=subprocess.PIPE,
        text=True,
    )
    try:
        assert proc.stdout is not None
        line = proc.stdout.readline().strip()
        assert line.startswith("VBUS_PTY="), line
        port = line.removeprefix("VBUS_PTY=")
        _warm_up(port)
        yield port, log
    finally:
        proc.terminate()
        proc.wait(timeout=10)


def _warm_up(port: str) -> None:
    """Lần trả lời đầu của bus ảo chậm (Node vừa khởi động, máy tải nặng). Ping tới khi bus trả lời ổn định
    rồi mới để LeRobot chạy, để handshake không trượt vì lý do ngoài giao thức."""
    import scservo_sdk as scs

    with pytest.MonkeyPatch.context() as mp:
        _allow_pty_baudrate(mp)
        ph = scs.PortHandler(port)
        ph.openPort()
        pk = scs.PacketHandler(0)
        ok = 0
        deadline = time.monotonic() + 20
        while ok < 6 and time.monotonic() < deadline:
            ph.setPacketTimeoutMillis(200)
            try:
                ok = ok + 1 if pk.ping(ph, 1)[1] == scs.COMM_SUCCESS else 0
            except IndexError:  # SDK đọc Model_Number hỏng khi trả lời lỡ hạn
                ok = 0
        ph.closePort()
        assert ok >= 6, "bus ảo không trả lời ổn định"


def _allow_pty_baudrate(monkeypatch: pytest.MonkeyPatch) -> None:
    """pty của macOS từ chối ioctl IOSSIOSPEED (baud 1.000.000 không chuẩn). Bỏ qua bước đặt baud riêng;
    không đổi byte nào trên dây. Linux đặt 1.000.000 bằng termios chuẩn nên không cần."""
    if sys.platform == "darwin":
        monkeypatch.setattr(serial.serialposix.Serial, "_set_special_baudrate", lambda self, b: None)


def test_lerobot_calibrates_on_vbus(
    vbus_port: tuple[str, Path], tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from lerobot.motors import motors_bus
    from lerobot.robots.so_follower import SOFollower, SOFollowerRobotConfig

    _allow_pty_baudrate(monkeypatch)
    port, log = vbus_port
    scenario = json.loads(SCENARIO.read_text())
    loops = len(scenario["path"]) + 2
    presses = iter(range(loops))
    monkeypatch.setattr(motors_bus, "enter_pressed", lambda: next(presses, loops) >= loops - 1)
    monkeypatch.setattr(motors_bus, "move_cursor_up", lambda n: None)
    monkeypatch.setattr("builtins.input", lambda prompt="": "")
    monkeypatch.setattr("builtins.print", lambda *a, **k: None)

    robot = SOFollower(SOFollowerRobotConfig(port=port, id="vbus", calibration_dir=tmp_path))
    robot.bus.connect()  # handshake: ping từng ID, đọc model, firmware
    assert not robot.is_calibrated
    robot.calibrate()
    robot.configure()

    saved = json.loads((tmp_path / "vbus.json").read_text())
    if os.environ.get("UPDATE_FIXTURES") == "1":
        EXPECTED.write_text(json.dumps(saved, indent=2) + "\n")
    assert saved == json.loads(EXPECTED.read_text())
    assert robot.is_calibrated  # read_calibration từ bus ảo trùng file

    # đọc/ghi sau calibrate: sync_write goal (độ), bật torque, servo ảo tiến tới goal
    obs = robot.get_observation()
    assert set(obs) == {f"{m}.pos" for m in robot.bus.motors}
    robot.bus.enable_torque()
    robot.send_action({"shoulder_pan.pos": 10.0, "gripper.pos": 50.0})
    time.sleep(0.6)
    obs = robot.get_observation()
    assert abs(obs["shoulder_pan.pos"] - 10.0) < 0.5
    assert abs(obs["gripper.pos"] - 50.0) < 0.5
    robot.disconnect()

    wire = [json.loads(x) for x in log.read_text().splitlines()]
    assert any(w["dir"] == "host->bus" and w["bytes"][4] == 0x82 for w in wire)
    assert any(w["dir"] == "host->bus" and w["bytes"][4] == 0x83 for w in wire)
