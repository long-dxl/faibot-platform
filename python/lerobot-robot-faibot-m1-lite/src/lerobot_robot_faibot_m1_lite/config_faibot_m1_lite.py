# SPDX-License-Identifier: Apache-2.0
"""Cấu hình robot `faibot_m1_lite` (đăng ký vào `RobotConfig` của LeRobot 0.6.1).

Hai chế độ (docs/M1-LITE-lerobot.md mục 1.3): `di_dong` (mặc định, 16 chiều, đế và lift) và `tram_ban` (trạm bàn,
12 chiều tay, không đế, không lift; dataset ghi `robot_type = faibot_m1_lite_tram_ban`).

Sai cấu hình thì từ chối ngay lúc dựng (fail closed): chế độ lạ, cấu hình đế khai ở chế độ trạm bàn, file servo sai,
cổng không khớp bus của file, camera khác bộ 3 `forward`/`wrist_left`/`wrist_right`, số hình học
hay trần đế không hữu hạn/không dương, bảng trần không tăng dần.
"""

from __future__ import annotations

import math
from dataclasses import dataclass, field

from lerobot.cameras import CameraConfig
from lerobot.cameras.opencv import OpenCVCameraConfig
from lerobot.robots.config import RobotConfig

from .constants import CAMERAS, DEFAULT_MODE, MODE_TRAM_BAN, MODES, ROBOT_TYPE
from .layout import M1LiteLayout, read_layout


def default_cameras() -> dict[str, CameraConfig]:
    """3 camera 640×480, 30 fps (vị trí và chỉ số thiết bị chưa chốt, câu R-4)."""
    return {
        name: OpenCVCameraConfig(index_or_path=f"/dev/video{2 * i}", fps=30, width=640, height=480)
        for i, name in enumerate(CAMERAS)
    }


def default_ports() -> dict[str, str]:
    return {"left": "/dev/ttyACM0", "right": "/dev/ttyACM1"}


@dataclass
class M1LiteBaseLimit:
    """Một bậc trần đế, áp khi độ cao lift ≤ `lift_max_mm`. Số do robot cấp (chống lật ≥ 1,5, câu R-2)."""

    lift_max_mm: float
    max_linear_mps: float
    max_angular_degps: float
    max_linear_accel_mps2: float
    max_angular_accel_degps2: float


@RobotConfig.register_subclass(ROBOT_TYPE)
@dataclass
class FaibotM1LiteConfig(RobotConfig):
    # Chế độ: "di_dong" (robot đầy đủ: 2 tay, đế 3 bánh, lift) hoặc "tram_ban" (trạm bàn: 2 tay, không đế, không lift).
    # Plugin dò bánh và lift lúc kết nối; lệch với chế độ chọn thì báo `hal.config_mismatch`, không tự đổi.
    mode: str = DEFAULT_MODE
    # File cấu hình servo: "single" (mặc định, servo đơn), "paired" (mẫu ghép đôi) hoặc đường dẫn file JSON
    # `faibot-m1-lite-servos/1`.
    layout: str = "single"
    # Cổng serial của từng bus trong file cấu hình. "sim" (hoặc "sim:<tên>") là bus giả, không cần phần cứng.
    ports: dict[str, str] = field(default_factory=default_ports)
    cameras: dict[str, CameraConfig] = field(default_factory=default_cameras)

    disable_torque_on_disconnect: bool = True
    # Như `so_follower`: giới hạn bước lệnh so với vị trí đọc (độ), số chung hoặc theo `<khớp>`.
    max_relative_target: float | dict[str, float] | None = None
    num_read_retries: int = 2
    position_p_coefficient: int = 16
    position_i_coefficient: int = 0
    position_d_coefficient: int = 32

    # Hình học đế (chưa có số robot, câu R-2). Thiếu thì đế khoá và `x.vel`, `y.vel`, `theta.vel` đọc là 0.
    base_wheel_radius_m: float | None = None
    base_radius_m: float | None = None
    base_max_wheel_raw: int | None = None
    # Trần tốc độ và gia tốc theo độ cao lift, tăng dần theo `lift_max_mm`. Rỗng thì đế khoá (mục 1.1 điều 2).
    base_limits: list[M1LiteBaseLimit] = field(default_factory=list)
    # Thanh ghi `Acceleration` (41) và `Torque_Limit` (48) của bánh, ghi ở `configure`. Thiếu thì đế khoá.
    base_wheel_acceleration: int | None = None
    base_wheel_torque_limit: int | None = None

    # `send_action` không biết action đến từ teleop hay policy. Mặc định đế và lift trong action bị bỏ (đế 0, lift
    # giữ) như runtime core làm với policy (mục 1.1 điều 1). Chỉ bật khi lái bằng teleop; không bật khi rollout policy.
    allow_base_lift_from_action: bool = False

    def __post_init__(self) -> None:
        super().__post_init__()
        errors: list[str] = []
        if self.mode not in MODES:
            raise ValueError(
                f"Cấu hình faibot_m1_lite không hợp lệ: mode phải là một trong {list(MODES)}, có {self.mode!r}"
            )
        self._layout = read_layout(self.layout)
        if set(self.ports) != set(self._layout.buses):
            errors.append(
                f"ports phải khai đúng các bus {list(self._layout.buses)} của file cấu hình servo, "
                f"có {list(self.ports)}"
            )
        for bus, port in self.ports.items():
            if not isinstance(port, str) or port == "":
                errors.append(f"ports.{bus} phải là chuỗi khác rỗng")
        if set(self.cameras) != set(CAMERAS):
            errors.append(f"cameras phải đúng {list(CAMERAS)}, có {list(self.cameras)}")

        def pos(name: str, v: float | None) -> None:
            if v is not None and (
                isinstance(v, bool) or not isinstance(v, int | float) or not math.isfinite(v) or v <= 0
            ):
                errors.append(f"{name} phải là số hữu hạn lớn hơn 0, có {v!r}")

        def int_range(name: str, v: int | None, lo: int, hi: int) -> None:
            if v is not None and (isinstance(v, bool) or not isinstance(v, int) or not lo <= v <= hi):
                errors.append(f"{name} phải là số nguyên {lo}..{hi}, có {v!r}")

        pos("base_wheel_radius_m", self.base_wheel_radius_m)
        pos("base_radius_m", self.base_radius_m)
        int_range("base_max_wheel_raw", self.base_max_wheel_raw, 1, 0x7FFF)
        int_range("base_wheel_acceleration", self.base_wheel_acceleration, 1, 254)
        int_range("base_wheel_torque_limit", self.base_wheel_torque_limit, 1, 1000)
        int_range("num_read_retries", self.num_read_retries, 0, 10)
        prev = -math.inf
        for i, lim in enumerate(self.base_limits):
            for k in (
                "max_linear_mps",
                "max_angular_degps",
                "max_linear_accel_mps2",
                "max_angular_accel_degps2",
            ):
                pos(f"base_limits[{i}].{k}", getattr(lim, k))
            h = lim.lift_max_mm
            if isinstance(h, bool) or not isinstance(h, int | float) or not math.isfinite(h) or h < 0:
                errors.append(f"base_limits[{i}].lift_max_mm phải là số hữu hạn ≥ 0, có {h!r}")
            elif h <= prev:
                errors.append("base_limits phải tăng dần nghiêm ngặt theo lift_max_mm")
            else:
                prev = h
        if self.mode == MODE_TRAM_BAN:
            # Trạm bàn không có đế, lift: khai cấu hình đế là nhầm chế độ, từ chối thay vì bỏ qua âm thầm.
            base = [
                n
                for n in (
                    "base_wheel_radius_m",
                    "base_radius_m",
                    "base_max_wheel_raw",
                    "base_wheel_acceleration",
                    "base_wheel_torque_limit",
                )
                if getattr(self, n) is not None
            ]
            if self.base_limits:
                base.append("base_limits")
            if self.allow_base_lift_from_action:
                base.append("allow_base_lift_from_action")
            if base:
                errors.append(f"mode=tram_ban không có đế và lift; bỏ {base} hoặc dùng mode=di_dong")
        if errors:
            raise ValueError("Cấu hình faibot_m1_lite không hợp lệ: " + "; ".join(errors))

    @property
    def servo_layout(self) -> M1LiteLayout:
        return self._layout

    @property
    def base_lock_reasons(self) -> list[str]:
        """Lý do đế khoá theo cấu hình (rỗng: cấu hình đủ để mở đế)."""
        if self.mode == MODE_TRAM_BAN:
            return ["chế độ trạm bàn không có đế"]
        out = []
        if None in (self.base_wheel_radius_m, self.base_radius_m, self.base_max_wheel_raw):
            out.append("thiếu hình học đế (bán kính bánh, bán kính gắn bánh, trần bước/s)")
        if not self.base_limits:
            out.append("thiếu trần tốc độ và gia tốc theo độ cao lift")
        if self.base_wheel_acceleration is None or self.base_wheel_torque_limit is None:
            out.append("thiếu giá trị Acceleration hoặc Torque_Limit của bánh")
        return out
