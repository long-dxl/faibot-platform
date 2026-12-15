# SPDX-License-Identifier: Apache-2.0
"""Hằng của Faibot M1 bản gọn: hai chế độ, 12/16 chiều, 3 camera, cổng phần cứng (docs/M1-LITE-lerobot.md 1.1–1.3)."""

from __future__ import annotations

from typing import Final

# Cổng phần cứng thật của plugin, độc lập với cờ của plugin cũ (mục 1.1 điều 3). Tắt thì `connect()` lên cổng
# serial thật bị từ chối trước mọi gói; bus giả (`sim`) vẫn chạy. Chỉ bật trong một PR riêng, có số đo trên bộ thật.
M1_LITE_HARDWARE_READY: Final[bool] = False

ROBOT_TYPE: Final = "faibot_m1_lite"
# `robot_type` của dataset ghi ở chế độ trạm bàn (mục 1.3). Không phải một type đăng ký riêng: cùng
# `--robot.type=faibot_m1_lite`, chọn bằng `--robot.mode=tram_ban`; robot đặt `name`/`robot_type` theo chế độ.
ROBOT_TYPE_TRAM_BAN: Final = "faibot_m1_lite_tram_ban"
TELEOP_TYPE: Final = "faibot_m1_lite_leader"

SIDES: Final = ("left", "right")
# Khớp mỗi tay (5+1), theo thứ tự feature (mục 1.2). Không có `wrist_yaw`.
ARM_JOINT_NAMES: Final = ("shoulder_pan", "shoulder_lift", "elbow_flex", "wrist_flex", "wrist_roll", "gripper")
# 12 khớp tay: `arm_left_<khớp>` rồi `arm_right_<khớp>`; cũng là tên servo A trong file calibration.
ARM_JOINTS: Final = tuple(f"arm_{s}_{j}" for s in SIDES for j in ARM_JOINT_NAMES)
BASE_KEYS: Final = ("x.vel", "y.vel", "theta.vel")
LIFT_KEY: Final = "lift_axis.height_mm"
# 12 feature tay, đúng thứ tự mục 1.2 (cũng là 12 feature đầu của chế độ di động).
ARM_FEATURES: Final = tuple(f"{j}.pos" for j in ARM_JOINTS)
# 16 feature của `action` và `observation.state` ở chế độ di động, không phụ thuộc file cấu hình servo.
FEATURES: Final = (*ARM_FEATURES, *BASE_KEYS, LIFT_KEY)

# Hai chế độ (mục 1.3): trạm bàn (2 tay, 3 camera) và robot đầy đủ (thêm đế 3 bánh, lift).
MODE_TRAM_BAN: Final = "tram_ban"
MODE_DI_DONG: Final = "di_dong"
MODES: Final = (MODE_TRAM_BAN, MODE_DI_DONG)
DEFAULT_MODE: Final = MODE_DI_DONG


def features_for(mode: str) -> tuple[str, ...]:
    """Tên feature `action`/`observation.state` của chế độ: 12 (trạm bàn) hoặc 16 (di động)."""
    return ARM_FEATURES if mode == MODE_TRAM_BAN else FEATURES


def robot_type_for(mode: str) -> str:
    return ROBOT_TYPE_TRAM_BAN if mode == MODE_TRAM_BAN else ROBOT_TYPE


# 3 camera theo thứ tự feature (tên trùng dataset AlohaMini2 công khai).
CAMERAS: Final = ("forward", "wrist_left", "wrist_right")

# Khớp được ghép đôi (vai nâng, khuỷu), tên 3 bánh (trùng motor đế LeKiwi trong LeRobot 0.6.1), hậu tố servo B.
PAIRABLE_JOINTS: Final = ("shoulder_lift", "elbow_flex")
WHEELS: Final = ("base_left_wheel", "base_back_wheel", "base_right_wheel")
PAIR_B_SUFFIX: Final = "_b"
LIFT_NAME: Final = "lift_axis"

# Khớp quay trọn vòng: biên calibration cố định 0–4095 như `wrist_roll` của LeRobot.
FULL_TURN_JOINT: Final = "wrist_roll"
