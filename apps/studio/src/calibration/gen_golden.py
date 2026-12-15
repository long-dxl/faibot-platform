# SPDX-License-Identifier: Apache-2.0
"""Sinh lại golden.ts: file calibration SO-101 đủ 6 motor do chính LeRobot 0.6.1 ghi ra.

Gọi thẳng `Robot._save_calibration` (draccus.dump, indent=4) của LeRobot với `MotorCalibration`
bên dưới, rồi bọc nội dung file thành hằng TypeScript. Không chạm phần cứng.

Chạy (từ thư mục gốc repo core):
    ~/lerobot-env/bin/python apps/studio/src/calibration/gen_golden.py
    pnpm exec prettier --write apps/studio/src/calibration/golden.ts
"""

from __future__ import annotations

import json
import tempfile
from importlib.metadata import version
from pathlib import Path
from types import SimpleNamespace

from lerobot.motors.motors_bus import MotorCalibration
from lerobot.robots.robot import Robot

LEROBOT_VERSION = "0.6.1"

# Thứ tự và ID khớp như `SOFollower` của LeRobot; số đo lấy từ một lần calibrate tay thật điển hình.
CALIBRATION: dict[str, MotorCalibration] = {
    "shoulder_pan": MotorCalibration(id=1, drive_mode=0, homing_offset=-52, range_min=742, range_max=3361),
    "shoulder_lift": MotorCalibration(id=2, drive_mode=0, homing_offset=1187, range_min=822, range_max=3201),
    "elbow_flex": MotorCalibration(id=3, drive_mode=0, homing_offset=-1043, range_min=866, range_max=3095),
    "wrist_flex": MotorCalibration(id=4, drive_mode=0, homing_offset=1374, range_min=889, range_max=3219),
    "wrist_roll": MotorCalibration(id=5, drive_mode=0, homing_offset=-1508, range_min=0, range_max=4095),
    "gripper": MotorCalibration(id=6, drive_mode=0, homing_offset=-312, range_min=2018, range_max=3466),
}

OUT = Path(__file__).with_name("golden.ts")

HEADER = """// SPDX-License-Identifier: Apache-2.0
// File calibration SO-101 (6 motor) do LeRobot {ver} ghi (`Robot._save_calibration`: draccus.dump
// indent=4). Sinh bằng gen_golden.py cạnh file này với ~/lerobot-env; không sửa tay. Giữ nguyên từng byte.
"""


def lerobot_bytes() -> str:
    """Nội dung file calibration đúng như LeRobot ghi xuống đĩa."""
    with tempfile.TemporaryDirectory() as d:
        fpath = Path(d) / "follower.json"
        fake_robot = SimpleNamespace(calibration=CALIBRATION, calibration_fpath=fpath)
        Robot._save_calibration(fake_robot, fpath)  # type: ignore[arg-type]
        return fpath.read_text(encoding="utf-8")


def to_ts(text: str) -> str:
    lines = text.split("\n")
    parts = [json.dumps(line + "\n", ensure_ascii=False) for line in lines[:-1]]
    parts.append(json.dumps(lines[-1], ensure_ascii=False))
    quoted = ["'" + p[1:-1].replace('\\"', '"').replace("'", "\\'") + "'" for p in parts]
    body = " +\n  ".join(quoted)
    return HEADER.format(ver=LEROBOT_VERSION) + "export const LEROBOT_0_6_1_GOLDEN =\n  " + body + ";\n"


def main() -> None:
    got = version("lerobot")
    if got != LEROBOT_VERSION:
        raise SystemExit(f"cần lerobot {LEROBOT_VERSION}, đang có {got}")
    OUT.write_text(to_ts(lerobot_bytes()), encoding="utf-8")
    print(f"đã ghi {OUT}")


if __name__ == "__main__":
    main()
