# SPDX-License-Identifier: Apache-2.0
"""Robot `faibot_m1_lite` cho LeRobot 0.6.1: 2 tay 5+1, đế 3 bánh omni, lift, 3 camera (docs/M1-LITE-lerobot.md).

Hai chế độ (mục 1.3), chọn bằng `mode`:
- `di_dong`: 16 chiều, `robot_type = faibot_m1_lite`.
- `tram_ban`: 12 chiều tay, 3 camera, `robot_type = faibot_m1_lite_tram_ban`. Không có bánh, lift trên bus của robot:
  không đọc, không ghi, không đồng bộ tới ID của chúng; gói duy nhất tới các ID đó là ping dò lúc kết nối.
- Lúc kết nối, trước handshake, plugin ping ID bánh và lift trong file cấu hình servo: chọn `di_dong` mà không thấy
  bánh/lift, hoặc `tram_ban` mà thấy, thì ném `M1LiteConfigMismatchError` (`hal.config_mismatch`) kèm gợi ý chế độ
  đúng và đóng cổng; không tự đổi chế độ (đổi âm thầm làm sai dataset).
- Cùng một file calibration tay cho hai chế độ (`calibration_dir` theo type `faibot_m1_lite`, không theo chế độ);
  calibrate lại ở trạm bàn giữ nguyên mục bánh đã có trong file.

An toàn mặc định giống core:
- `M1_LITE_HARDWARE_READY = False`: `connect()` lên cổng serial thật bị từ chối trước khi mở cổng; bus giả chạy.
- Đế khoá (lệnh đế ép 0, bánh không bật torque) khi cấu hình thiếu hình học, trần theo độ cao lift, `Acceleration`
  hay `Torque_Limit` của bánh.
- Lift khoá khi chưa về gốc. Bản này chưa có về gốc (chờ câu R-1: công tắc, khoá cơ khí), nên lift không nằm trên bus:
  không đọc, không ghi, không bật torque (chỉ ping dò lúc kết nối); `lift_axis.height_mm` đọc và ghi là 0.0.
- `send_action` không phân biệt teleop với policy: đế và lift trong action bị bỏ trừ khi bật
  `allow_base_lift_from_action` (chỉ dùng khi lái bằng teleop).
- Ghép đôi: A và B nhận cùng goal theo dấu; lệch vị trí hay chênh tải vượt ngưỡng `faultCycles` lần liên tiếp thì tắt
  torque cả cặp và báo `hal.pair_mismatch`.
"""

from __future__ import annotations

import logging
import math
import time
from functools import cached_property
from typing import Any

from lerobot.cameras import make_cameras_from_configs
from lerobot.lerobot_types import RobotAction, RobotObservation
from lerobot.motors import Motor, MotorCalibration, MotorNormMode
from lerobot.motors.feetech import FeetechMotorsBus, OperatingMode
from lerobot.robots.robot import Robot
from lerobot.robots.utils import ensure_safe_goal_position
from lerobot.utils.decorators import check_if_already_connected, check_if_not_connected
from lerobot.utils.utils import enter_pressed

from . import constants, link
from .base import clamp_base, select_caps
from .config_faibot_m1_lite import FaibotM1LiteConfig
from .constants import (
    ARM_JOINTS,
    BASE_KEYS,
    CAMERAS,
    FULL_TURN_JOINT,
    LIFT_KEY,
    MODE_DI_DONG,
    MODE_TRAM_BAN,
    ROBOT_TYPE,
    WHEELS,
    features_for,
    robot_type_for,
)
from .kinematics import BaseGeometry, body_to_wheel_raw, wheel_raw_to_body
from .layout import PhysicalServo, calibration_servos, pairs, physical_servos
from .sim import SimBank, SimServo, attach_sim, is_sim_port
from .tables import patch_sts3095

logger = logging.getLogger(__name__)

# Torque_Enable qua gói quảng bá (ID 254) cho dừng khẩn.
_BROADCAST_ID = 254


class M1LiteHardwareLockedError(PermissionError):
    """Kết nối phần cứng thật khi `M1_LITE_HARDWARE_READY` tắt."""


class M1LitePairFaultError(RuntimeError):
    """`hal.pair_mismatch`: cặp servo ghép đôi lệch vị trí hoặc chênh tải; torque cả cặp đã tắt."""

    code = "hal.pair_mismatch"


class M1LiteConfigMismatchError(RuntimeError):
    """`hal.config_mismatch`: phần cứng dò được trên bus không khớp chế độ đã chọn. Cổng đã đóng, chưa ghi gì."""

    code = "hal.config_mismatch"

    def __init__(
        self, message: str, mode: str, suggested_mode: str | None, found: list[str], missing: list[str]
    ) -> None:
        super().__init__(message)
        self.mode = mode
        # Chế độ gợi ý; `None` khi chỉ thấy một phần (thiếu dây/nguồn hơn là nhầm chế độ).
        self.suggested_mode = suggested_mode
        self.found = found
        self.missing = missing


# Số lần ping lại mỗi ID khi dò bánh/lift (một gói rơi không được thành "không có servo").
_PROBE_RETRY = 2


class FaibotM1Lite(Robot):
    config_class = FaibotM1LiteConfig
    # Tên lớp (type đăng ký, thư mục calibration). Đối tượng đặt lại `name` theo chế độ trong `__init__`.
    name = ROBOT_TYPE

    def __init__(self, config: FaibotM1LiteConfig) -> None:
        patch_sts3095()
        super().__init__(config)
        self.config = config
        self.mode = config.mode
        # `lerobot-record` ghi `robot.name` vào `robot_type` của dataset, `sanity_check_dataset_robot_compatibility`
        # so `robot.robot_type`. Đặt sau `super().__init__` để `calibration_dir` vẫn theo type `faibot_m1_lite`
        # (cùng calibration tay cho hai chế độ, mục 1.3 điều 3).
        self.name = robot_type_for(self.mode)
        self.robot_type = self.name
        self.features = features_for(self.mode)
        self.layout = config.servo_layout
        roles = ("arm", "pair_b") if self.mode == MODE_TRAM_BAN else ("arm", "pair_b", "wheel")
        self._servos = [s for s in physical_servos(self.layout) if s.role in roles]
        # Servo dò lúc kết nối để kiểm chế độ: 3 bánh và lift theo file cấu hình servo.
        self._probe_servos = [s for s in physical_servos(self.layout) if s.role in ("wheel", "lift")]
        self._pairs = pairs(self.layout)
        self.buses: dict[str, FeetechMotorsBus] = {}
        self._sim: dict[str, bool] = {}
        for bus_name in self.layout.buses:
            motors: dict[str, Motor] = {}
            for s in self._servos:
                if s.bus != bus_name:
                    continue
                if s.role == "wheel":
                    norm = MotorNormMode.RANGE_M100_100
                elif s.joint is not None and s.joint.endswith("_gripper"):
                    norm = MotorNormMode.RANGE_0_100
                else:
                    norm = MotorNormMode.DEGREES
                motors[s.name] = Motor(s.id, s.model, norm)
            if not motors:
                continue  # bus chỉ có lift: chưa dùng tới khi lift chưa về gốc
            port = config.ports[bus_name]
            bus = FeetechMotorsBus(
                port=port,
                motors=motors,
                calibration={n: c for n, c in self.calibration.items() if n in motors},
            )
            self._sim[bus_name] = is_sim_port(port)
            if self._sim[bus_name]:
                # Servo giả theo phần cứng của chế độ: di động có mọi servo vật lý trên bus, kể cả lift (để thấy gói
                # quảng bá tới được lift); trạm bàn chỉ có tay. Test thêm/bớt servo trong bank để giả lệch chế độ.
                hw_roles = ("arm", "pair_b") if self.mode == MODE_TRAM_BAN else ("arm", "pair_b", "wheel", "lift")
                bank = SimBank(
                    {
                        s.id: SimServo(s.id, int(bus.model_number_table[s.model]))
                        for s in physical_servos(self.layout)
                        if s.bus == bus_name and s.role in hw_roles
                    }
                )
                attach_sim(bus, bank)
            self.buses[bus_name] = bus
        self.cameras = make_cameras_from_configs(config.cameras)

        self.base_lock_reasons = config.base_lock_reasons
        self.base_unlocked = not self.base_lock_reasons
        self._geometry = (
            BaseGeometry(config.base_wheel_radius_m, config.base_radius_m, config.base_max_wheel_raw)
            if config.base_wheel_radius_m is not None
            and config.base_radius_m is not None
            and config.base_max_wheel_raw is not None
            else None
        )
        self.lift_homed = False
        self.lift_hold_mm = 0.0
        self.hold: dict[str, float] = {}
        self._present: dict[str, float] = {}
        self._base_prev = (0.0, 0.0, 0.0)
        self._base_t: float | None = None
        self._wheels_torque = False
        self._pair_count = {p.joint: 0 for p in self._pairs}
        self.fault: M1LitePairFaultError | None = None
        self._session = 0
        if self.base_lock_reasons:
            logger.warning("Đế khoá: %s", "; ".join(self.base_lock_reasons))

    # ---- feature ----

    @cached_property
    def observation_features(self) -> dict[str, type | tuple]:
        ft: dict[str, type | tuple] = dict.fromkeys(self.features, float)
        for cam in CAMERAS:
            cfg = self.config.cameras[cam]
            ft[cam] = (cfg.height, cfg.width, 3)
        return ft

    @cached_property
    def action_features(self) -> dict[str, type]:
        return dict.fromkeys(self.features, float)

    # ---- motor theo vai trò ----

    def _names(self, bus: str, *roles: str) -> list[str]:
        return [s.name for s in self._servos if s.bus == bus and s.role in roles]

    def _bus_of(self, name: str) -> str:
        return next(s.bus for s in self._servos if s.name == name)

    @property
    def is_connected(self) -> bool:
        return all(b.is_connected for b in self.buses.values()) and all(c.is_connected for c in self.cameras.values())

    @property
    def is_calibrated(self) -> bool:
        return all(b.is_calibrated for b in self.buses.values())

    def _check_hardware_gate(self) -> None:
        real = [n for n, sim in self._sim.items() if not sim]
        if real and not constants.M1_LITE_HARDWARE_READY:
            raise M1LiteHardwareLockedError(
                f"faibot_m1_lite: chưa được phép chạy phần cứng thật (M1_LITE_HARDWARE_READY = False); bus "
                f"{real} trỏ tới cổng thật. Dùng ports=sim để chạy bus giả."
            )

    @check_if_already_connected
    def connect(self, calibrate: bool = True) -> None:
        # Cổng phần cứng: kiểm trước khi mở bất kỳ cổng nào.
        self._check_hardware_gate()
        for bus in self.buses.values():
            bus.connect(handshake=False)
        try:
            self._check_mode()
            for bus in self.buses.values():
                bus._handshake()
        except Exception:
            for bus in self.buses.values():
                if bus.is_connected:
                    bus.disconnect(disable_torque=False)
            raise
        if not self.calibration and self._sim and all(self._sim.values()):
            # Toàn bus giả, chưa có file: dùng calibration giả trong bộ nhớ (không lưu file) để chạy không phần cứng.
            logger.info("Bus giả, chưa có file calibration: dùng calibration giả, không lưu.")
            self.calibration = self._sim_calibration()
            for bus in self.buses.values():
                bus.write_calibration({n: c for n, c in self.calibration.items() if n in bus.motors})
        if not self.is_calibrated and calibrate:
            logger.info("Calibration trên servo khác file, hoặc chưa có file calibration")
            self.calibrate()
        for cam in self.cameras.values():
            cam.connect()
        self.configure()
        self._session = link.next_session()
        self._publish()
        logger.info("%s connected.", self)

    def _check_mode(self) -> None:
        """Ping ID bánh và lift trên các bus đã mở; lệch chế độ thì ném `M1LiteConfigMismatchError`."""
        found: list[PhysicalServo] = []
        missing: list[PhysicalServo] = []
        for s in self._probe_servos:
            bus = self.buses.get(s.bus)
            if bus is None:
                continue  # bus không có servo tay nào: không mở ở chế độ này, không dò được
            (found if bus.ping(s.id, num_retry=_PROBE_RETRY) is not None else missing).append(s)
        if not found and not missing:
            return

        def ids(xs: list[PhysicalServo]) -> str:
            return ", ".join(f"{s.name} (bus {s.bus}, ID {s.id})" for s in xs)

        if self.mode == MODE_DI_DONG and missing:
            if not found:
                msg = (
                    f"hal.config_mismatch: chọn mode=di_dong nhưng không thấy bánh và lift trên bus ({ids(missing)}). "
                    "Nếu trạm đang đặt trên bàn, chạy lại với --robot.mode=tram_ban. Plugin không tự đổi chế độ."
                )
                suggested: str | None = MODE_TRAM_BAN
            else:
                msg = (
                    f"hal.config_mismatch: chọn mode=di_dong, thấy {ids(found)} nhưng thiếu {ids(missing)}. "
                    "Kiểm dây, nguồn và ID servo đế/lift; plugin không tự đổi chế độ."
                )
                suggested = None
        elif self.mode == MODE_TRAM_BAN and found:
            msg = (
                f"hal.config_mismatch: chọn mode=tram_ban nhưng thấy servo đế/lift trên bus ({ids(found)}). "
                "Nếu trạm đang lắp trên xe, chạy lại với --robot.mode=di_dong. Plugin không tự đổi chế độ."
            )
            suggested = MODE_DI_DONG
        else:
            return
        raise M1LiteConfigMismatchError(msg, self.mode, suggested, [s.name for s in found], [s.name for s in missing])

    # ---- calibration ----

    def calibrate(self) -> None:
        """Như LeKiwi: tay (A và B) về giữa hành trình rồi ghi biên; `wrist_roll` và bánh biên 0–4095, bánh offset 0.
        Ghi `Homing_Offset` và biên xuống EEPROM servo, lưu file LeRobot chuẩn. Lift không có trong file."""
        if self.calibration:
            user_input = input(
                f"ENTER để dùng file calibration của id {self.id}, hoặc gõ 'c' rồi ENTER để calibrate lại: "
            )
            if user_input.strip().lower() != "c":
                for bus in self.buses.values():
                    bus.write_calibration({n: c for n, c in self.calibration.items() if n in bus.motors})
                return
        logger.info("Calibrate %s", self)
        # Mục của servo không thuộc chế độ này (bánh khi calibrate ở trạm bàn) được giữ nguyên trong file chung.
        own = {s.name for s in self._servos}
        kept = {n: c for n, c in self.calibration.items() if n not in own}
        arm = {b: self._names(b, "arm", "pair_b") for b in self.buses}
        wheels = {b: self._names(b, "wheel") for b in self.buses}
        for b, bus in self.buses.items():
            bus.disable_torque()
            for n in arm[b]:
                bus.write("Operating_Mode", n, OperatingMode.POSITION.value)
        input("Đưa hai tay về giữa hành trình rồi ENTER...")
        homing: dict[str, dict[str, int]] = {}
        for b, bus in self.buses.items():
            homing[b] = dict(bus.set_half_turn_homings(arm[b])) if arm[b] else {}
            homing[b].update(dict.fromkeys(wheels[b], 0))
        ranged = {b: [n for n in arm[b] if not self._is_full_turn(n)] for b in self.buses}
        print("Lần lượt đưa mọi khớp (trừ wrist_roll) hết hành trình. ENTER để dừng...")
        mins, maxes = self._record_ranges(ranged)
        self.calibration = {}
        for b, bus in self.buses.items():
            for n, m in bus.motors.items():
                lo, hi = (mins[n], maxes[n]) if n in mins else (0, 4095)
                self.calibration[n] = MotorCalibration(
                    id=m.id, drive_mode=0, homing_offset=int(homing[b][n]), range_min=int(lo), range_max=int(hi)
                )
            bus.write_calibration({n: c for n, c in self.calibration.items() if n in bus.motors})
        # Thứ tự mục trong file theo thứ tự servo vật lý (A, B, bánh); file luôn là file chung của hai chế độ.
        merged = {**kept, **self.calibration}
        self.calibration = {s.name: merged[s.name] for s in calibration_servos(self.layout) if s.name in merged}
        self._save_calibration()
        print("Đã lưu calibration vào", self.calibration_fpath)

    def _sim_calibration(self) -> dict[str, MotorCalibration]:
        out: dict[str, MotorCalibration] = {}
        for s in self._servos:
            full = s.role == "wheel" or self._is_full_turn(s.name)
            lo, hi = (0, 4095) if full else (1024, 3072)
            out[s.name] = MotorCalibration(id=s.id, drive_mode=0, homing_offset=0, range_min=lo, range_max=hi)
        return out

    @staticmethod
    def _is_full_turn(name: str) -> bool:
        return name.removesuffix("_b").endswith(FULL_TURN_JOINT)

    def _record_ranges(self, motors: dict[str, list[str]]) -> tuple[dict[str, int], dict[str, int]]:
        """`record_ranges_of_motion` trên nhiều bus trong cùng một vòng (một lần ENTER)."""
        mins: dict[str, int] = {}
        maxes: dict[str, int] = {}
        while True:
            for b, names in motors.items():
                if not names:
                    continue
                pos = self.buses[b].sync_read("Present_Position", names, normalize=False, num_retry=5)
                for n, v in pos.items():
                    mins[n] = min(mins.get(n, v), v)
                    maxes[n] = max(maxes.get(n, v), v)
            if _enter_pressed():
                break
            time.sleep(0.02)
        same = [n for n in mins if mins[n] == maxes[n]]
        if same:
            raise ValueError(f"Servo có biên min bằng max (chưa di chuyển): {same}")
        return mins, maxes

    # ---- configure ----

    def configure(self) -> None:
        cfg = self.config
        for b, bus in self.buses.items():
            bus.disable_torque()  # Torque_Enable 0, Lock 0: EEPROM ghi được
            bus.configure_motors()
            for n in self._names(b, "arm", "pair_b"):
                bus.write("Operating_Mode", n, OperatingMode.POSITION.value)
                bus.write("P_Coefficient", n, cfg.position_p_coefficient)
                bus.write("I_Coefficient", n, cfg.position_i_coefficient)
                bus.write("D_Coefficient", n, cfg.position_d_coefficient)
            for n in self._names(b, "wheel"):
                want = {"Operating_Mode": OperatingMode.VELOCITY.value}
                if cfg.base_wheel_acceleration is not None:
                    want["Acceleration"] = cfg.base_wheel_acceleration
                if cfg.base_wheel_torque_limit is not None:
                    want["Torque_Limit"] = cfg.base_wheel_torque_limit
                for reg, v in want.items():
                    bus.write(reg, n, v)
                for reg, v in want.items():
                    got = bus.read(reg, n, normalize=False)
                    if got != v:
                        raise RuntimeError(f"Bánh {n}: đọc lại {reg} = {got}, cần {v}")
            arm = self._names(b, "arm", "pair_b")
            if arm:
                bus.enable_torque(arm)  # Torque_Enable 1, Lock 1
        if self.base_unlocked:
            for b, bus in self.buses.items():
                w = self._names(b, "wheel")
                if w:
                    bus.sync_write("Goal_Velocity", dict.fromkeys(w, 0))
                    bus.enable_torque(w)
            self._wheels_torque = True
        self.hold = {f"{j}.pos": v for j, v in self._read_arm().items()}
        self._present = dict(self.hold)
        self.fault = None
        self._pair_count = {p.joint: 0 for p in self._pairs}

    def _read_arm(self) -> dict[str, float]:
        """Vị trí đọc của mọi servo tay (A và B), theo độ / %."""
        out: dict[str, float] = {}
        for b, bus in self.buses.items():
            names = self._names(b, "arm", "pair_b")
            if names:
                out.update(bus.sync_read("Present_Position", names, num_retry=self.config.num_read_retries))
        return out

    # ---- vòng ----

    def _base_caps(self) -> tuple[float, float] | None:
        if not self.base_unlocked:
            return None
        caps = select_caps(self.config.base_limits, self.lift_hold_mm if self.lift_homed else None)
        return None if caps is None else (caps.linear_mps, caps.angular_degps)

    def _publish(self) -> None:
        link.publish(
            link.RobotState(
                session=self._session,
                hold=dict(self.hold),
                present=dict(self._present),
                base_unlocked=self.base_unlocked,
                base_caps=self._base_caps(),
                lift_homed=self.lift_homed,
                lift_height_mm=self.lift_hold_mm,
                mode=self.mode,
                reasons=tuple(self.base_lock_reasons),
            )
        )

    def _check_pairs(self, pos: dict[str, float]) -> None:
        if not self._pairs:
            return
        mon = self.layout.pair_monitor
        loads: dict[str, int] = {}
        for b, bus in self.buses.items():
            names = [n for p in self._pairs if p.bus == b for n in (p.a, p.b)]
            if names:
                loads.update(
                    bus.sync_read("Present_Load", names, normalize=False, num_retry=self.config.num_read_retries)
                )
        for p in self._pairs:
            diff = abs(pos[p.a] - p.sign * pos[p.b])
            la, lb = float(loads[p.a]), float(loads[p.b])
            denom = max(0.5 * (abs(la) + abs(lb)), mon.load_floor_permille)
            ratio = abs(la - p.sign * lb) / denom
            bad = diff > mon.max_pos_diff_deg or ratio > mon.max_load_diff_ratio
            self._pair_count[p.joint] = self._pair_count[p.joint] + 1 if bad else 0
            if self._pair_count[p.joint] >= mon.fault_cycles:
                self.buses[p.bus].disable_torque([p.a, p.b], num_retry=2)
                self.fault = M1LitePairFaultError(
                    f"hal.pair_mismatch: cặp {p.joint} lệch {diff:.2f}° / chênh tải {ratio:.2f} trong "
                    f"{mon.fault_cycles} lần đọc liên tiếp; đã tắt torque cả cặp"
                )
                raise self.fault

    @check_if_not_connected
    def get_observation(self) -> RobotObservation:
        pos = self._read_arm()
        self._check_pairs(pos)
        obs: dict[str, Any] = {f"{j}.pos": pos[j] for j in ARM_JOINTS}
        if self.mode == MODE_DI_DONG:
            base = dict.fromkeys(BASE_KEYS, 0.0)
            if self._geometry is not None:
                raw: dict[str, int] = {}
                for b, bus in self.buses.items():
                    w = self._names(b, "wheel")
                    if w:
                        raw.update(bus.sync_read("Present_Velocity", w, num_retry=self.config.num_read_retries))
                base = wheel_raw_to_body(raw[WHEELS[0]], raw[WHEELS[1]], raw[WHEELS[2]], self._geometry)
            obs.update(base)
            obs[LIFT_KEY] = self.lift_hold_mm
        self._present = {k: obs[k] for k in (f"{j}.pos" for j in ARM_JOINTS)}
        for cam in CAMERAS:
            obs[cam] = self.cameras[cam].read_latest()
        self._publish()
        return obs

    @check_if_not_connected
    def send_action(self, action: RobotAction) -> RobotAction:
        if self.fault is not None:
            raise self.fault
        missing = [k for k in self.features if k not in action]
        extra = [k for k in action if k not in self.features]
        if missing or extra:
            raise ValueError(f"action {self.name} (mode={self.mode}) thiếu {missing} / thừa {extra}")
        vals: dict[str, float] = {}
        for k in self.features:
            v = float(action[k])
            if not math.isfinite(v):
                raise ValueError(f"action {k} không hữu hạn: {v!r}")
            vals[k] = v

        goal = {j: vals[f"{j}.pos"] for j in ARM_JOINTS}
        if self.config.max_relative_target is not None:
            present = {k.removesuffix(".pos"): v for k, v in self._present.items()}
            goal = ensure_safe_goal_position(
                {j: (g, present[j]) for j, g in goal.items()}, self.config.max_relative_target
            )
        per_bus: dict[str, dict[str, float]] = {b: {} for b in self.buses}
        for j, g in goal.items():
            per_bus[self._bus_of(j)][j] = g
        for p in self._pairs:
            per_bus[p.bus][p.b] = p.sign * goal[p.a]
        for b, values in per_bus.items():
            if values:
                self.buses[b].sync_write("Goal_Position", values)

        sent: dict[str, float] = {f"{j}.pos": float(goal[j]) for j in ARM_JOINTS}
        if self.mode == MODE_TRAM_BAN:
            return sent
        base = self._apply_base((vals["x.vel"], vals["y.vel"], vals["theta.vel"]))
        sent.update(dict(zip(BASE_KEYS, base, strict=True)))
        # Lift chưa về gốc: giữ, không ghi gì lên servo lift.
        sent[LIFT_KEY] = self.lift_hold_mm
        return sent

    def _apply_base(self, cmd: tuple[float, float, float]) -> tuple[float, float, float]:
        now = time.monotonic()
        dt = 0.0 if self._base_t is None else now - self._base_t
        self._base_t = now
        if not self.base_unlocked or self._geometry is None:
            self._base_prev = (0.0, 0.0, 0.0)
            return self._base_prev
        caps = select_caps(self.config.base_limits, self.lift_hold_mm if self.lift_homed else None)
        want = cmd if self.config.allow_base_lift_from_action and caps is not None else (0.0, 0.0, 0.0)
        out = clamp_base(want, self._base_prev, caps, dt) if caps is not None else (0.0, 0.0, 0.0)
        self._base_prev = out
        raw = body_to_wheel_raw(out[0], out[1], out[2], self._geometry)
        self._write_wheels(raw)
        return out

    def _write_wheels(self, raw: dict[str, int], num_retry: int = 0) -> None:
        for b, bus in self.buses.items():
            w = {n: raw[n] for n in self._names(b, "wheel")}
            if w:
                bus.sync_write("Goal_Velocity", w, num_retry=num_retry)

    def stop_base(self) -> None:
        if self._wheels_torque:
            self._write_wheels(dict.fromkeys(WHEELS, 0), num_retry=5)
        self._base_prev = (0.0, 0.0, 0.0)

    def emergency_stop(self) -> None:
        """Gói tắt torque quảng bá trên mọi bus (mọi ID trong file, kể cả servo B và lift), rồi mới cố dừng bánh."""
        for bus in self.buses.values():
            if not bus.is_connected:
                continue
            addr = 40  # Torque_Enable
            try:
                bus.packet_handler.write1ByteTxOnly(bus.port_handler, _BROADCAST_ID, addr, 0)
            except Exception:
                logger.exception("Gói tắt torque quảng bá lỗi")
        self._wheels_torque = False
        self._base_prev = (0.0, 0.0, 0.0)

    @check_if_not_connected
    def disconnect(self) -> None:
        try:
            self.stop_base()
        finally:
            for bus in self.buses.values():
                bus.disconnect(self.config.disable_torque_on_disconnect)
            for cam in self.cameras.values():
                cam.disconnect()
            self._wheels_torque = False
            link.clear(self._session)
        logger.info("%s disconnected.", self)


def _enter_pressed() -> bool:
    return enter_pressed()
