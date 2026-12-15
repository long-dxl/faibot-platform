# SPDX-License-Identifier: Apache-2.0
"""Sinh lại fixture chiều Python → TS.

Chạy từ tools/compat: `$COMPAT_PYTHON -m faibotic_compat.gen_fixtures`, rồi `pnpm format`.
"""

from __future__ import annotations

import json
from pathlib import Path

from . import LEROBOT_VERSION
from .calibration import FORMAT as CALIBRATION_FORMAT
from .calibration import BusMotor, CalibrationFile, make_case
from .normalize import CalibrationJson, CaseFile, MotorSpec, generate
from .python_dataset import NAME as PYTHON_DATASET
from .python_dataset import write_python_dataset

FIXTURES = Path(__file__).resolve().parent.parent / "fixtures"

# Trùng packages/lerobot-compat/test/cases.ts (MOTORS, CALIBRATION).
SAMPLE_MOTORS: dict[str, MotorSpec] = {
    "shoulder_pan": {"id": 1, "model": "sts3215", "norm": "degrees"},
    "wrist_roll": {"id": 5, "model": "sts3215", "norm": "degrees"},
    "elbow_flex": {"id": 3, "model": "sts3215", "norm": "range_m100_100"},
    "gripper": {"id": 6, "model": "sts3215", "norm": "range_0_100"},
}
SAMPLE_CALIBRATION: dict[str, CalibrationJson] = {
    "shoulder_pan": {"id": 1, "drive_mode": 0, "homing_offset": -1470, "range_min": 757, "range_max": 3292},
    "wrist_roll": {"id": 5, "drive_mode": 1, "homing_offset": 1234, "range_min": 120, "range_max": 3990},
    "elbow_flex": {"id": 3, "drive_mode": 1, "homing_offset": -15, "range_min": 901, "range_max": 3070},
    "gripper": {"id": 6, "drive_mode": 0, "homing_offset": 1001, "range_min": 1987, "range_max": 3401},
}


def normalize_fixture() -> CaseFile:
    """Fixture quy đổi do LeRobot tính trên calibration mẫu."""
    return generate(SAMPLE_MOTORS, SAMPLE_CALIBRATION)


# Tay SO-101 (trùng packages/lerobot-compat/test/calibration.test.ts).
SO101_MOTORS: dict[str, BusMotor] = {
    name: {"id": i + 1, "model": "sts3215"}
    for i, name in enumerate(
        ["shoulder_pan", "shoulder_lift", "elbow_flex", "wrist_flex", "wrist_roll", "gripper"]
    )
}
# Ca 1: số đo kiểu thật; ca 2: biên của Homing_Offset (±2047), dải đầy đủ, drive_mode 1.
SO101_CALIBRATIONS: list[dict[str, CalibrationJson]] = [
    {
        "shoulder_pan": {
            "id": 1,
            "drive_mode": 0,
            "homing_offset": -1470,
            "range_min": 757,
            "range_max": 3292,
        },
        "shoulder_lift": {
            "id": 2,
            "drive_mode": 0,
            "homing_offset": 1025,
            "range_min": 815,
            "range_max": 3195,
        },
        "elbow_flex": {"id": 3, "drive_mode": 0, "homing_offset": -15, "range_min": 901, "range_max": 3070},
        "wrist_flex": {"id": 4, "drive_mode": 0, "homing_offset": 588, "range_min": 865, "range_max": 3175},
        "wrist_roll": {"id": 5, "drive_mode": 0, "homing_offset": -1906, "range_min": 120, "range_max": 3990},
        "gripper": {"id": 6, "drive_mode": 0, "homing_offset": 1001, "range_min": 1987, "range_max": 3401},
    },
    {
        "gripper": {"id": 6, "drive_mode": 1, "homing_offset": -2047, "range_min": 0, "range_max": 4095},
        "shoulder_pan": {"id": 1, "drive_mode": 1, "homing_offset": 2047, "range_min": 1, "range_max": 4094},
        "wrist_roll": {"id": 5, "drive_mode": 0, "homing_offset": 0, "range_min": 2047, "range_max": 2048},
        "elbow_flex": {"id": 3, "drive_mode": 0, "homing_offset": -1, "range_min": 255, "range_max": 256},
    },
]


def calibration_fixture() -> CalibrationFile:
    """Fixture file calibration + `write_calibration` do LeRobot sinh."""
    return {
        "format": CALIBRATION_FORMAT,
        "lerobot_version": LEROBOT_VERSION,
        "producer": "lerobot",
        "bus": "feetech",
        "motors": SO101_MOTORS,
        "cases": [make_case(SO101_MOTORS, c) for c in SO101_CALIBRATIONS],
    }


def dumps(doc: CaseFile | CalibrationFile) -> str:
    """JSON ổn định; repo chạy thêm prettier nên test so theo dữ liệu, không theo chuỗi."""
    return json.dumps(doc, indent=2, ensure_ascii=False) + "\n"


def main() -> None:
    """Ghi lại mọi fixture vào tools/compat/fixtures/."""
    outputs: dict[str, CaseFile | CalibrationFile] = {
        "normalize_v0_6_1.json": normalize_fixture(),
        "calibration_v0_6_1.json": calibration_fixture(),
    }
    for name, doc in outputs.items():
        path = FIXTURES / name
        path.write_text(dumps(doc), encoding="utf-8")
        print(f"wrote {path}")
    ds = write_python_dataset(FIXTURES / PYTHON_DATASET)
    print(f"wrote {ds}")


if __name__ == "__main__":
    main()
