# SPDX-License-Identifier: Apache-2.0
"""File calibration JSON và `write_calibration` của LeRobot 0.6.1 (T1.4), theo fixtures/FORMAT.md."""

from __future__ import annotations

import io
import json
from pathlib import Path
from typing import Literal, TypedDict

import draccus
from lerobot.motors import Motor, MotorCalibration, MotorNormMode
from lerobot.motors.feetech import FeetechMotorsBus

from . import LEROBOT_VERSION
from .normalize import FAKE_PORT, CalibrationJson

FORMAT = "faibotic-compat/calibration@1"


class BusMotor(TypedDict):
    id: int
    model: str


class RegisterWrite(TypedDict):
    motor: str
    id: int
    data_name: str
    address: int
    length: int
    value: int
    bytes: list[int]


class CalibrationCase(TypedDict):
    text: str
    calibration: dict[str, CalibrationJson]
    writes: list[RegisterWrite]


class CalibrationFile(TypedDict):
    format: str
    lerobot_version: str
    producer: str
    bus: Literal["feetech"]
    motors: dict[str, BusMotor]
    cases: list[CalibrationCase]


def dump_text(calibration: dict[str, CalibrationJson]) -> str:
    """Chuỗi đúng như `Robot._save_calibration` ghi ra file (draccus kiểu json, indent=4)."""
    cal = {name: MotorCalibration(**c) for name, c in calibration.items()}
    buf = io.StringIO()
    with draccus.config_type("json"):
        draccus.dump(cal, buf, indent=4)
    return buf.getvalue()


def load_text(text: str) -> dict[str, MotorCalibration]:
    """Đọc như `Robot._load_calibration`."""
    with draccus.config_type("json"):
        return draccus.load(dict[str, MotorCalibration], io.StringIO(text))


def capture_writes(
    motors: dict[str, BusMotor], calibration: dict[str, MotorCalibration]
) -> list[RegisterWrite]:
    """Chạy `FeetechMotorsBus.write_calibration` thật, chặn ở `_write` để lấy địa chỉ, cỡ, giá trị."""
    bus = FeetechMotorsBus(
        port=FAKE_PORT,
        motors={n: Motor(m["id"], m["model"], MotorNormMode.DEGREES) for n, m in motors.items()},
    )
    id_to_name = {m["id"]: n for n, m in motors.items()}
    captured: list[RegisterWrite] = []
    table = bus.model_ctrl_table[next(iter(motors.values()))["model"]]
    addr_to_name = {addr: name for name, (addr, _) in table.items()}

    def fake_write(addr: int, length: int, motor_id: int, value: int, **_: object) -> tuple[int, int]:
        captured.append(
            {
                "motor": id_to_name[motor_id],
                "id": motor_id,
                "data_name": addr_to_name[addr],
                "address": addr,
                "length": length,
                "value": value,
                "bytes": bus._split_into_byte_chunks(value, length),
            }
        )
        return 0, 0

    bus._write = fake_write  # type: ignore[method-assign]
    # Không mở cổng: `write` chỉ kiểm `port_handler.is_open` trước khi gọi `_write` đã bị chặn.
    bus.port_handler.is_open = True
    bus.write_calibration(calibration)
    return captured


def make_case(motors: dict[str, BusMotor], calibration: dict[str, CalibrationJson]) -> CalibrationCase:
    """Một ca chiều Python → TS: chuỗi file và lệnh ghi đều do LeRobot sinh."""
    return {
        "text": dump_text(calibration),
        "calibration": calibration,
        "writes": capture_writes(motors, load_text(dump_text(calibration))),
    }


def load(path: Path) -> CalibrationFile:
    """Đọc và kiểm phần đầu của một file ca thử calibration."""
    doc: CalibrationFile = json.loads(path.read_text(encoding="utf-8"))
    if doc["format"] != FORMAT:
        raise ValueError(f"{path}: format {doc['format']!r}, cần {FORMAT!r}")
    if doc["lerobot_version"] != LEROBOT_VERSION:
        raise ValueError(f"{path}: lerobot_version {doc['lerobot_version']!r}")
    return doc


def check_case(motors: dict[str, BusMotor], case: CalibrationCase) -> list[str]:
    """So một ca với LeRobot; trả danh sách chỗ lệch (rỗng là trùng từng byte)."""
    problems: list[str] = []
    loaded = load_text(case["text"])
    expected = {n: MotorCalibration(**c) for n, c in case["calibration"].items()}
    if loaded != expected or list(loaded) != list(expected):
        problems.append(f"draccus.load khác calibration: {loaded} != {expected}")
    if dump_text(case["calibration"]) != case["text"]:
        problems.append("draccus.dump khác chuỗi file")
    writes = capture_writes(motors, loaded)
    if writes != case["writes"]:
        problems.append(f"write_calibration khác: {writes} != {case['writes']}")
    return problems
