# SPDX-License-Identifier: Apache-2.0
"""File cấu hình servo `faibot-m1-lite-servos/1`: bản Python của bộ kiểm TS
(`packages/hal/src/plugins/m1-lite/layout.ts`), đọc **cùng file JSON** (`layouts/` là liên kết tới thư mục của HAL).

Fail closed như bản TS: khoá lạ hay thiếu ở mọi cấp, bus rỗng/trùng/sai mẫu/không khai/khai mà không dùng, ID ngoài
0–252 hay trùng trên cùng bus, model lạ, thiếu hay thừa khớp, servo B sai chỗ/khác bus/khác model/dấu sai, ngưỡng cặp
không hữu hạn/không dương/vượt trần. Gom mọi lỗi rồi trả một lần, cùng mã `layout.*` và đường dẫn với bản TS (test
`test_layout.py` chạy cả hai trên cùng ca và so).

Khác biệt JSON giữa Python và JS được bịt để kết quả trùng: Python nhận `NaN`/`Infinity` (JS thì không) nên bị từ
chối khi đọc; `true` không được coi là số 1; `-0` giữ dấu như JS; `$` của regex không khớp trước dấu xuống dòng.
"""

from __future__ import annotations

import json
import math
import re
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Final

from .constants import ARM_JOINT_NAMES, ARM_JOINTS, FEATURES, LIFT_NAME, PAIR_B_SUFFIX, PAIRABLE_JOINTS, WHEELS

LAYOUT_FORMAT: Final = "faibot-m1-lite-servos/1"
LAYOUTS_DIR: Final = Path(__file__).resolve().parent / "layouts"
DEFAULT_LAYOUT: Final = "single"


@dataclass(frozen=True)
class ServoModelInfo:
    model_number: int
    resolution: int
    # `True` khi số lấy từ bảng LeRobot 0.6.1; `False` khi chỉ có nguồn phụ, chưa đọc trên servo thật.
    in_lerobot: bool


# Trùng `M1_LITE_SERVO_MODELS` của TS. `sts3095` (2569): fork lerobot_alohamini `d78dd5c`,
# CHƯA XÁC MINH trên servo thật.
SERVO_MODELS: Final[dict[str, ServoModelInfo]] = {
    "sts3215": ServoModelInfo(777, 4096, True),
    "sts3250": ServoModelInfo(2825, 4096, True),
    "sts3095": ServoModelInfo(2569, 4096, False),
}


@dataclass(frozen=True)
class PairMonitorConfig:
    max_pos_diff_deg: float
    fault_cycles: int
    max_load_diff_ratio: float
    load_floor_permille: float


# Mặc định SDK (3°, 3 chu kỳ, 20 %, 100 ‰) và trần, trùng `M1_LITE_DEFAULT_PAIR_MONITOR`/`M1_LITE_PAIR_MONITOR_MAX`.
_MONITOR_KEYS: Final = ("maxPosDiffDeg", "faultCycles", "maxLoadDiffRatio", "loadFloorPermille")
DEFAULT_PAIR_MONITOR: Final = PairMonitorConfig(3.0, 3, 0.2, 100.0)
PAIR_MONITOR_MAX: Final[dict[str, float]] = {
    "maxPosDiffDeg": 10,
    "faultCycles": 30,
    "maxLoadDiffRatio": 1,
    "loadFloorPermille": 1000,
}
_DEFAULT_MONITOR_JSON: Final[dict[str, float]] = {
    "maxPosDiffDeg": 3,
    "faultCycles": 3,
    "maxLoadDiffRatio": 0.2,
    "loadFloorPermille": 100,
}

SERVO_ID_MAX: Final = 252


@dataclass(frozen=True)
class ServoRef:
    bus: str
    id: int
    model: str


@dataclass(frozen=True)
class PairServoRef(ServoRef):
    sign: int = 1


@dataclass(frozen=True)
class ArmJointServos:
    a: ServoRef
    b: PairServoRef | None = None


@dataclass(frozen=True)
class M1LiteLayout:
    name: str
    hardware_verified: bool
    buses: tuple[str, ...]
    arm: dict[str, ArmJointServos]
    wheels: dict[str, ServoRef]
    lift: ServoRef
    pair_monitor: PairMonitorConfig
    note: str | None = None


@dataclass(frozen=True)
class LayoutIssue:
    code: str
    path: str
    message: str


class M1LiteLayoutError(ValueError):
    """File cấu hình servo sai; `issues` là toàn bộ lỗi tìm được."""

    def __init__(self, issues: list[LayoutIssue], source: str = "") -> None:
        where = f" ({source})" if source else ""
        super().__init__(
            f"File cấu hình servo M1 bản gọn không hợp lệ{where} ({len(issues)} lỗi): "
            + " ".join(f"{i.path or '(gốc)'}: {i.message}" for i in issues)
        )
        self.issues = issues


_BUS_NAME = re.compile(r"[a-z][a-z0-9_]{0,31}")
_TOP_KEYS = ("format", "name", "hardwareVerified", "note", "buses", "arm", "wheels", "lift", "pairMonitor")
_REQUIRED_TOP = ("format", "name", "hardwareVerified", "buses", "arm", "wheels", "lift")
_SERVO_KEYS = ("bus", "id", "model")
_PAIR_KEYS = ("bus", "id", "model", "sign")


def _js(v: Any) -> str:
    """Giống `JSON.stringify` cho thông báo lỗi."""
    try:
        return json.dumps(v, ensure_ascii=False)
    except (TypeError, ValueError):
        return repr(v)


def _is_number(v: Any) -> bool:
    """Số theo nghĩa JS: int/float, không phải bool."""
    return isinstance(v, int | float) and not isinstance(v, bool)


def _is_integer(v: Any) -> bool:
    return _is_number(v) and math.isfinite(v) and float(v).is_integer()


def _is_neg_zero(v: Any) -> bool:
    return isinstance(v, float) and v == 0 and math.copysign(1.0, v) < 0


class _Checker:
    def __init__(self) -> None:
        self.issues: list[LayoutIssue] = []
        self.seen: dict[str, str] = {}
        self.used_buses: set[str] = set()
        self.buses: list[str] = []
        self.buses_known = False

    def add(self, code: str, path: str, message: str) -> None:
        self.issues.append(LayoutIssue(code, path, message))

    def check_keys(self, o: dict[str, Any], path: str, allowed: tuple[str, ...], required: tuple[str, ...]) -> None:
        def at(k: str) -> str:
            return k if path == "" else f"{path}.{k}"

        for k in o:
            if k not in allowed:
                self.add(
                    "layout.unknown_key",
                    at(k),
                    f'Khoá "{at(k)}" không được nhận (chỉ {", ".join(allowed)}); kiểm lại chính tả.',
                )
        for k in required:
            if k not in o:
                self.add("layout.missing_field", at(k), f'Thiếu trường bắt buộc "{at(k)}".')

    def servo(self, v: Any, path: str, pair: bool) -> ServoRef | None:
        if not isinstance(v, dict):
            extra = ", sign" if pair else ""
            self.add("layout.bad_type", path, f'"{path}" phải là object {{bus, id, model{extra}}}.')
            return None
        keys = _PAIR_KEYS if pair else _SERVO_KEYS
        before = len(self.issues)
        self.check_keys(v, path, keys, keys)
        bus, id_, model, sign = v.get("bus"), v.get("id"), v.get("model"), v.get("sign")
        if "bus" in v:
            if not isinstance(bus, str):
                self.add("layout.bad_type", f"{path}.bus", f'"{path}.bus" phải là tên bus (chuỗi).')
            else:
                self.used_buses.add(bus)
                if self.buses_known and bus not in self.buses:
                    self.add(
                        "layout.unknown_bus",
                        f"{path}.bus",
                        f'Servo "{path}" nằm trên bus "{bus}" nhưng bus này không có trong "buses".',
                    )
        if "id" in v:
            if not _is_integer(id_) or id_ < 0 or _is_neg_zero(id_) or id_ > SERVO_ID_MAX:
                self.add(
                    "layout.bad_id",
                    f"{path}.id",
                    f'ID của "{path}" phải là số nguyên từ 0 tới {SERVO_ID_MAX} (có {_js(id_)}).',
                )
            elif isinstance(bus, str):
                key = f"{bus}#{int(id_)}"
                first = self.seen.get(key)
                if first is not None:
                    self.add(
                        "layout.duplicate_id",
                        f"{path}.id",
                        f'ID {int(id_)} trên bus "{bus}" bị trùng: "{first}" và "{path}" cùng dùng.',
                    )
                else:
                    self.seen[key] = path
        if "model" in v and (not isinstance(model, str) or model not in SERVO_MODELS):
            self.add(
                "layout.unknown_model",
                f"{path}.model",
                f'Model {_js(model)} của "{path}" không có trong bảng servo; chỉ nhận {", ".join(SERVO_MODELS)}.',
            )
        if pair and "sign" in v and not (_is_number(sign) and sign in (1, -1)):
            self.add(
                "layout.bad_sign",
                f"{path}.sign",
                f'Dấu servo B "{path}" phải là 1 (cùng chiều A) hoặc -1 (ngược chiều A), có {_js(sign)}.',
            )
        if len(self.issues) != before:
            return None
        if pair:
            return PairServoRef(bus=bus, id=int(id_), model=model, sign=int(sign))
        return ServoRef(bus=bus, id=int(id_), model=model)


def parse_layout(raw: Any) -> tuple[M1LiteLayout | None, list[LayoutIssue]]:
    """Kiểm một file đã đọc (không IO). Trả `(layout, [])` khi hợp lệ, ngược lại `(None, mọi lỗi)`."""
    c = _Checker()
    if not isinstance(raw, dict):
        c.add("layout.not_object", "", "File cấu hình servo phải là một object JSON.")
        return None, c.issues
    c.check_keys(raw, "", _TOP_KEYS, _REQUIRED_TOP)

    if "format" in raw and raw["format"] != LAYOUT_FORMAT:
        c.add(
            "layout.format",
            "format",
            f'Định dạng "{raw["format"]}" không được hỗ trợ; cần "{LAYOUT_FORMAT}".',
        )
    if "name" in raw and (not isinstance(raw["name"], str) or raw["name"] == ""):
        c.add("layout.bad_type", "name", 'Trường "name" phải là chuỗi khác rỗng.')
    if "hardwareVerified" in raw and not isinstance(raw["hardwareVerified"], bool):
        c.add("layout.bad_type", "hardwareVerified", 'Trường "hardwareVerified" phải là true hoặc false.')
    if "note" in raw and not isinstance(raw["note"], str):
        c.add("layout.bad_type", "note", 'Trường "note" phải là chuỗi.')

    raw_buses = raw.get("buses")
    if "buses" in raw:
        if not isinstance(raw_buses, list):
            c.add("layout.bad_type", "buses", 'Trường "buses" phải là danh sách tên bus.')
        elif len(raw_buses) == 0:
            c.add("layout.no_bus", "buses", "Phải khai ít nhất một bus.")
        else:
            for i, b in enumerate(raw_buses):
                if not isinstance(b, str) or _BUS_NAME.fullmatch(b) is None:
                    c.add(
                        "layout.bad_bus_name",
                        f"buses.{i}",
                        f"Tên bus {_js(b)} không hợp lệ: chữ thường, số, gạch dưới, bắt đầu bằng chữ, tối đa 32 ký tự.",
                    )
                elif b in c.buses:
                    c.add("layout.duplicate_bus", f"buses.{i}", f'Bus "{b}" khai hai lần.')
                else:
                    c.buses.append(b)
    c.buses_known = isinstance(raw_buses, list)

    # Tay.
    arm: dict[str, ArmJointServos] = {}
    raw_arm = raw.get("arm")
    if "arm" in raw and not isinstance(raw_arm, dict):
        c.add("layout.bad_type", "arm", 'Trường "arm" phải là object, mỗi khoá là một khớp tay.')
    elif isinstance(raw_arm, dict):
        for j in raw_arm:
            if j not in ARM_JOINTS:
                c.add(
                    "layout.extra_joint",
                    f"arm.{j}",
                    f'Khớp "{j}" không thuộc 12 khớp tay (arm_left_/arm_right_ × {", ".join(ARM_JOINT_NAMES)}).',
                )
        for j in ARM_JOINTS:
            if j not in raw_arm:
                c.add("layout.missing_joint", f"arm.{j}", f'Thiếu khớp "{j}" trong "arm".')
                continue
            e = raw_arm[j]
            path = f"arm.{j}"
            if not isinstance(e, dict):
                c.add("layout.bad_type", path, f'"{path}" phải là object {{a, b?}}.')
                continue
            c.check_keys(e, path, ("a", "b"), ("a",))
            a = c.servo(e["a"], f"{path}.a", False) if "a" in e else None
            b: PairServoRef | None = None
            if "b" in e:
                short = re.sub(r"^arm_(left|right)_", "", j)
                if short not in PAIRABLE_JOINTS:
                    c.add(
                        "layout.pair_not_allowed",
                        f"{path}.b",
                        f'Khớp "{j}" không được ghép đôi; chỉ {", ".join(PAIRABLE_JOINTS)} có servo B.',
                    )
                got = c.servo(e["b"], f"{path}.b", True)
                b = got if isinstance(got, PairServoRef) else None
                if a is not None and b is not None:
                    if a.bus != b.bus:
                        c.add(
                            "layout.pair_bus_mismatch",
                            f"{path}.b.bus",
                            f'Servo B của "{j}" phải cùng bus với servo A ("{a.bus}"), để lệnh và đọc cặp đi '
                            "trong cùng một gói.",
                        )
                    if a.model != b.model:
                        c.add(
                            "layout.pair_model_mismatch",
                            f"{path}.b.model",
                            f'Servo B của "{j}" phải cùng model với servo A ("{a.model}"), để so lệch và chênh '
                            "tải có nghĩa.",
                        )
            if a is not None:
                arm[j] = ArmJointServos(a=a, b=b)

    # Bánh.
    wheels: dict[str, ServoRef] = {}
    raw_wheels = raw.get("wheels")
    if "wheels" in raw and not isinstance(raw_wheels, dict):
        c.add("layout.bad_type", "wheels", f'Trường "wheels" phải là object với {", ".join(WHEELS)}.')
    elif isinstance(raw_wheels, dict):
        for w in raw_wheels:
            if w not in WHEELS:
                c.add("layout.extra_joint", f"wheels.{w}", f'Bánh "{w}" lạ; chỉ nhận {", ".join(WHEELS)}.')
        for w in WHEELS:
            if w not in raw_wheels:
                c.add("layout.missing_joint", f"wheels.{w}", f'Thiếu bánh "{w}" trong "wheels".')
                continue
            s = c.servo(raw_wheels[w], f"wheels.{w}", False)
            if s is not None:
                wheels[w] = s

    lift = c.servo(raw["lift"], "lift", False) if "lift" in raw else None

    for b in c.buses:
        if b not in c.used_buses:
            c.add("layout.unused_bus", "buses", f'Bus "{b}" được khai nhưng không có servo nào trên đó.')

    monitor = dict(_DEFAULT_MONITOR_JSON)
    if "pairMonitor" in raw:
        m = raw["pairMonitor"]
        if not isinstance(m, dict):
            c.add("layout.bad_type", "pairMonitor", 'Trường "pairMonitor" phải là object.')
        else:
            c.check_keys(m, "pairMonitor", _MONITOR_KEYS, ())
            for k in _MONITOR_KEYS:
                if k not in m:
                    continue
                v = m[k]
                mx = PAIR_MONITOR_MAX[k]
                int_only = k == "faultCycles"
                if (
                    not _is_number(v)
                    or not math.isfinite(v)
                    or v <= 0
                    or v > mx
                    or (int_only and not float(v).is_integer())
                ):
                    c.add(
                        "layout.bad_threshold",
                        f"pairMonitor.{k}",
                        f'Ngưỡng "{k}" phải là số {"nguyên " if int_only else ""}hữu hạn, lớn hơn 0 và không quá '
                        f"{mx} (có {_js(v)}).",
                    )
                else:
                    monitor[k] = v

    if c.issues or lift is None:
        return None, c.issues
    note = raw.get("note")
    layout = M1LiteLayout(
        name=raw["name"],
        hardware_verified=raw["hardwareVerified"],
        buses=tuple(c.buses),
        arm=arm,
        wheels=wheels,
        lift=lift,
        pair_monitor=PairMonitorConfig(
            max_pos_diff_deg=float(monitor["maxPosDiffDeg"]),
            fault_cycles=int(monitor["faultCycles"]),
            max_load_diff_ratio=float(monitor["maxLoadDiffRatio"]),
            load_floor_permille=float(monitor["loadFloorPermille"]),
        ),
        note=note if isinstance(note, str) else None,
    )
    return layout, []


def _reject_constant(name: str) -> Any:
    raise ValueError(f"JSON không hợp lệ: {name} không phải số JSON")


def _parse_int(s: str) -> int | float:
    # JS giữ -0 khi đọc "-0"; Python đọc thành 0. Giữ dấu để kiểm ID như bản TS.
    if s.startswith("-") and int(s) == 0:
        return -0.0
    return int(s)


def loads_json(text: str) -> Any:
    """`json.loads` chặt như `JSON.parse`: từ chối NaN, Infinity."""
    return json.loads(text, parse_constant=_reject_constant, parse_int=_parse_int)


def load_layout(raw: Any, source: str = "") -> M1LiteLayout:
    """Như `parse_layout` nhưng ném `M1LiteLayoutError` khi file sai (fail closed)."""
    layout, issues = parse_layout(raw)
    if layout is None:
        raise M1LiteLayoutError(issues, source)
    return layout


def resolve_layout_path(layout: str | Path | None) -> Path:
    """`None`/`"single"`/`"paired"`: file mẫu đi kèm (cùng file của HAL); còn lại là đường dẫn file JSON."""
    name = DEFAULT_LAYOUT if layout is None or layout == "" else str(layout)
    if name in ("single", "paired"):
        return LAYOUTS_DIR / f"{name}.json"
    return Path(name).expanduser()


def read_layout(layout: str | Path | None = None) -> M1LiteLayout:
    """Đọc và kiểm file cấu hình servo; mặc định `single.json` (servo đơn, chốt 23/11/2026)."""
    path = resolve_layout_path(layout)
    try:
        text = path.read_text(encoding="utf-8")
    except OSError as e:
        raise M1LiteLayoutError(
            [LayoutIssue("layout.not_object", "", f"Không đọc được file cấu hình servo: {e}")], str(path)
        ) from e
    try:
        raw = loads_json(text)
    except ValueError as e:
        raise M1LiteLayoutError(
            [LayoutIssue("layout.not_object", "", f"File cấu hình servo không phải JSON hợp lệ: {e}")], str(path)
        ) from e
    return load_layout(raw, str(path))


# ---- Suy ra từ cấu hình ----


@dataclass(frozen=True)
class PhysicalServo:
    name: str
    role: str  # "arm" | "pair_b" | "wheel" | "lift"
    bus: str
    id: int
    model: str
    joint: str | None = None


def physical_servos(layout: M1LiteLayout) -> list[PhysicalServo]:
    """Mọi servo vật lý: 12 khớp tay (B ngay sau A), 3 bánh, lift. Trùng `m1LitePhysicalServos` của TS."""
    out: list[PhysicalServo] = []
    for j in ARM_JOINTS:
        e = layout.arm[j]
        out.append(PhysicalServo(j, "arm", e.a.bus, e.a.id, e.a.model, j))
        if e.b is not None:
            out.append(PhysicalServo(f"{j}{PAIR_B_SUFFIX}", "pair_b", e.b.bus, e.b.id, e.b.model, j))
    for w in WHEELS:
        s = layout.wheels[w]
        out.append(PhysicalServo(w, "wheel", s.bus, s.id, s.model))
    out.append(PhysicalServo(LIFT_NAME, "lift", layout.lift.bus, layout.lift.id, layout.lift.model))
    return out


def bus_ids(layout: M1LiteLayout) -> dict[str, list[int]]:
    """Mọi ID vật lý theo bus, tăng dần (gồm servo B, bánh, lift)."""
    out: dict[str, list[int]] = {b: [] for b in layout.buses}
    for s in physical_servos(layout):
        out[s.bus].append(s.id)
    for ids in out.values():
        ids.sort()
    return out


def calibration_servos(layout: M1LiteLayout) -> list[PhysicalServo]:
    """Servo có mục trong file calibration LeRobot: tay (A, B `<khớp>_b`) và 3 bánh; lift không có."""
    return [s for s in physical_servos(layout) if s.role != "lift"]


@dataclass(frozen=True)
class ServoPair:
    joint: str
    bus: str
    a: str
    b: str
    sign: int


def pairs(layout: M1LiteLayout) -> list[ServoPair]:
    """Các cặp ghép đôi theo thứ tự khớp; tay đơn thì rỗng."""
    out: list[ServoPair] = []
    for j in ARM_JOINTS:
        e = layout.arm[j]
        if e.b is not None:
            out.append(ServoPair(j, e.a.bus, j, f"{j}{PAIR_B_SUFFIX}", e.b.sign))
    return out


def feature_names(_layout: M1LiteLayout | None = None) -> tuple[str, ...]:
    """16 feature, không phụ thuộc cấu hình."""
    return FEATURES


__all__ = [
    "DEFAULT_PAIR_MONITOR",
    "LAYOUTS_DIR",
    "LAYOUT_FORMAT",
    "SERVO_MODELS",
    "ArmJointServos",
    "LayoutIssue",
    "M1LiteLayout",
    "M1LiteLayoutError",
    "PairMonitorConfig",
    "PairServoRef",
    "PhysicalServo",
    "ServoPair",
    "ServoRef",
    "bus_ids",
    "calibration_servos",
    "feature_names",
    "load_layout",
    "loads_json",
    "pairs",
    "parse_layout",
    "physical_servos",
    "read_layout",
    "resolve_layout_path",
]
