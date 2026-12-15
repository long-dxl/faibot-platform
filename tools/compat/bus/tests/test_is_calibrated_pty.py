# SPDX-License-Identifier: Apache-2.0
"""T1.9e (phía Python): `is_calibrated` của FeetechMotorsBus LeRobot 0.6.1 trên VirtualStsBus qua pty, servo
mang calibration `fixtures/calib-lerobot.json`, với ba file: trùng, lệch, thiếu motor.

Kết quả ghi ở `fixtures/use-calibration.json`; test TS (`packages/hal/test/eeprom.test.ts`) đòi
`useCalibration` nhận đúng các trường hợp Python coi là đã calibrate. `UPDATE_FIXTURES=1` ghi lại file.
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
from lerobot.motors import MotorCalibration
from lerobot.motors.feetech import FeetechMotorsBus

BUS = Path(__file__).resolve().parent.parent
ROOT = BUS.parent.parent.parent
CAL = BUS / "fixtures" / "calib-lerobot.json"
EXPECTED = BUS / "fixtures" / "use-calibration.json"


def _sign_magnitude(v: int, bit: int) -> int:
    return (1 << bit) | -v if v < 0 else v


def _cases(cal: dict[str, Any]) -> list[dict[str, Any]]:
    lifted = json.loads(json.dumps(cal))
    lifted["shoulder_lift"]["homing_offset"] += 1
    ranged = json.loads(json.dumps(cal))
    ranged["gripper"]["range_max"] -= 1
    missing = {k: v for k, v in cal.items() if k != "gripper"}
    return [
        {"name": "trung", "calibration": cal},
        {"name": "lech_homing", "calibration": lifted},
        {"name": "lech_range", "calibration": ranged},
        {"name": "thieu_motor", "calibration": missing},
    ]


def _connect(bus: FeetechMotorsBus) -> None:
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


def test_is_calibrated_cases(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    node = shutil.which("node")
    if node is None:
        pytest.skip("không có node")
    cal = json.loads(CAL.read_text())
    init = {
        "servos": {
            str(m["id"]): {
                "Homing_Offset": _sign_magnitude(m["homing_offset"], 11),
                "Min_Position_Limit": m["range_min"],
                "Max_Position_Limit": m["range_max"],
            }
            for m in cal.values()
        }
    }
    init_file = tmp_path / "init.json"
    init_file.write_text(json.dumps(init))
    proc = subprocess.Popen(
        [
            node,
            str(ROOT / "packages/sim/bin/vbus-serve.ts"),
            "--init",
            str(init_file),
            "--python",
            sys.executable,
        ],
        stdout=subprocess.PIPE,
        text=True,
    )
    results: list[dict[str, Any]] = []
    try:
        assert proc.stdout is not None
        line = proc.stdout.readline().strip()
        assert line.startswith("VBUS_PTY="), line
        port = line.removeprefix("VBUS_PTY=")
        if sys.platform == "darwin":
            monkeypatch.setattr(serial.serialposix.Serial, "_set_special_baudrate", lambda self, b: None)
        from lerobot.robots.so_follower import SOFollower, SOFollowerRobotConfig

        robot = SOFollower(SOFollowerRobotConfig(port=port, id="t19", calibration_dir=tmp_path))
        _connect(robot.bus)
        for case in _cases(cal):
            robot.bus.calibration = {k: MotorCalibration(**v) for k, v in case["calibration"].items()}
            results.append({**case, "is_calibrated": robot.bus.is_calibrated})
        robot.bus.disconnect(disable_torque=False)
    finally:
        proc.terminate()
        proc.wait(timeout=10)
    got = {"servo": cal, "cases": results}
    if os.environ.get("UPDATE_FIXTURES") == "1":
        EXPECTED.write_text(json.dumps(got) + "\n")
    assert got == json.loads(EXPECTED.read_text())
    assert [c["is_calibrated"] for c in results] == [True, False, False, False]
