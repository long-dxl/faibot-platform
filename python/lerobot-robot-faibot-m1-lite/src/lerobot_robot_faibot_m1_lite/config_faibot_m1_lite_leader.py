# SPDX-License-Identifier: Apache-2.0
"""Cấu hình teleop gộp `faibot_m1_lite_leader`: bàn phím + 0, 1 hoặc 2 leader SO-101.

`lerobot-record` 0.6.1 chỉ nhận một `--teleop.type` (danh sách teleop chỉ cho `lekiwi_client`), nên bàn phím và leader
được gộp thành một teleop trả đủ khoá action của chế độ robot: 16 (`di_dong`) hoặc 12 khoá tay (`tram_ban`, không có
phím đế, lift). Chế độ mặc định theo robot cùng tiến trình; khai `mode` thì phải khớp robot.

- Không leader (bộ cơ bản): bàn phím nhích khớp tay, lái đế, nâng hạ lift.
- Một leader (`leader_port`): `leader_mode` = `left` | `right` | `mirror` (leader lái tay trái, tay phải đối xứng: đổi
  dấu `shoulder_pan` và `wrist_roll`). Tay không được lái giữ yên.
- Hai leader (`left_leader_port` + `right_leader_port`): mỗi leader một tay.
"""

from __future__ import annotations

import math
from dataclasses import dataclass, field

from lerobot.teleoperators.config import TeleoperatorConfig

from .constants import ARM_JOINT_NAMES, MODES, TELEOP_TYPE

LEADER_MODES = ("left", "right", "mirror")
# Khớp đổi dấu ở tay kia khi đối xứng (mục 1.2 điều 1).
MIRROR_JOINTS = ("shoulder_pan", "wrist_roll")
# Bảng ghép SO-101 → tay M1 áp dấu và lệch cho 5 khớp; kẹp đi 1:1 (0–100).
MAPPED_JOINTS = tuple(j for j in ARM_JOINT_NAMES if j != "gripper")


@TeleoperatorConfig.register_subclass(TELEOP_TYPE)
@dataclass
class FaibotM1LiteLeaderConfig(TeleoperatorConfig):
    # Chế độ robot (`tram_ban` | `di_dong`). `None`: theo robot đã kết nối cùng tiến trình. Khai rồi mà khác robot thì
    # `get_action` báo lỗi (không tự đổi).
    mode: str | None = None
    # Một leader.
    leader_port: str | None = None
    leader_mode: str = "left"
    # Hai leader.
    left_leader_port: str | None = None
    right_leader_port: str | None = None

    # Bàn phím (pynput, cần phiên X11/macOS/Windows). Không có thì đế, lift, nhích khớp đứng yên và có cảnh báo.
    use_keyboard: bool = True
    # Dấu (±1) và lệch (độ) bảng ghép leader → follower theo khớp (`shoulder_pan`...). Chờ câu R-8; mặc định 1 và 0.
    joint_sign: dict[str, int] = field(default_factory=dict)
    joint_offset_deg: dict[str, float] = field(default_factory=dict)
    # Nhích khớp bằng phím khi không có leader.
    jog_deg_per_s: float = 30.0
    jog_gripper_pct_per_s: float = 50.0
    # Lift: đích tăng theo tốc độ này khi giữ u/j, không vượt độ cao đọc quá `lift_max_lead_mm` (như AlohaMini2).
    lift_rate_mm_per_s: float = 150.0
    lift_max_lead_mm: float = 50.0

    def __post_init__(self) -> None:
        errors: list[str] = []
        if self.mode is not None and self.mode not in MODES:
            errors.append(f"mode phải là một trong {list(MODES)} hoặc bỏ trống, có {self.mode!r}")
        one = self.leader_port is not None
        two = self.left_leader_port is not None or self.right_leader_port is not None
        if one and two:
            errors.append("chỉ khai leader_port (một leader) hoặc left_leader_port + right_leader_port (hai leader)")
        if two and (self.left_leader_port is None or self.right_leader_port is None):
            errors.append("hai leader cần cả left_leader_port và right_leader_port")
        if self.leader_mode not in LEADER_MODES:
            errors.append(f"leader_mode phải là một trong {LEADER_MODES}, có {self.leader_mode!r}")
        for k, v in self.joint_sign.items():
            if k not in MAPPED_JOINTS:
                errors.append(f"joint_sign.{k}: khớp lạ (chỉ {MAPPED_JOINTS})")
            elif isinstance(v, bool) or v not in (1, -1):
                errors.append(f"joint_sign.{k} phải là 1 hoặc -1, có {v!r}")
        for k, v in self.joint_offset_deg.items():
            if k not in MAPPED_JOINTS:
                errors.append(f"joint_offset_deg.{k}: khớp lạ (chỉ {MAPPED_JOINTS})")
            elif isinstance(v, bool) or not isinstance(v, int | float) or not math.isfinite(v) or abs(v) > 180:
                errors.append(f"joint_offset_deg.{k} phải là số hữu hạn trong ±180, có {v!r}")
        for name in ("jog_deg_per_s", "jog_gripper_pct_per_s", "lift_rate_mm_per_s", "lift_max_lead_mm"):
            v = getattr(self, name)
            if isinstance(v, bool) or not isinstance(v, int | float) or not math.isfinite(v) or v <= 0:
                errors.append(f"{name} phải là số hữu hạn lớn hơn 0, có {v!r}")
        if errors:
            raise ValueError("Cấu hình faibot_m1_lite_leader không hợp lệ: " + "; ".join(errors))

    @property
    def num_leaders(self) -> int:
        if self.leader_port is not None:
            return 1
        if self.left_leader_port is not None:
            return 2
        return 0
