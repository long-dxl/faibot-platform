# SPDX-License-Identifier: Apache-2.0
"""Động học đế trùng LeKiwi 0.6.1 (đối chiếu với một đối tượng `LeKiwi` thật) tới 1e-9."""

from __future__ import annotations

from pathlib import Path

import numpy as np
import pytest
from lerobot.robots.lekiwi import LeKiwi, LeKiwiConfig

from lerobot_robot_faibot_m1_lite.base import BaseCaps, clamp_base, select_caps
from lerobot_robot_faibot_m1_lite.config_faibot_m1_lite import M1LiteBaseLimit
from lerobot_robot_faibot_m1_lite.kinematics import BaseGeometry, body_to_wheel_raw, wheel_raw_to_body

GEOMS = [BaseGeometry(0.05, 0.125, 3000), BaseGeometry(0.0375, 0.16, 2000), BaseGeometry(0.06, 0.2, 32767)]


@pytest.fixture(scope="module")
def lekiwi(tmp_path_factory: pytest.TempPathFactory) -> LeKiwi:
    cal: Path = tmp_path_factory.mktemp("lekiwi-cal")
    return LeKiwi(LeKiwiConfig(port="/dev/null-lekiwi", cameras={}, calibration_dir=cal))


def _cmds() -> list[tuple[float, float, float]]:
    rng = np.random.default_rng(7)
    fixed = [(0.0, 0.0, 0.0), (0.1, 0, 0), (0, 0.1, 0), (0, 0, 30.0), (0.3, -0.2, 90.0), (-0.25, 0.25, -60.0)]
    rand = [tuple(float(v) for v in rng.uniform([-0.5, -0.5, -180], [0.5, 0.5, 180])) for _ in range(200)]
    return fixed + rand


@pytest.mark.parametrize("g", GEOMS, ids=lambda g: f"r{g.wheel_radius_m}-b{g.base_radius_m}-m{g.max_wheel_raw}")
def test_body_to_wheel_matches_lekiwi(lekiwi: LeKiwi, g: BaseGeometry) -> None:
    for x, y, th in _cmds():
        ours = body_to_wheel_raw(x, y, th, g)
        ref = lekiwi._body_to_wheel_raw(
            x, y, th, wheel_radius=g.wheel_radius_m, base_radius=g.base_radius_m, max_raw=g.max_wheel_raw
        )
        assert ours == ref
        assert all(abs(v) <= g.max_wheel_raw for v in ours.values())


@pytest.mark.parametrize("g", GEOMS, ids=lambda g: f"r{g.wheel_radius_m}-b{g.base_radius_m}")
def test_wheel_to_body_matches_lekiwi(lekiwi: LeKiwi, g: BaseGeometry) -> None:
    rng = np.random.default_rng(11)
    for _ in range(200):
        left, back, right = (int(v) for v in rng.integers(-3000, 3000, size=3))
        ours = wheel_raw_to_body(left, back, right, g)
        ref = lekiwi._wheel_raw_to_body(left, back, right, wheel_radius=g.wheel_radius_m, base_radius=g.base_radius_m)
        for k in ("x.vel", "y.vel", "theta.vel"):
            assert abs(ours[k] - float(ref[k])) <= 1e-9


def test_round_trip_without_saturation() -> None:
    g = GEOMS[0]
    raw = body_to_wheel_raw(0.1, 0.05, 20.0, g)
    back = wheel_raw_to_body(raw["base_left_wheel"], raw["base_back_wheel"], raw["base_right_wheel"], g)
    assert back["x.vel"] == pytest.approx(0.1, abs=2e-3)
    assert back["y.vel"] == pytest.approx(0.05, abs=2e-3)
    assert back["theta.vel"] == pytest.approx(20.0, abs=0.5)


def test_select_caps_by_lift_height() -> None:
    lim = [M1LiteBaseLimit(200, 0.25, 60, 0.5, 120), M1LiteBaseLimit(600, 0.1, 30, 0.2, 60)]
    assert select_caps(lim, 100) == BaseCaps(0.25, 60, 0.5, 120)
    assert select_caps(lim, 200) == BaseCaps(0.25, 60, 0.5, 120)
    assert select_caps(lim, 450) == BaseCaps(0.1, 30, 0.2, 60)
    assert select_caps(lim, 601) is None  # cao hơn mọi bậc: khoá
    assert select_caps(lim, None) == BaseCaps(0.1, 30, 0.2, 60)  # chưa về gốc: chặt nhất
    assert select_caps([], 0) is None


def test_clamp_scales_uniformly_and_ramps() -> None:
    caps = BaseCaps(0.1, 30.0, 1.0, 300.0)
    # Vượt trần: co cùng tỉ lệ, giữ hướng.
    out = clamp_base((0.3, 0.4, 0.0), (0.3 * 0.2, 0.4 * 0.2, 0.0), caps, 0.1)
    assert out == pytest.approx((0.06, 0.08, 0.0))
    # Dốc gia tốc: 0,1 s × 1 m/s² = 0,1 m/s tối đa mỗi bước.
    out = clamp_base((0.1, 0.0, 0.0), (0.0, 0.0, 0.0), caps, 0.05)
    assert out == pytest.approx((0.05, 0.0, 0.0))
    # dt = 0 (lần đầu): không đổi.
    assert clamp_base((0.1, 0.0, 30.0), (0.0, 0.0, 0.0), caps, 0.0) == (0.0, 0.0, 0.0)
    # Không hữu hạn: 0.
    assert clamp_base((float("nan"), 0.0, 0.0), (0.05, 0.0, 0.0), caps, 0.05) == (0.0, 0.0, 0.0)
