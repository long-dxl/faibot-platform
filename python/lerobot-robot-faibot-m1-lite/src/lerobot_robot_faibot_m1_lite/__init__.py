# SPDX-License-Identifier: Apache-2.0
"""Plugin LeRobot 0.6.1 cho Faibot M1 bản gọn: robot `faibot_m1_lite`, teleop `faibot_m1_lite_leader`.

`register_third_party_plugins()` của LeRobot import gói này theo tên phân phối (`lerobot_robot_*`); import là đủ để
đăng ký cả robot, teleop và camera giả. Một gói cho cả robot và teleop vì teleop đọc trạng thái robot cùng tiến trình
(`link`) và dùng chung file cấu hình servo, bus giả, bảng `sts3095`.
"""

from .config_faibot_m1_lite import FaibotM1LiteConfig, M1LiteBaseLimit
from .config_faibot_m1_lite_leader import FaibotM1LiteLeaderConfig
from .constants import (
    ARM_FEATURES,
    CAMERAS,
    FEATURES,
    M1_LITE_HARDWARE_READY,
    MODES,
    ROBOT_TYPE,
    ROBOT_TYPE_TRAM_BAN,
    TELEOP_TYPE,
)
from .faibot_m1_lite import (
    FaibotM1Lite,
    M1LiteConfigMismatchError,
    M1LiteHardwareLockedError,
    M1LitePairFaultError,
)
from .faibot_m1_lite_leader import FaibotM1LiteLeader
from .layout import M1LiteLayoutError, read_layout
from .sim import FaibotM1LiteSimCamera, FaibotM1LiteSimCameraConfig
from .tables import patch_sts3095

patch_sts3095()

__all__ = [
    "ARM_FEATURES",
    "CAMERAS",
    "FEATURES",
    "M1_LITE_HARDWARE_READY",
    "MODES",
    "ROBOT_TYPE",
    "ROBOT_TYPE_TRAM_BAN",
    "TELEOP_TYPE",
    "FaibotM1Lite",
    "FaibotM1LiteConfig",
    "FaibotM1LiteLeader",
    "FaibotM1LiteLeaderConfig",
    "FaibotM1LiteSimCamera",
    "FaibotM1LiteSimCameraConfig",
    "M1LiteBaseLimit",
    "M1LiteConfigMismatchError",
    "M1LiteHardwareLockedError",
    "M1LiteLayoutError",
    "M1LitePairFaultError",
    "read_layout",
]
