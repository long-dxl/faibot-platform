# SPDX-License-Identifier: Apache-2.0
"""Kẹp lệnh đế: trần tốc độ theo độ cao lift, dốc gia tốc, co cùng tỉ lệ (docs/M1-LITE-lerobot.md mục 6.3).

Vận tốc thân xe vượt trần thì co cả ba thành phần cùng một tỉ lệ (không cắt riêng, cắt riêng làm xe đổi hướng). Dốc
gia tốc cũng co bước thay đổi cùng tỉ lệ. Bão hoà bánh do hàm LeKiwi xử lý sau (co cả 3 bánh).
"""

from __future__ import annotations

import math
from dataclasses import dataclass

from .config_faibot_m1_lite import M1LiteBaseLimit


@dataclass(frozen=True)
class BaseCaps:
    linear_mps: float
    angular_degps: float
    linear_accel_mps2: float
    angular_accel_degps2: float


def select_caps(limits: list[M1LiteBaseLimit], lift_height_mm: float | None) -> BaseCaps | None:
    """Trần áp cho độ cao lift. Độ cao chưa biết (lift chưa về gốc): lấy trần chặt nhất của bảng. Cao hơn mọi bậc
    hay bảng rỗng: `None` (đế khoá)."""
    if not limits:
        return None
    if lift_height_mm is None:
        return BaseCaps(
            min(x.max_linear_mps for x in limits),
            min(x.max_angular_degps for x in limits),
            min(x.max_linear_accel_mps2 for x in limits),
            min(x.max_angular_accel_degps2 for x in limits),
        )
    for x in limits:
        if lift_height_mm <= x.lift_max_mm:
            return BaseCaps(x.max_linear_mps, x.max_angular_degps, x.max_linear_accel_mps2, x.max_angular_accel_degps2)
    return None


def _scale_to(vx: float, vy: float, w: float, lin: float, ang: float) -> float:
    """Tỉ lệ ≤ 1 để |(vx, vy)| ≤ lin và |w| ≤ ang."""
    s = 1.0
    speed = math.hypot(vx, vy)
    if speed > lin:
        s = min(s, lin / speed)
    if abs(w) > ang:
        s = min(s, ang / abs(w))
    return s


def clamp_base(
    cmd: tuple[float, float, float], prev: tuple[float, float, float], caps: BaseCaps, dt_s: float
) -> tuple[float, float, float]:
    """Kẹp lệnh `cmd` (m/s, m/s, độ/s) theo trần, rồi giới hạn thay đổi so với `prev` trong `dt_s` giây."""
    vx, vy, w = cmd
    if not all(math.isfinite(v) for v in cmd):
        return (0.0, 0.0, 0.0)
    s = _scale_to(vx, vy, w, caps.linear_mps, caps.angular_degps)
    vx, vy, w = vx * s, vy * s, w * s
    dt = min(max(dt_s, 0.0), 0.1)
    dx, dy, dw = vx - prev[0], vy - prev[1], w - prev[2]
    k = _scale_to(dx, dy, dw, caps.linear_accel_mps2 * dt, caps.angular_accel_degps2 * dt)
    return (prev[0] + dx * k, prev[1] + dy * k, prev[2] + dw * k)
