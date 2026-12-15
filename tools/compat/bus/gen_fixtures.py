# SPDX-License-Identifier: Apache-2.0
"""Sinh fixture đối chiếu bus Feetech từ LeRobot 0.6.1 đã cài (không cần phần cứng).

Dùng:  $COMPAT_PYTHON tools/compat/bus/gen_fixtures.py
Ghi:   tools/compat/bus/fixtures/sts3215-tables.json  bảng thanh ghi, bảng mã hoá, chỉ-đọc, hằng
       tools/compat/bus/fixtures/signmag.json         byte trên dây của giá trị sign-magnitude
       tools/compat/bus/fixtures/packets.json         gói tin SDK sinh ra cho PING/READ/WRITE
       tools/compat/bus/fixtures/ops.json             byte host gửi cho từng thao tác FeetechMotorsBus
       tools/compat/bus/fixtures/m1lite-calib.json    calibrate faibot_m1_lite (single, paired, sts3250), ML.4
"""

from __future__ import annotations

import importlib
import inspect
import io
import json
import re
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from pathlib import Path
from typing import Any

import lerobot
from lerobot.motors.encoding_utils import decode_sign_magnitude, encode_sign_magnitude
from lerobot.motors.feetech import tables
from scservo_sdk import scservo_def as sdef

OUT = Path(__file__).resolve().parent / "fixtures"
pph = importlib.import_module("scservo_sdk.protocol_packet_handler")
VERSION = getattr(lerobot, "__version__", "unknown")


def read_only_names() -> list[str]:
    src = inspect.getsource(tables)
    block = src[src.index("STS_SMS_SERIES_CONTROL_TABLE = {") :]
    block = block[: block.index("}")]
    return re.findall(r'"([^"]+)":[^\n]*#\s*read-only', block)


def tables_fixture() -> dict[str, Any]:
    ctrl = tables.STS_SMS_SERIES_CONTROL_TABLE
    return {
        "lerobot": VERSION,
        "control_table": [{"name": k, "address": v[0], "size": v[1]} for k, v in ctrl.items()],
        "read_only": read_only_names(),
        "encodings": dict(tables.STS_SMS_SERIES_ENCODINGS_TABLE),
        "model_number": tables.MODEL_NUMBER_TABLE["sts3215"],
        "resolution": tables.MODEL_RESOLUTION["sts3215"],
        "baudrate_table": {str(k): v for k, v in tables.STS_SMS_SERIES_BAUDRATE_TABLE.items()},
        "instructions": {
            "PING": sdef.INST_PING,
            "READ": sdef.INST_READ,
            "WRITE": sdef.INST_WRITE,
            "REG_WRITE": sdef.INST_REG_WRITE,
            "ACTION": sdef.INST_ACTION,
            "SYNC_READ": sdef.INST_SYNC_READ,
            "SYNC_WRITE": sdef.INST_SYNC_WRITE,
        },
        "error_bits": {
            "VOLTAGE": pph.ERRBIT_VOLTAGE,
            "ANGLE": pph.ERRBIT_ANGLE,
            "OVERHEAT": pph.ERRBIT_OVERHEAT,
            "OVERELE": pph.ERRBIT_OVERELE,
            "OVERLOAD": pph.ERRBIT_OVERLOAD,
        },
        "broadcast_id": sdef.BROADCAST_ID,
        "max_id": sdef.MAX_ID,
    }


def signmag_fixture() -> dict[str, Any]:
    cases = []
    for reg in ("Homing_Offset", "Goal_Position", "Present_Position", "Present_Load"):
        bit = tables.STS_SMS_SERIES_ENCODINGS_TABLE[reg]
        top = (1 << bit) - 1
        for value in sorted({0, 1, -1, 1000, -1000, top // 2, -(top // 2), top, -top}):
            enc = encode_sign_magnitude(value, bit)
            cases.append(
                {
                    "register": reg,
                    "sign_bit": bit,
                    "value": value,
                    "encoded": enc,
                    "bytes": [sdef.SCS_LOBYTE(enc), sdef.SCS_HIBYTE(enc)],
                }
            )
    return {"lerobot": VERSION, "cases": cases}


class _CapturePort:
    """Cổng giả chỉ ghi lại byte SDK gửi đi; không có thiết bị trả lời."""

    def __init__(self) -> None:
        self.is_using = False
        self.sent: list[list[int]] = []

    def clearPort(self) -> None:
        pass

    def writePort(self, packet: list[int]) -> int:
        self.sent.append(list(packet))
        return len(packet)


def packets_fixture() -> dict[str, Any]:
    handler = pph.protocol_packet_handler()
    port = _CapturePort()
    out: list[dict[str, Any]] = []

    def tx(name: str, packet: list[int]) -> None:
        port.sent.clear()
        handler.txPacket(port, packet)
        port.is_using = False
        out.append({"name": name, "bytes": port.sent[0]})

    tx("ping id1", [0, 0, 1, 2, sdef.INST_PING, 0])
    tx("read id1 Present_Position", [0, 0, 1, 4, sdef.INST_READ, 56, 2, 0])
    tx("read id6 Model_Number", [0, 0, 6, 4, sdef.INST_READ, 3, 2, 0])
    goal = encode_sign_magnitude(-1234, 15)
    tx(
        "write id3 Goal_Position -1234",
        [
            0,
            0,
            3,
            5,
            sdef.INST_WRITE,
            42,
            sdef.SCS_LOBYTE(goal),
            sdef.SCS_HIBYTE(goal),
            0,
        ],
    )
    tx("write id2 Torque_Enable 1", [0, 0, 2, 4, sdef.INST_WRITE, 40, 1, 0])
    return {"lerobot": VERSION, "packets": out}


class _ResponderPort:
    """Cổng giả có bộ nhớ thanh ghi cho từng ID: trả gói trạng thái như servo để FeetechMotorsBus chạy hết.

    Chỉ dùng để ghi lại byte host gửi đi; dữ liệu trả về không phải đối tượng so sánh.
    """

    def __init__(self, ids: list[int], present: dict[int, int]) -> None:
        self.is_open = True
        self.is_using = False
        self.baudrate = 1_000_000
        self.tx_time_per_byte = 0.01
        self.packet_start_time = 0.0
        self.packet_timeout = 0.0
        self.mem = {i: [0] * 128 for i in ids}
        for i, pos in present.items():
            self.mem[i][3:5] = [sdef.SCS_LOBYTE(777), sdef.SCS_HIBYTE(777)]
            self.mem[i][56:58] = [sdef.SCS_LOBYTE(pos), sdef.SCS_HIBYTE(pos)]
        self.rx: list[int] = []
        self.sent: list[list[int]] = []

    def clearPort(self) -> None:
        pass

    def getBaudRate(self) -> int:
        return self.baudrate

    def setPacketTimeout(self, packet_length: int) -> None:
        pass

    def setPacketTimeoutMillis(self, msec: float) -> None:
        pass

    def isPacketTimeout(self) -> bool:
        return True

    def readPort(self, length: int) -> list[int]:
        out, self.rx = self.rx[:length], self.rx[length:]
        return out

    def _status(self, id_: int, data: list[int]) -> None:
        body = [id_, len(data) + 2, 0, *data]
        self.rx += [0xFF, 0xFF, *body, ~sum(body) & 0xFF]

    def writePort(self, packet: list[int]) -> int:
        self.sent.append(list(packet))
        id_, instr, params = packet[2], packet[4], packet[5:-1]
        if instr == sdef.INST_PING and id_ in self.mem:
            self._status(id_, [])
        elif instr == sdef.INST_READ and id_ in self.mem:
            self._status(id_, self.mem[id_][params[0] : params[0] + params[1]])
        elif instr == sdef.INST_WRITE and id_ in self.mem:
            self.mem[id_][params[0] : params[0] + len(params) - 1] = params[1:]
            self._status(id_, [])
        elif instr == sdef.INST_SYNC_READ:
            addr, n = params[0], params[1]
            for i in params[2:]:
                self._status(i, self.mem[i][addr : addr + n])
        elif instr == sdef.INST_SYNC_WRITE:
            addr, n = params[0], params[1]
            rest = params[2:]
            for k in range(0, len(rest), n + 1):
                self.mem[rest[k]][addr : addr + n] = rest[k + 1 : k + 1 + n]
        return len(packet)


SO101_MOTORS = {
    "shoulder_pan": 1,
    "shoulder_lift": 2,
    "elbow_flex": 3,
    "wrist_flex": 4,
    "wrist_roll": 5,
    "gripper": 6,
}
PRESENT = {1: 2100, 2: 1890, 3: 3000, 4: 1024, 5: 2047, 6: 2600}
CALIBRATION = {
    "shoulder_pan": {"id": 1, "drive_mode": 0, "homing_offset": -53, "range_min": 758, "range_max": 3292},
    "shoulder_lift": {"id": 2, "drive_mode": 0, "homing_offset": 157, "range_min": 612, "range_max": 3401},
    "elbow_flex": {"id": 3, "drive_mode": 0, "homing_offset": -953, "range_min": 871, "range_max": 3098},
    "wrist_flex": {"id": 4, "drive_mode": 0, "homing_offset": 1023, "range_min": 825, "range_max": 3172},
    "wrist_roll": {"id": 5, "drive_mode": 0, "homing_offset": 0, "range_min": 0, "range_max": 4095},
    "gripper": {"id": 6, "drive_mode": 0, "homing_offset": -553, "range_min": 2030, "range_max": 3474},
}


def ops_fixture() -> dict[str, Any]:
    """Byte host gửi đi cho từng thao tác của FeetechMotorsBus 0.6.1 (format faibotic-compat/bus-ops@1)."""
    from lerobot.motors import Motor, MotorCalibration, MotorNormMode
    from lerobot.motors.feetech import FeetechMotorsBus

    motors = {n: Motor(i, "sts3215", MotorNormMode.DEGREES) for n, i in SO101_MOTORS.items()}
    motors["gripper"] = Motor(6, "sts3215", MotorNormMode.RANGE_0_100)
    cal = {n: MotorCalibration(**c) for n, c in CALIBRATION.items()}
    bus = FeetechMotorsBus(port="/nonexistent", motors=motors)
    port = _ResponderPort(list(SO101_MOTORS.values()), PRESENT)
    bus.port_handler = port  # type: ignore[assignment]
    bus.sync_reader.port = port
    bus.sync_writer.port = port
    names = list(SO101_MOTORS)
    ops: list[dict[str, Any]] = []

    def op(name: str, call: dict[str, Any], fn: Callable[[], object]) -> None:
        port.sent.clear()
        result = fn()
        entry: dict[str, Any] = {"name": name, "call": call, "packets": [list(p) for p in port.sent]}
        if result is not None:
            entry["result"] = result
        ops.append(entry)

    op("ping id1", {"fn": "ping", "id": 1}, lambda: bus.ping("shoulder_pan"))
    op(
        "read Present_Position id1",
        {"fn": "read", "reg": "Present_Position", "id": 1},
        lambda: bus.read("Present_Position", "shoulder_pan", normalize=False),
    )
    op(
        "read Homing_Offset id4",
        {"fn": "read", "reg": "Homing_Offset", "id": 4},
        lambda: bus.read("Homing_Offset", "wrist_flex", normalize=False),
    )
    for reg, motor, value in (
        ("Goal_Position", "elbow_flex", -1234),
        ("Goal_Position", "elbow_flex", 4095),
        ("Homing_Offset", "shoulder_lift", -2047),
        ("Homing_Offset", "shoulder_lift", 2047),
        ("Torque_Enable", "gripper", 1),
        ("Lock", "gripper", 0),
        ("Operating_Mode", "wrist_roll", 0),
        ("Min_Position_Limit", "wrist_flex", 825),
        ("Max_Position_Limit", "wrist_flex", 3172),
        ("Return_Delay_Time", "shoulder_pan", 0),
        ("Acceleration", "shoulder_pan", 254),
        ("P_Coefficient", "gripper", 16),
        ("Max_Torque_Limit", "gripper", 500),
        ("Protection_Current", "gripper", 250),
    ):
        op(
            f"write {reg} id{SO101_MOTORS[motor]} {value}",
            {"fn": "write", "reg": reg, "id": SO101_MOTORS[motor], "value": value},
            lambda reg=reg, motor=motor, value=value: bus.write(reg, motor, value, normalize=False),
        )
    op(
        "sync_read Present_Position 1-6",
        {"fn": "syncRead", "reg": "Present_Position", "ids": list(SO101_MOTORS.values())},
        lambda: {
            str(SO101_MOTORS[k]): v
            for k, v in bus.sync_read("Present_Position", names, normalize=False).items()
        },
    )
    op(
        "sync_read Present_Position 2,5",
        {"fn": "syncRead", "reg": "Present_Position", "ids": [2, 5]},
        lambda: {
            str(SO101_MOTORS[k]): v
            for k, v in bus.sync_read(
                "Present_Position", ["shoulder_lift", "wrist_roll"], normalize=False
            ).items()
        },
    )
    goals = {"shoulder_pan": 2048, "shoulder_lift": -15, "elbow_flex": 4095, "wrist_flex": 0,
             "wrist_roll": 1, "gripper": 3000}  # fmt: skip
    op(
        "sync_write Goal_Position 1-6",
        {
            "fn": "syncWrite",
            "reg": "Goal_Position",
            "values": [[SO101_MOTORS[k], v] for k, v in goals.items()],
        },
        lambda: bus.sync_write("Goal_Position", goals, normalize=False),
    )
    op(
        "sync_write Torque_Enable 0",
        {"fn": "syncWrite", "reg": "Torque_Enable", "values": [[i, 0] for i in SO101_MOTORS.values()]},
        lambda: bus.sync_write("Torque_Enable", 0, normalize=False),
    )
    # Thao tác mức tay (HAL so với các thao tác này ở WP-105)
    op("write_calibration", {"fn": "write_calibration", "calibration": CALIBRATION},
       lambda: bus.write_calibration(cal))  # fmt: skip
    op(
        "read_calibration",
        {"fn": "read_calibration"},
        lambda: {k: vars(v) for k, v in bus.read_calibration().items()},
    )
    op("disable_torque", {"fn": "disable_torque"}, lambda: bus.disable_torque())
    op("enable_torque", {"fn": "enable_torque"}, lambda: bus.enable_torque())
    op("reset_calibration", {"fn": "reset_calibration"}, lambda: bus.reset_calibration())
    for i, pos in PRESENT.items():
        port.mem[i][56:58] = [sdef.SCS_LOBYTE(pos), sdef.SCS_HIBYTE(pos)]
    op(
        "set_half_turn_homings",
        {"fn": "set_half_turn_homings", "present": {str(k): v for k, v in PRESENT.items()}},
        lambda: dict(bus.set_half_turn_homings()),
    )
    return {
        "format": "faibotic-compat/bus-ops@1",
        "lerobot_version": VERSION,
        "producer": "lerobot",
        "motors": SO101_MOTORS,
        "ops": ops,
    }


# ---------- faibot_m1_lite: calibrate kiểu LeRobot trên hai bus giả (ML.4) ----------

ROOT = Path(__file__).resolve().parents[3]
M1LITE_LAYOUTS = ROOT / "packages" / "hal" / "src" / "plugins" / "m1-lite" / "layouts"
M1LITE_JOINTS = tuple(
    f"arm_{side}_{j}"
    for side in ("left", "right")
    for j in ("shoulder_pan", "shoulder_lift", "elbow_flex", "wrist_flex", "wrist_roll", "gripper")
)
M1LITE_WHEELS = ("base_left_wheel", "base_back_wheel", "base_right_wheel")
# `sts3095` không có trong LeRobot 0.6.1: vá bảng lúc chạy như gói Python của robot (`tables.py`).
# Số model 2569 và 4096 bước lấy từ fork lerobot_alohamini d78dd5c, CHƯA XÁC MINH trên servo thật.
STS3095 = {"model_number": 2569, "resolution": 4096}
# Thanh ghi calibrate chạm tới; đối chiếu chuỗi ghi và giá trị cuối trên từng servo.
M1LITE_CAL_REGS = ("Operating_Mode", "Homing_Offset", "Min_Position_Limit", "Max_Position_Limit")


@contextmanager
def _sts3095_patched() -> Iterator[None]:
    """Thêm `sts3095` vào bảng module `tables` và thuộc tính lớp `FeetechMotorsBus`; gỡ khi ra."""
    from lerobot.motors.feetech.feetech import FeetechMotorsBus

    if STS3095["model_number"] in tables.MODEL_NUMBER_TABLE.values():
        raise RuntimeError("số model của sts3095 trùng một model của LeRobot")
    entries: dict[str, tuple[str | None, object]] = {
        "MODEL_CONTROL_TABLE": ("model_ctrl_table", tables.STS_SMS_SERIES_CONTROL_TABLE),
        "MODEL_RESOLUTION": ("model_resolution_table", STS3095["resolution"]),
        "MODEL_BAUDRATE_TABLE": ("model_baudrate_table", tables.STS_SMS_SERIES_BAUDRATE_TABLE),
        "MODEL_ENCODING_TABLE": ("model_encoding_table", tables.STS_SMS_SERIES_ENCODINGS_TABLE),
        "MODEL_NUMBER_TABLE": ("model_number_table", STS3095["model_number"]),
        "MODEL_PROTOCOL": (None, 0),
    }
    patched: list[dict[str, object]] = []
    try:
        for table_name, (attr, value) in entries.items():
            targets: list[dict[str, object]] = [getattr(tables, table_name)]
            if attr is not None:
                targets.append(getattr(FeetechMotorsBus, attr))
            for t in targets:
                if "sts3095" in t:
                    raise RuntimeError(f"{table_name} của LeRobot đã có sts3095: kiểm lại bản LeRobot")
                t["sts3095"] = value
                patched.append(t)
        yield
    finally:
        for t in patched:
            t.pop("sts3095", None)


class _M1LitePort(_ResponderPort):
    """Bus giả có vị trí cơ học: Present_Position = (actual - Homing_Offset) mod 4096 (feetech.py 0.6.1)."""

    def __init__(self, models: dict[int, int]) -> None:
        super().__init__(list(models), {})
        self.actual = dict.fromkeys(models, 2048)
        for i, nb in models.items():
            self.put(i, "Model_Number", nb)

    def put(self, id_: int, reg: str, raw: int) -> None:
        addr, size = tables.STS_SMS_SERIES_CONTROL_TABLE[reg]
        self.mem[id_][addr : addr + size] = [(raw >> (8 * b)) & 0xFF for b in range(size)]

    def get(self, id_: int, reg: str) -> int:
        addr, size = tables.STS_SMS_SERIES_CONTROL_TABLE[reg]
        return sum(self.mem[id_][addr + b] << (8 * b) for b in range(size))

    def writePort(self, packet: list[int]) -> int:
        bit = tables.STS_SMS_SERIES_ENCODINGS_TABLE["Homing_Offset"]
        for i in self.mem:
            homing = decode_sign_magnitude(self.get(i, "Homing_Offset"), bit)
            self.put(i, "Present_Position", (self.actual[i] - homing) % 4096)
        return super().writePort(packet)


def _host_writes(sent: list[list[int]]) -> list[tuple[int, int, int]]:
    """(id, địa chỉ, giá trị thô little-endian) của mọi WRITE và SYNC_WRITE host gửi."""
    out: list[tuple[int, int, int]] = []
    for p in sent:
        id_, instr, params = p[2], p[4], p[5:-1]
        if instr == sdef.INST_WRITE:
            out.append((id_, params[0], sum(v << (8 * b) for b, v in enumerate(params[1:]))))
        elif instr == sdef.INST_SYNC_WRITE:
            addr, n, rest = params[0], params[1], params[2:]
            for k in range(0, len(rest), n + 1):
                data = rest[k + 1 : k + 1 + n]
                out.append((rest[k], addr, sum(v << (8 * b) for b, v in enumerate(data))))
    return out


def _m1lite_servos(layout: dict[str, Any]) -> list[dict[str, Any]]:
    """Servo có mục trong file calibration, thứ tự như `m1LiteCalibrationServos` (A, B, rồi bánh)."""
    out: list[dict[str, Any]] = []
    for j in M1LITE_JOINTS:
        e = layout["arm"][j]
        out.append({"name": j, "role": "arm", "joint": j, "sign": 1, **e["a"]})
        if "b" in e:
            b = e["b"]
            out.append({"name": f"{j}_b", "role": "pair_b", "joint": j, "sign": b["sign"],
                        "bus": b["bus"], "id": b["id"], "model": b["model"]})  # fmt: skip
    for w in M1LITE_WHEELS:
        out.append({"name": w, "role": "wheel", "joint": None, "sign": 1, **layout["wheels"][w]})
    return out


def _m1lite_scenario(servos: list[dict[str, Any]]) -> dict[str, Any]:
    """Đầu vào tất định (bước cơ học theo tên servo): trạng thái đầu, tư thế giữa, tư thế ghi biên độ."""

    def clip(v: int) -> int:
        return max(0, min(4095, v))

    init: dict[str, dict[str, int]] = {}
    center: dict[str, int] = {}
    for k, s in enumerate(servos):
        wheel = s["role"] == "wheel"
        init[s["name"]] = {
            "actual": 1500 + 37 * k,
            "Homing_Offset": (k * 173) % 801 - 400,
            "Min_Position_Limit": 10 + k,
            "Max_Position_Limit": 4000 - k,
            "Operating_Mode": 1 if wheel else (3 if k % 3 == 0 else 0),
        }
        center[s["name"]] = 3000 + k if wheel else 1200 + (k * 397) % 1700
    ranges: list[dict[str, int]] = []
    for p in range(6):
        pose: dict[str, int] = {}
        for k, s in enumerate(servos):
            c = center[s["name"]]
            if s["role"] == "wheel":
                pose[s["name"]] = clip(c + 100 * p)
                continue
            d = [0, -(300 + 17 * k), 280 + 23 * k, -(150 + k), 500 + 11 * k, 0][p]
            # Một khớp đi quá nửa vòng: Present_Position gói qua 4095 → 0 như servo thật.
            if p == 5 and s["name"] == "arm_right_wrist_flex":
                d = 2100 if c + 2100 <= 4095 else -2100
            pose[s["name"]] = clip(c + d)
        ranges.append(pose)
    state = {
        s["name"]: center[s["name"]] + (0 if s["role"] == "wheel" else (k * 61) % 400 - 200)
        for k, s in enumerate(servos)
    }
    degrees = [5.5, -7.25, 12.345, -0.05, 19.99, -18.5]
    action: dict[str, float] = {}
    for i, j in enumerate(M1LITE_JOINTS):
        action[f"{j}.pos"] = (37.5 if "left" in j else 62.25) if j.endswith("_gripper") else degrees[i % 6]
    return {"init": init, "center": center, "range": ranges, "state": state, "action": action}


def _m1lite_norm(s: dict[str, Any]) -> str:
    if s["role"] == "wheel":
        return "range_m100_100"
    return "range_0_100" if s["joint"].endswith("_gripper") else "degrees"


M1LITE_USER_GRID = {
    "degrees": [-180.0, -90.5, -20.0, -0.05, 0.0, 0.05, 1 / 3, 12.345, 20.0, 90.5, 180.0],
    "range_0_100": [-5.0, 0.0, 0.1, 100 / 3, 50.0, 99.9, 100.0, 105.0],
    "range_m100_100": [-105.0, -100.0, -33.3, 0.0, 0.05, 50.5, 100.0, 105.0],
}


def m1lite_case(name: str, layout: dict[str, Any]) -> dict[str, Any]:
    """Calibrate bằng LeRobot 0.6.1 như `FaibotM1Lite.calibrate` (hai bus, bánh kiểu LeKiwi) trên bus giả."""
    import draccus
    from lerobot.motors import Motor, MotorCalibration, MotorNormMode
    from lerobot.motors.feetech import FeetechMotorsBus, OperatingMode

    servos = _m1lite_servos(layout)
    sc = _m1lite_scenario(servos)
    modes = {
        "degrees": MotorNormMode.DEGREES,
        "range_0_100": MotorNormMode.RANGE_0_100,
        "range_m100_100": MotorNormMode.RANGE_M100_100,
    }
    by_bus = {b: [s for s in servos if s["bus"] == b] for b in layout["buses"]}
    by_bus = {b: ss for b, ss in by_bus.items() if ss}
    numbers = dict(tables.MODEL_NUMBER_TABLE)
    buses: dict[str, FeetechMotorsBus] = {}
    ports: dict[str, _M1LitePort] = {}
    for b, ss in by_bus.items():
        bus = FeetechMotorsBus(
            port="/nonexistent",
            motors={s["name"]: Motor(s["id"], s["model"], modes[_m1lite_norm(s)]) for s in ss},
        )
        port = _M1LitePort({s["id"]: numbers[s["model"]] for s in ss})
        for s in ss:
            for reg, v in sc["init"][s["name"]].items():
                if reg == "actual":
                    port.actual[s["id"]] = v
                else:
                    bit = tables.STS_SMS_SERIES_ENCODINGS_TABLE.get(reg)
                    port.put(s["id"], reg, encode_sign_magnitude(v, bit) if bit is not None else v)
        bus.port_handler = port  # type: ignore[assignment]
        bus.sync_reader.port = port
        bus.sync_writer.port = port
        buses[b], ports[b] = bus, port

    def place(pose: dict[str, int]) -> None:
        for b, ss in by_bus.items():
            for s in ss:
                ports[b].actual[s["id"]] = pose[s["name"]]

    arm = {b: [s["name"] for s in ss if s["role"] != "wheel"] for b, ss in by_bus.items()}
    wheels = {b: [s["name"] for s in ss if s["role"] == "wheel"] for b, ss in by_bus.items()}
    place({n: v["actual"] for n, v in sc["init"].items()})
    for p in ports.values():
        p.sent.clear()
    # prepare
    for b, bus in buses.items():
        bus.disable_torque()
        for n in arm[b]:
            bus.write("Operating_Mode", n, OperatingMode.POSITION.value)
    # center
    place(sc["center"])
    homing: dict[str, dict[str, int]] = {}
    for b, bus in buses.items():
        homing[b] = dict(bus.set_half_turn_homings(arm[b])) if arm[b] else {}
        homing[b].update(dict.fromkeys(wheels[b], 0))
    # range (wrist_roll và bánh quay đủ vòng: không ghi biên độ)
    ranged = {b: [n for n in arm[b] if not n.removesuffix("_b").endswith("wrist_roll")] for b in buses}
    mins: dict[str, int] = {}
    maxes: dict[str, int] = {}
    for pose in sc["range"]:
        place(pose)
        for b, names in ranged.items():
            if not names:
                continue
            for n, v in buses[b].sync_read("Present_Position", names, normalize=False, num_retry=5).items():
                mins[n] = min(mins.get(n, v), v)
                maxes[n] = max(maxes.get(n, v), v)
    if any(mins[n] == maxes[n] for n in mins):
        raise ValueError("kịch bản có servo min = max")
    # finish
    cal: dict[str, MotorCalibration] = {}
    for b, bus in buses.items():
        for n, m in bus.motors.items():
            lo, hi = (mins[n], maxes[n]) if n in mins else (0, 4095)
            cal[n] = MotorCalibration(
                id=m.id, drive_mode=0, homing_offset=int(homing[b][n]), range_min=int(lo), range_max=int(hi)
            )
        bus.write_calibration({n: c for n, c in cal.items() if n in bus.motors})
    cal = {s["name"]: cal[s["name"]] for s in servos}
    text = io.StringIO()
    with draccus.config_type("json"):
        draccus.dump(cal, text, indent=4)

    addrs = {tables.STS_SMS_SERIES_CONTROL_TABLE[r][0]: r for r in M1LITE_CAL_REGS}
    writes: dict[str, list[list[Any]]] = {s["name"]: [] for s in servos}
    registers: dict[str, dict[str, int]] = {}
    for b, ss in by_bus.items():
        id_name = {s["id"]: s["name"] for s in ss}
        for id_, addr, raw in _host_writes(ports[b].sent):
            if addr in addrs and id_ in id_name:
                writes[id_name[id_]].append([addrs[addr], raw])
        for s in ss:
            registers[s["name"]] = {r: ports[b].get(s["id"], r) for r in M1LITE_CAL_REGS}

    normalize: dict[str, list[list[float]]] = {}
    unnormalize: dict[str, list[list[float]]] = {}
    for b, ss in by_bus.items():
        bus = buses[b]
        for s in ss:
            c = cal[s["name"]]
            mid = (c.range_min + c.range_max) // 2
            lo, hi = c.range_min, c.range_max
            picks = (0, 1, lo - 1, lo, lo + 1, mid, mid + 1, hi - 1, hi, hi + 1, 2047, 4095)
            raws = sorted({max(0, min(4095, v)) for v in picks})
            i = s["id"]
            normalize[s["name"]] = [[r, bus._normalize({i: r})[i]] for r in raws]
            unnormalize[s["name"]] = [
                [u, bus._unnormalize({i: u})[i]] for u in M1LITE_USER_GRID[_m1lite_norm(s)]
            ]

    # Đọc trạng thái và gửi lệnh qua đường công khai của bus (sync_read/sync_write có quy đổi).
    place(sc["state"])
    state: dict[str, float] = {}
    for b, bus in buses.items():
        arm_names = [s["name"] for s in by_bus[b] if s["role"] != "wheel"]
        state.update(bus.sync_read("Present_Position", arm_names))
    goals: dict[str, int] = {}
    goal_addr = tables.STS_SMS_SERIES_CONTROL_TABLE["Goal_Position"][0]
    for b, bus in buses.items():
        targets = {
            s["name"]: s["sign"] * sc["action"][f"{s['joint']}.pos"]
            for s in by_bus[b]
            if s["role"] != "wheel"
        }
        ports[b].sent.clear()
        bus.sync_write("Goal_Position", targets)
        id_name = {s["id"]: s["name"] for s in by_bus[b]}
        for id_, addr, raw in _host_writes(ports[b].sent):
            if addr == goal_addr:
                goals[id_name[id_]] = raw

    return {
        "name": name,
        "layout": layout,
        "scenario": sc,
        "calibration_json": text.getvalue(),
        "writes": writes,
        "registers": registers,
        "normalize": normalize,
        "unnormalize": unnormalize,
        "state": state,
        "goals": goals,
    }


def _layout_sts3250() -> dict[str, Any]:
    """Bản single có `sts3250` (có trong LeRobot 0.6.1) trộn với `sts3095` và `sts3215` trên cùng bus."""
    lay = json.loads((M1LITE_LAYOUTS / "single.json").read_text())
    lay["name"] = "single-sts3250"
    lay["note"] = "Chỉ cho test đối chiếu: single, vài servo đổi sang sts3250 (hai tay, kẹp, một bánh)."
    for j in ("arm_left_shoulder_pan", "arm_right_wrist_flex", "arm_right_gripper"):
        lay["arm"][j]["a"]["model"] = "sts3250"
    lay["wheels"]["base_back_wheel"]["model"] = "sts3250"
    return lay


def m1lite_calib_fixture() -> dict[str, Any]:
    """ML.4: calibrate, giá trị ghi xuống servo, quy đổi độ/% ↔ bước của LeRobot 0.6.1 (`faibot_m1_lite`)."""
    layouts = [
        ("single", json.loads((M1LITE_LAYOUTS / "single.json").read_text())),
        ("paired", json.loads((M1LITE_LAYOUTS / "paired.json").read_text())),
        ("single-sts3250", _layout_sts3250()),
    ]
    with _sts3095_patched():
        cases = [m1lite_case(n, lay) for n, lay in layouts]
    return {
        "format": "faibotic-compat/m1lite-calib@1",
        "lerobot_version": VERSION,
        "producer": "lerobot",
        "sts3095": {**STS3095, "verified": False},
        "cases": cases,
    }


def main() -> None:
    OUT.mkdir(parents=True, exist_ok=True)
    for name, data in (
        ("sts3215-tables.json", tables_fixture()),
        ("signmag.json", signmag_fixture()),
        ("packets.json", packets_fixture()),
        ("ops.json", ops_fixture()),
        ("m1lite-calib.json", m1lite_calib_fixture()),
    ):
        (OUT / name).write_text(json.dumps(data, indent=2, ensure_ascii=False) + "\n")
        print(f"wrote {OUT / name}")


if __name__ == "__main__":
    main()
