# SPDX-License-Identifier: Apache-2.0
"""Teleop gộp `faibot_m1_lite_leader`: bàn phím + 0/1/2 leader SO-101, luôn trả đủ khoá action của chế độ robot.

Chế độ `di_dong`: 16 khoá. Chế độ `tram_ban`: đúng 12 khoá tay, phím đế và lift không có tác dụng (mục 1.3).

Bàn phím theo LeKiwi (`lekiwi_client` của LeRobot 0.6.1, chỉ lấy keymap, không chép code): `w/s` tiến lùi, `a/d` sang
trái/phải, `z/x` quay trái/phải, `r/f` tăng/giảm mức tốc độ (0,1/0,2/0,3 m/s; 30/60/90 độ/s). Lift `u/j`. Không có phím
thoát (`q` của LeKiwi bỏ). Đổi mức tốc độ khi bấm xuống (LeKiwi đổi mỗi vòng khi còn giữ).

Nhích khớp tay khi không có leader: `1` chọn tay trái, `2` tay phải; `t/g` shoulder_pan, `y/h` shoulder_lift, `i/k`
elbow_flex, `o/l` wrist_flex, `p/;` wrist_roll (+/−, độ/s theo cấu hình), `v/c` mở/đóng kẹp.

Action ghi xuống dataset là action của teleop (`lerobot-record` không ghi action robot trả về), nên teleop đọc trạng
thái robot cùng tiến trình (`link`): khớp không được lái lấy `hold`; đế khoá thì đế ghi 0, đế mở thì co về trần đang
áp; lift chưa về gốc thì ghi độ cao đang giữ.
"""

from __future__ import annotations

import logging
import math
import time
from collections.abc import Callable
from functools import cached_property
from typing import Any

from lerobot.lerobot_types import RobotAction
from lerobot.teleoperators.so_leader import SOLeader, SOLeaderTeleopConfig
from lerobot.teleoperators.teleoperator import Teleoperator

from . import link
from .config_faibot_m1_lite_leader import MAPPED_JOINTS, MIRROR_JOINTS, FaibotM1LiteLeaderConfig
from .constants import (
    ARM_JOINT_NAMES,
    ARM_JOINTS,
    DEFAULT_MODE,
    LIFT_KEY,
    MODE_TRAM_BAN,
    SIDES,
    TELEOP_TYPE,
    features_for,
)
from .sim import attach_sim, is_sim_port

logger = logging.getLogger(__name__)

BASE_KEYMAP = {
    "forward": "w",
    "backward": "s",
    "left": "a",
    "right": "d",
    "rotate_left": "z",
    "rotate_right": "x",
    "speed_up": "r",
    "speed_down": "f",
}
LIFT_KEYMAP = {"up": "u", "down": "j"}
SPEED_LEVELS = ((0.1, 30.0), (0.2, 60.0), (0.3, 90.0))
ARM_SELECT = {"1": "left", "2": "right"}
JOG_KEYMAP = {
    "shoulder_pan": ("t", "g"),
    "shoulder_lift": ("y", "h"),
    "elbow_flex": ("i", "k"),
    "wrist_flex": ("o", "l"),
    "wrist_roll": ("p", ";"),
    "gripper": ("v", "c"),
}
JOG_LIMIT_DEG = 180.0


class FaibotM1LiteLeader(Teleoperator):
    config_class = FaibotM1LiteLeaderConfig
    name = TELEOP_TYPE

    def __init__(self, config: FaibotM1LiteLeaderConfig) -> None:
        super().__init__(config)
        self.config = config
        self.leaders: dict[str, SOLeader] = {}
        if config.num_leaders == 1:
            assert config.leader_port is not None
            self.leaders["single"] = self._make_leader(config.leader_port, "leader")
        elif config.num_leaders == 2:
            assert config.left_leader_port is not None
            assert config.right_leader_port is not None
            self.leaders["left"] = self._make_leader(config.left_leader_port, "left")
            self.leaders["right"] = self._make_leader(config.right_leader_port, "right")
        # Nguồn phím: hàm trả tập phím đang giữ. Test thay bằng nguồn giả.
        self.key_source: Callable[[], set[str]] | None = None
        self._keyboard: Any = None
        self._connected = False
        self._session = -1
        self._targets: dict[str, float] = {}
        self._lift_target = 0.0
        self._speed = 0
        self._prev_keys: set[str] = set()
        self._side = "left"
        self._t: float | None = None

    def _make_leader(self, port: str, suffix: str) -> SOLeader:
        cfg = SOLeaderTeleopConfig(
            id=f"{self.config.id}_{suffix}" if self.config.id else None,
            calibration_dir=self.config.calibration_dir,
            port=port,
            use_degrees=True,
        )
        leader = SOLeader(cfg)
        if is_sim_port(port):
            attach_sim(leader.bus)
        return leader

    @property
    def mode(self) -> str:
        """Chế độ khai trong cấu hình; không khai thì theo robot cùng tiến trình (chưa có robot: `di_dong`)."""
        if self.config.mode is not None:
            return self.config.mode
        state = link.current()
        return state.mode if state is not None else DEFAULT_MODE

    @property
    def action_features(self) -> dict[str, type]:
        return dict.fromkeys(features_for(self.mode), float)

    @cached_property
    def feedback_features(self) -> dict[str, type]:
        return {}

    @property
    def is_connected(self) -> bool:
        return self._connected and all(lead.is_connected for lead in self.leaders.values())

    @property
    def is_calibrated(self) -> bool:
        return all(lead.is_calibrated for lead in self.leaders.values())

    def connect(self, calibrate: bool = True) -> None:
        # Cùng cổng phần cứng thật như robot: leader trên cổng serial thật bị từ chối trước khi mở cổng.
        from . import constants
        from .faibot_m1_lite import M1LiteHardwareLockedError

        real = [lead.config.port for lead in self.leaders.values() if not is_sim_port(lead.config.port)]
        if real and not constants.M1_LITE_HARDWARE_READY:
            raise M1LiteHardwareLockedError(
                f"faibot_m1_lite_leader: chưa được phép chạy phần cứng thật (M1_LITE_HARDWARE_READY = False); "
                f"cổng leader {real} là cổng thật. Dùng leader_port=sim để chạy leader giả."
            )
        for lead in self.leaders.values():
            lead.connect(calibrate)
        if self.config.use_keyboard and self.key_source is None:
            self.key_source = self._start_keyboard()
        self._connected = True

    def _start_keyboard(self) -> Callable[[], set[str]]:
        try:
            from lerobot.teleoperators.keyboard import KeyboardTeleop, KeyboardTeleopConfig

            kb = KeyboardTeleop(KeyboardTeleopConfig(id="faibot_m1_lite_keys"))
            kb.connect()
        except Exception as e:
            logger.warning("Không bật được bàn phím (%s): đế, lift và nhích khớp đứng yên.", e)
            return set
        self._keyboard = kb

        def keys() -> set[str]:
            if not kb.is_connected:
                return set()
            return {k for k in kb.get_action() if isinstance(k, str)}

        return keys

    def calibrate(self) -> None:
        for lead in self.leaders.values():
            lead.calibrate()

    def configure(self) -> None:
        for lead in self.leaders.values():
            lead.configure()

    def send_feedback(self, feedback: dict[str, Any]) -> None:
        pass

    # ---- action ----

    def _map_leader(self, raw: dict[str, float], mirror: bool = False) -> dict[str, float]:
        """Leader SO-101 (`<khớp>.pos`) → 6 khớp một tay M1 theo bảng ghép; `mirror` đổi dấu pan và wrist_roll."""
        out: dict[str, float] = {}
        for j in ARM_JOINT_NAMES:
            v = float(raw[f"{j}.pos"])
            if j in MAPPED_JOINTS:
                v = self.config.joint_sign.get(j, 1) * v + self.config.joint_offset_deg.get(j, 0.0)
                if mirror and j in MIRROR_JOINTS:
                    v = -v
            out[j] = v
        return out

    def get_action(self) -> RobotAction:
        if not self.is_connected:
            from lerobot.utils.errors import DeviceNotConnectedError

            raise DeviceNotConnectedError(f"{self} is not connected.")
        state = link.current()
        if state is None:
            raise RuntimeError(
                "faibot_m1_lite_leader cần robot faibot_m1_lite đã kết nối trong cùng tiến trình "
                "(để lấy vị trí giữ yên, trạng thái đế và lift)."
            )
        if self.config.mode is not None and self.config.mode != state.mode:
            raise RuntimeError(
                f"hal.config_mismatch: teleop khai mode={self.config.mode} nhưng robot đang ở mode={state.mode}; "
                "bỏ --teleop.mode để theo robot hoặc chọn cùng chế độ."
            )
        now = time.monotonic()
        if state.session != self._session:
            self._session = state.session
            self._targets = dict(state.hold)
            self._lift_target = state.lift_height_mm
            self._speed = 0
            self._t = None
        dt = 0.0 if self._t is None else min(max(now - self._t, 0.0), 0.1)
        self._t = now
        keys = self.key_source() if self.key_source is not None else set()
        pressed_now = keys - self._prev_keys
        self._prev_keys = set(keys)

        arm = self._arm_action(state, keys, dt)
        action: dict[str, float] = {}
        for j in ARM_JOINTS:
            action[f"{j}.pos"] = arm[j]
        if state.mode != MODE_TRAM_BAN:
            action.update(self._base_action(state, keys, pressed_now))
            action[LIFT_KEY] = self._lift_action(state, keys, dt)
        return {k: action[k] for k in features_for(state.mode)}

    def _arm_action(self, state: link.RobotState, keys: set[str], dt: float) -> dict[str, float]:
        hold = {j: state.hold[f"{j}.pos"] for j in ARM_JOINTS}
        n = self.config.num_leaders
        if n == 2:
            # Như `bi_so_leader`: tiền tố `left_`/`right_`, rồi đổi thành `arm_left_`/`arm_right_`.
            bi: dict[str, float] = {}
            for side in SIDES:
                bi.update({f"{side}_{k}": v for k, v in self.leaders[side].get_action().items()})
            out = {}
            for side in SIDES:
                pre = f"{side}_"
                one = self._map_leader({k.removeprefix(pre): v for k, v in bi.items() if k.startswith(pre)})
                out.update({f"arm_{side}_{j}": v for j, v in one.items()})
            return out
        if n == 1:
            raw = self.leaders["single"].get_action()
            out = dict(hold)
            mode = self.config.leader_mode
            if mode in ("left", "mirror"):
                out.update({f"arm_left_{j}": v for j, v in self._map_leader(raw).items()})
            if mode == "right":
                out.update({f"arm_right_{j}": v for j, v in self._map_leader(raw).items()})
            if mode == "mirror":
                out.update({f"arm_right_{j}": v for j, v in self._map_leader(raw, mirror=True).items()})
            return out
        # Không leader: nhích khớp của tay đang chọn.
        for k, side in ARM_SELECT.items():
            if k in keys:
                self._side = side
        for j, (plus, minus) in JOG_KEYMAP.items():
            d = (plus in keys) - (minus in keys)
            if d == 0 or dt == 0.0:
                continue
            name = f"arm_{self._side}_{j}.pos"
            rate = self.config.jog_gripper_pct_per_s if j == "gripper" else self.config.jog_deg_per_s
            lo, hi = (0.0, 100.0) if j == "gripper" else (-JOG_LIMIT_DEG, JOG_LIMIT_DEG)
            self._targets[name] = min(hi, max(lo, self._targets[name] + d * rate * dt))
        return {j: self._targets[f"{j}.pos"] for j in ARM_JOINTS}

    def _base_action(self, state: link.RobotState, keys: set[str], pressed_now: set[str]) -> dict[str, float]:
        km = BASE_KEYMAP
        if km["speed_up"] in pressed_now:
            self._speed = min(self._speed + 1, len(SPEED_LEVELS) - 1)
        if km["speed_down"] in pressed_now:
            self._speed = max(self._speed - 1, 0)
        zero = {"x.vel": 0.0, "y.vel": 0.0, "theta.vel": 0.0}
        if not state.base_unlocked or state.base_caps is None:
            return zero
        lin, ang = SPEED_LEVELS[self._speed]
        x = lin * ((km["forward"] in keys) - (km["backward"] in keys))
        y = lin * ((km["left"] in keys) - (km["right"] in keys))
        th = ang * ((km["rotate_left"] in keys) - (km["rotate_right"] in keys))
        cap_lin, cap_ang = state.base_caps
        s = 1.0
        if math.hypot(x, y) > cap_lin:
            s = min(s, cap_lin / math.hypot(x, y))
        if abs(th) > cap_ang:
            s = min(s, cap_ang / abs(th))
        return {"x.vel": x * s, "y.vel": y * s, "theta.vel": th * s}

    def _lift_action(self, state: link.RobotState, keys: set[str], dt: float) -> float:
        if not state.lift_homed:
            self._lift_target = state.lift_height_mm
            return state.lift_height_mm
        d = (LIFT_KEYMAP["up"] in keys) - (LIFT_KEYMAP["down"] in keys)
        if d == 0:
            self._lift_target = state.lift_height_mm
        else:
            lead = self.config.lift_max_lead_mm
            t = self._lift_target + d * self.config.lift_rate_mm_per_s * dt
            t = min(state.lift_height_mm + lead, max(state.lift_height_mm - lead, t))
            if state.lift_limits_mm is not None:
                t = min(state.lift_limits_mm[1], max(state.lift_limits_mm[0], t))
            self._lift_target = t
        return self._lift_target

    def disconnect(self) -> None:
        for lead in self.leaders.values():
            if lead.is_connected:
                lead.disconnect()
        if self._keyboard is not None and self._keyboard.is_connected:
            self._keyboard.disconnect()
        self._connected = False
