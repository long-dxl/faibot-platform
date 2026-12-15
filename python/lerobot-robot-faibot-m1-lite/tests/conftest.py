# SPDX-License-Identifier: Apache-2.0
"""Chặn chạy khi môi trường không phải LeRobot 0.6.1; dựng robot và teleop trên bus giả."""

from __future__ import annotations

from collections.abc import Callable, Iterator
from pathlib import Path
from typing import Any

import lerobot
import pytest

LEROBOT_VERSION = "0.6.1"


def pytest_configure(config: pytest.Config) -> None:
    if lerobot.__version__ != LEROBOT_VERSION:
        pytest.exit(
            f"lerobot {lerobot.__version__} != {LEROBOT_VERSION}: chạy bằng python của môi trường lerobot==0.6.1",
            returncode=3,
        )


from lerobot_robot_faibot_m1_lite import (  # noqa: E402
    CAMERAS,
    FaibotM1Lite,
    FaibotM1LiteConfig,
    FaibotM1LiteLeader,
    FaibotM1LiteLeaderConfig,
    FaibotM1LiteSimCameraConfig,
    M1LiteBaseLimit,
    link,
)

SIM_PORTS = {"left": "sim", "right": "sim"}


def sim_cameras(width: int = 64, height: int = 48) -> dict[str, Any]:
    return {n: FaibotM1LiteSimCameraConfig(fps=30, width=width, height=height) for n in CAMERAS}


# Cấu hình đế đủ để mở đế (số giả cho test, không phải số robot).
UNLOCKED_BASE: dict[str, Any] = {
    "base_wheel_radius_m": 0.05,
    "base_radius_m": 0.125,
    "base_max_wheel_raw": 3000,
    "base_limits": [
        M1LiteBaseLimit(200.0, 0.25, 60.0, 0.5, 120.0),
        M1LiteBaseLimit(600.0, 0.1, 30.0, 0.2, 60.0),
    ],
    "base_wheel_acceleration": 20,
    "base_wheel_torque_limit": 600,
}


@pytest.fixture(autouse=True)
def _reset_link() -> Iterator[None]:
    yield
    link._state = None


@pytest.fixture
def make_config(tmp_path: Path) -> Callable[..., FaibotM1LiteConfig]:
    def make(**kw: Any) -> FaibotM1LiteConfig:
        kw.setdefault("ports", dict(SIM_PORTS))
        kw.setdefault("cameras", sim_cameras())
        kw.setdefault("calibration_dir", tmp_path / "cal")
        kw.setdefault("id", "m1")
        return FaibotM1LiteConfig(**kw)

    return make


@pytest.fixture
def make_robot(make_config: Callable[..., FaibotM1LiteConfig]) -> Iterator[Callable[..., FaibotM1Lite]]:
    made: list[FaibotM1Lite] = []

    def make(connect: bool = True, **kw: Any) -> FaibotM1Lite:
        r = FaibotM1Lite(make_config(**kw))
        if connect:
            r.connect(calibrate=False)
        made.append(r)
        return r

    yield make
    for r in made:
        if r.is_connected:
            r.disconnect()


class Keys:
    """Nguồn phím giả."""

    def __init__(self) -> None:
        self.down: set[str] = set()

    def __call__(self) -> set[str]:
        return set(self.down)


@pytest.fixture
def make_teleop(tmp_path: Path) -> Iterator[Callable[..., tuple[FaibotM1LiteLeader, Keys]]]:
    made: list[FaibotM1LiteLeader] = []

    def make(**kw: Any) -> tuple[FaibotM1LiteLeader, Keys]:
        kw.setdefault("calibration_dir", tmp_path / "leader-cal")
        kw.setdefault("id", "lead")
        t = FaibotM1LiteLeader(FaibotM1LiteLeaderConfig(**kw))
        keys = Keys()
        t.key_source = keys
        made.append(t)
        return t, keys

    yield make
    for t in made:
        if t.is_connected:
            t.disconnect()
