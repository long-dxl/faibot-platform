# SPDX-License-Identifier: Apache-2.0
"""Động học đế 3 bánh omni: gọi thẳng hàm của LeKiwi trong LeRobot 0.6.1, không chép code.

`LeKiwi._body_to_wheel_raw` và `LeKiwi._wheel_raw_to_body` là phương thức thường nhưng chỉ dùng `self` để gọi hai
`staticmethod` đổi độ/s ↔ bước, nên truyền chính lớp `LeKiwi` làm `self` là đủ. Bán kính bánh, bán kính gắn bánh và
trần bước/s lấy từ cấu hình robot (chưa có số robot, câu R-2). Góc 3 bánh cố định theo LeKiwi (`[240, 0, 120] − 90`
độ): robot có bố trí khác thì phải thay bằng bản tổng quát (giữ dòng bản quyền HuggingFace, ghi "đã sửa").

Quy ước LeKiwi: `x.vel` tiến là dương, `y.vel` sang trái là dương (m/s), `theta.vel` ngược chiều kim đồng hồ nhìn từ
trên là dương (độ/s). Khi một bánh vượt trần, cả 3 bánh co cùng tỉ lệ.
"""

from __future__ import annotations

from dataclasses import dataclass

from lerobot.robots.lekiwi.lekiwi import LeKiwi


@dataclass(frozen=True)
class BaseGeometry:
    wheel_radius_m: float
    base_radius_m: float
    max_wheel_raw: int


def body_to_wheel_raw(x: float, y: float, theta: float, g: BaseGeometry) -> dict[str, int]:
    """Vận tốc thân xe (m/s, m/s, độ/s) → `Goal_Velocity` thô của 3 bánh."""
    return LeKiwi._body_to_wheel_raw(
        LeKiwi,  # type: ignore[arg-type]
        x,
        y,
        theta,
        wheel_radius=g.wheel_radius_m,
        base_radius=g.base_radius_m,
        max_raw=g.max_wheel_raw,
    )


def wheel_raw_to_body(left: int, back: int, right: int, g: BaseGeometry) -> dict[str, float]:
    """`Present_Velocity` thô của 3 bánh → vận tốc thân xe."""
    out = LeKiwi._wheel_raw_to_body(
        LeKiwi,  # type: ignore[arg-type]
        left,
        back,
        right,
        wheel_radius=g.wheel_radius_m,
        base_radius=g.base_radius_m,
    )
    return {k: float(v) for k, v in out.items()}
