# SPDX-License-Identifier: Apache-2.0
"""Bus servo giả và camera giả để chạy plugin không cần phần cứng (như `VirtualStsBus` của core).

Cổng `sim` (hoặc `sim:<tên>`) thay `PortHandler`/`PacketHandler`/`GroupSyncRead`/`GroupSyncWrite` của
`FeetechMotorsBus` bằng một dãy servo trong bộ nhớ, nên mọi đường đọc/ghi, mã hoá dấu, quy đổi độ, calibration vẫn đi
qua code LeRobot 0.6.1 thật. Servo giả: bảng thanh ghi theo byte; `Present_Position = vị trí thật − Homing_Offset`;
torque bật thì `Goal_Position` tới ngay và `Goal_Velocity` thành `Present_Velocity`; ghi EEPROM khi `Lock = 1` bị bỏ
qua (giả định, chưa xác minh trên servo thật). Mọi lần ghi được ghi nhật ký để test kiểm thứ tự và đích.

Camera `faibot_m1_lite_sim`: ảnh RGB tất định theo số khung, cho `lerobot-record` chạy không camera thật.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any

import numpy as np
from lerobot.cameras.camera import Camera
from lerobot.cameras.configs import CameraConfig
from lerobot.motors.feetech.feetech import FeetechMotorsBus
from lerobot.motors.feetech.tables import STS_SMS_SERIES_CONTROL_TABLE

SIM_PREFIX = "sim"
COMM_SUCCESS = 0
COMM_RX_TIMEOUT = -6

_ADDR = {name: addr for name, (addr, _length) in STS_SMS_SERIES_CONTROL_TABLE.items()}
_LEN = {name: length for name, (_addr, length) in STS_SMS_SERIES_CONTROL_TABLE.items()}
# Khối EEPROM của dòng STS (địa chỉ < 40); khối SRAM từ `Torque_Enable` (40).
_EEPROM_END = 40


def is_sim_port(port: str) -> bool:
    return port == SIM_PREFIX or port.startswith(SIM_PREFIX + ":")


def _sm_encode(value: int, sign_bit: int) -> int:
    if value < 0:
        return (-value) | (1 << sign_bit)
    return value


def _sm_decode(raw: int, sign_bit: int) -> int:
    if raw & (1 << sign_bit):
        return -(raw & ((1 << sign_bit) - 1))
    return raw


@dataclass
class SimServo:
    id: int
    model_number: int
    actual: int = 2048  # vị trí thật (bước), chưa trừ offset
    load: int = 0  # Present_Load có dấu
    present: bool = True  # False: servo không trả lời (mất nguồn, đứt dây)
    regs: dict[int, int] = field(default_factory=dict)  # địa chỉ → byte

    def __post_init__(self) -> None:
        self._set(_ADDR["Model_Number"], 2, self.model_number)
        self._set(_ADDR["Firmware_Major_Version"], 1, 3)
        self._set(_ADDR["Firmware_Minor_Version"], 1, 10)
        self._set(_ADDR["Max_Position_Limit"], 2, 4095)
        self._set(_ADDR["Torque_Limit"], 2, 1000)
        self._set(_ADDR["Acceleration"], 1, 0)

    def _set(self, addr: int, length: int, value: int) -> None:
        for i in range(length):
            self.regs[addr + i] = (value >> (8 * i)) & 0xFF

    def _get(self, addr: int, length: int) -> int:
        return sum(self.regs.get(addr + i, 0) << (8 * i) for i in range(length))

    def reg(self, name: str) -> int:
        """Giá trị thanh ghi theo tên (thô, chưa giải mã dấu)."""
        return self._get(_ADDR[name], _LEN[name])

    @property
    def torque(self) -> bool:
        return self.reg("Torque_Enable") == 1

    def read(self, addr: int, length: int) -> int:
        if addr == _ADDR["Present_Position"]:
            offset = _sm_decode(self.reg("Homing_Offset"), 11)
            return _sm_encode(self.actual - offset, 15)
        if addr == _ADDR["Present_Velocity"]:
            vel = _sm_decode(self.reg("Goal_Velocity"), 15) if self.torque and self.reg("Operating_Mode") == 1 else 0
            return _sm_encode(vel, 15)
        if addr == _ADDR["Present_Load"]:
            return _sm_encode(self.load, 10)
        return self._get(addr, length)

    def write(self, addr: int, length: int, value: int) -> bool:
        """Trả `False` khi servo bỏ qua lần ghi (EEPROM khi `Lock = 1`)."""
        if addr < _EEPROM_END and self.reg("Lock") == 1:
            return False
        self._set(addr, length, value)
        if addr == _ADDR["Goal_Position"] and self.torque and self.reg("Operating_Mode") == 0:
            offset = _sm_decode(self.reg("Homing_Offset"), 11)
            self.actual = _sm_decode(value, 15) + offset
        return True


@dataclass
class SimWrite:
    id: int
    name: str
    value: int
    applied: bool


class SimBank:
    """Các servo giả trên một bus và nhật ký ghi."""

    def __init__(self, servos: dict[int, SimServo]) -> None:
        self.servos = servos
        self.writes: list[SimWrite] = []
        self.packets = 0
        # Mọi gói theo ID đích: (loại, ID). Loại: ping, read, write, sync_read, sync_write; quảng bá ghi ID 254.
        self.traffic: list[tuple[str, int]] = []

    def log(self, id_: int, addr: int, value: int, applied: bool) -> None:
        name = next((n for n, a in _ADDR.items() if a == addr), str(addr))
        self.writes.append(SimWrite(id_, name, value, applied))

    def writes_to(self, id_: int) -> list[SimWrite]:
        return [w for w in self.writes if w.id == id_]

    def traffic_to(self, id_: int) -> list[str]:
        """Loại các gói gửi tới `id_` (không tính quảng bá)."""
        return [k for k, i in self.traffic if i == id_]


class _SimPort:
    def __init__(self, port: str) -> None:
        self.port_name = port
        self.is_open = False
        self.is_using = False
        self.baudrate = 1_000_000
        self.opened = 0

    def openPort(self) -> bool:
        self.is_open = True
        self.opened += 1
        return True

    def closePort(self) -> None:
        self.is_open = False

    def clearPort(self) -> None:
        pass

    def setPacketTimeoutMillis(self, _ms: float) -> None:
        pass

    def setPacketTimeout(self, _n: int) -> None:
        pass

    def getBaudRate(self) -> int:
        return self.baudrate

    def setBaudRate(self, b: int) -> bool:
        self.baudrate = b
        return True


class _SimPacket:
    def __init__(self, bank: SimBank) -> None:
        self.bank = bank

    def _servo(self, id_: int) -> SimServo | None:
        s = self.bank.servos.get(id_)
        return s if s is not None and s.present else None

    def getTxRxResult(self, comm: int) -> str:
        return "[TxRxResult] Communication success!" if comm == COMM_SUCCESS else "[TxRxResult] Rx timeout (sim)"

    def getRxPacketError(self, err: int) -> str:
        return f"[RxPacketError] {err}"

    def ping(self, _port: Any, id_: int) -> tuple[int, int, int]:
        self.bank.packets += 1
        self.bank.traffic.append(("ping", id_))
        s = self._servo(id_)
        if s is None:
            return 0, COMM_RX_TIMEOUT, 0
        return s.model_number, COMM_SUCCESS, 0

    def _read(self, id_: int, addr: int, length: int) -> tuple[int, int, int]:
        self.bank.packets += 1
        self.bank.traffic.append(("read", id_))
        s = self._servo(id_)
        if s is None:
            return 0, COMM_RX_TIMEOUT, 0
        return s.read(addr, length), COMM_SUCCESS, 0

    def read1ByteTxRx(self, _port: Any, id_: int, addr: int) -> tuple[int, int, int]:
        return self._read(id_, addr, 1)

    def read2ByteTxRx(self, _port: Any, id_: int, addr: int) -> tuple[int, int, int]:
        return self._read(id_, addr, 2)

    def read4ByteTxRx(self, _port: Any, id_: int, addr: int) -> tuple[int, int, int]:
        return self._read(id_, addr, 4)

    def writeTxRx(self, _port: Any, id_: int, addr: int, length: int, data: list[int]) -> tuple[int, int]:
        self.bank.packets += 1
        self.bank.traffic.append(("write", id_))
        s = self._servo(id_)
        if s is None:
            return COMM_RX_TIMEOUT, 0
        value = sum(b << (8 * i) for i, b in enumerate(data[:length]))
        self.bank.log(id_, addr, value, s.write(addr, length, value))
        return COMM_SUCCESS, 0

    def write1ByteTxOnly(self, _port: Any, id_: int, addr: int, value: int) -> int:
        """Ghi không chờ trả lời; ID 254 là quảng bá tới mọi servo còn nguồn."""
        self.bank.packets += 1
        self.bank.traffic.append(("write", id_))
        targets = list(self.bank.servos.values()) if id_ == 254 else [self.bank.servos.get(id_)]
        for s in targets:
            if s is not None and s.present:
                self.bank.log(s.id, addr, value, s.write(addr, 1, value))
        return COMM_SUCCESS


class _SimSyncRead:
    def __init__(self, bank: SimBank) -> None:
        self.bank = bank
        self.start_address = 0
        self.data_length = 0
        self.ids: list[int] = []
        self.data: dict[int, int] = {}

    def clearParam(self) -> None:
        self.ids = []

    def addParam(self, id_: int) -> bool:
        self.ids.append(id_)
        return True

    def txRxPacket(self) -> int:
        self.bank.packets += 1
        self.bank.traffic.extend(("sync_read", i) for i in self.ids)
        self.data = {}
        for id_ in self.ids:
            s = self.bank.servos.get(id_)
            if s is None or not s.present:
                return COMM_RX_TIMEOUT
            self.data[id_] = s.read(self.start_address, self.data_length)
        return COMM_SUCCESS

    def getData(self, id_: int, _addr: int, _length: int) -> int:
        return self.data[id_]


class _SimSyncWrite:
    def __init__(self, bank: SimBank) -> None:
        self.bank = bank
        self.start_address = 0
        self.data_length = 0
        self.params: dict[int, list[int]] = {}

    def clearParam(self) -> None:
        self.params = {}

    def addParam(self, id_: int, data: list[int]) -> bool:
        self.params[id_] = list(data)
        return True

    def changeParam(self, id_: int, data: list[int]) -> bool:
        self.params[id_] = list(data)
        return True

    def txPacket(self) -> int:
        self.bank.packets += 1
        self.bank.traffic.extend(("sync_write", i) for i in self.params)
        for id_, data in self.params.items():
            s = self.bank.servos.get(id_)
            if s is None or not s.present:
                continue  # sync write không có gói trả lời
            value = sum(b << (8 * i) for i, b in enumerate(data[: self.data_length]))
            self.bank.log(id_, self.start_address, value, s.write(self.start_address, self.data_length, value))
        return COMM_SUCCESS


def attach_sim(bus: FeetechMotorsBus, bank: SimBank | None = None) -> SimBank:
    """Thay lớp vào/ra của `bus` bằng servo giả. Servo giả mang sẵn calibration của bus (như EEPROM đã ghi)."""
    if bank is None:
        bank = SimBank({m.id: SimServo(m.id, int(bus.model_number_table[m.model])) for m in bus.motors.values()})
    for name, cal in (bus.calibration or {}).items():
        s = bank.servos.get(bus.motors[name].id) if name in bus.motors else None
        if s is None:
            continue
        s._set(_ADDR["Homing_Offset"], 2, _sm_encode(cal.homing_offset, 11))
        s._set(_ADDR["Min_Position_Limit"], 2, cal.range_min)
        s._set(_ADDR["Max_Position_Limit"], 2, cal.range_max)
        s.actual = (cal.range_min + cal.range_max) // 2 + cal.homing_offset
    bus.port_handler = _SimPort(bus.port)  # type: ignore[assignment]
    bus.packet_handler = _SimPacket(bank)  # type: ignore[assignment]
    bus.sync_reader = _SimSyncRead(bank)  # type: ignore[assignment]
    bus.sync_writer = _SimSyncWrite(bank)  # type: ignore[assignment]
    bus._comm_success = COMM_SUCCESS
    bus.sim_bank = bank  # type: ignore[attr-defined]
    return bank


def sim_bank(bus: FeetechMotorsBus) -> SimBank:
    bank = getattr(bus, "sim_bank", None)
    if not isinstance(bank, SimBank):
        raise TypeError("bus này không phải bus giả")
    return bank


# ---- Camera giả ----


def sim_frame(width: int, height: int, k: int) -> np.ndarray:
    """Ảnh HWC uint8 của khung thứ `k`."""
    y, x = np.mgrid[0:height, 0:width].astype(np.int64)
    c = np.arange(3, dtype=np.int64)
    v = x[..., None] * 7 + y[..., None] * 13 + c * 61 + ((x * y) >> 3)[..., None] + k * 29
    return (v & 255).astype(np.uint8)


@CameraConfig.register_subclass("faibot_m1_lite_sim")
@dataclass
class FaibotM1LiteSimCameraConfig(CameraConfig):
    """Camera giả; `fps`, `width`, `height` bắt buộc."""


class FaibotM1LiteSimCamera(Camera):
    def __init__(self, config: FaibotM1LiteSimCameraConfig) -> None:
        super().__init__(config)
        self._on = False
        self._k = 0

    @property
    def is_connected(self) -> bool:
        return self._on

    @staticmethod
    def find_cameras() -> list[dict[str, Any]]:
        return []

    def connect(self, warmup: bool = True) -> None:
        self._on = True

    def read(self) -> np.ndarray:
        img = sim_frame(int(self.width or 0), int(self.height or 0), self._k)
        self._k += 1
        return img

    def async_read(self, timeout_ms: float = 200) -> np.ndarray:
        return self.read()

    def read_latest(self, max_age_ms: int = 500) -> np.ndarray:
        return self.read()

    def disconnect(self) -> None:
        self._on = False
