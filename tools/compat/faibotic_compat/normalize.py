# SPDX-License-Identifier: Apache-2.0
"""Chạy `_normalize`/`_unnormalize` thật của LeRobot trên ca thử theo fixtures/FORMAT.md."""

from __future__ import annotations

import json
import math
from pathlib import Path
from typing import Any, Literal, TypedDict

from lerobot.motors import Motor, MotorCalibration, MotorNormMode
from lerobot.motors.feetech import FeetechMotorsBus

from . import LEROBOT_VERSION

FORMAT = "faibotic-compat/normalize@1"
# Cổng không tồn tại: FeetechMotorsBus không mở cổng lúc khởi tạo, `_normalize` không chạm cổng.
FAKE_PORT = "/dev/faibotic-compat-no-port"


class MotorSpec(TypedDict):
    id: int
    model: str
    norm: Literal["degrees", "range_m100_100", "range_0_100"]


class CalibrationJson(TypedDict):
    id: int
    drive_mode: int
    homing_offset: int
    range_min: int
    range_max: int


class Case(TypedDict):
    op: Literal["normalize", "unnormalize"]
    motor: str
    input: float
    output: float


class CaseFile(TypedDict):
    format: str
    lerobot_version: str
    producer: str
    bus: Literal["feetech"]
    motors: dict[str, MotorSpec]
    calibration: dict[str, CalibrationJson]
    cases: list[Case]


def make_bus(motors: dict[str, MotorSpec], calibration: dict[str, CalibrationJson]) -> FeetechMotorsBus:
    """Tạo bus Feetech của LeRobot với calibration cho trước, không mở cổng."""
    return FeetechMotorsBus(
        port=FAKE_PORT,
        motors={name: Motor(m["id"], m["model"], MotorNormMode(m["norm"])) for name, m in motors.items()},
        calibration={name: MotorCalibration(**c) for name, c in calibration.items()},
    )


def run_case(bus: FeetechMotorsBus, motor_id: int, op: str, value: float) -> float:
    """Một giá trị qua đúng hàm của LeRobot."""
    if op == "normalize":
        return bus._normalize({motor_id: int(value)})[motor_id]
    if op == "unnormalize":
        return bus._unnormalize({motor_id: value})[motor_id]
    raise ValueError(f"op lạ: {op}")


def load(path: Path) -> CaseFile:
    """Đọc và kiểm phần đầu của một file ca thử."""
    doc: CaseFile = json.loads(path.read_text(encoding="utf-8"))
    if doc["format"] != FORMAT:
        raise ValueError(f"{path}: format {doc['format']!r}, cần {FORMAT!r}")
    if doc["lerobot_version"] != LEROBOT_VERSION:
        raise ValueError(f"{path}: lerobot_version {doc['lerobot_version']!r}")
    return doc


def compare(doc: CaseFile) -> dict[str, Any]:
    """So `output` trong file với kết quả LeRobot; trả số ca, số ca khác từng bit, lệch lớn nhất."""
    bus = make_bus(doc["motors"], doc["calibration"])
    exact = 0
    max_abs = 0.0
    worst: Case | None = None
    for case in doc["cases"]:
        motor_id = doc["motors"][case["motor"]]["id"]
        expected = run_case(bus, motor_id, case["op"], case["input"])
        diff = abs(float(expected) - float(case["output"]))
        if expected == case["output"]:
            exact += 1
        if diff > max_abs or math.isnan(diff):
            max_abs, worst = diff, case
    return {"cases": len(doc["cases"]), "exact": exact, "max_abs": max_abs, "worst": worst}


def generate(motors: dict[str, MotorSpec], calibration: dict[str, CalibrationJson]) -> CaseFile:
    """Sinh fixture chiều Python → TS: đầu vào tất định, đầu ra do LeRobot tính."""
    bus = make_bus(motors, calibration)
    cases: list[Case] = []
    for name, spec in motors.items():
        cal = calibration[name]
        lo, hi = cal["range_min"], cal["range_max"]
        # Thô: biên, quanh biên, giữa, ngoài biên, và bước 41 trên toàn dải 0..4095.
        raws = sorted({0, 4095, lo - 1, lo, lo + 1, hi - 1, hi, hi + 1, (lo + hi) // 2, *range(0, 4096, 41)})
        for raw in raws:
            cases.append(
                {
                    "op": "normalize",
                    "motor": name,
                    "input": raw,
                    "output": run_case(bus, spec["id"], "normalize", raw),
                }
            )
        users = (
            [x / 4 for x in range(-800, 801, 16)]
            if spec["norm"] == "degrees"
            else [x / 8 for x in range(-1000, 1001, 20)]
        )
        for v in users:
            cases.append(
                {
                    "op": "unnormalize",
                    "motor": name,
                    "input": v,
                    "output": run_case(bus, spec["id"], "unnormalize", v),
                }
            )
    return {
        "format": FORMAT,
        "lerobot_version": LEROBOT_VERSION,
        "producer": "lerobot",
        "bus": "feetech",
        "motors": motors,
        "calibration": calibration,
        "cases": cases,
    }
