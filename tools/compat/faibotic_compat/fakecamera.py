# SPDX-License-Identifier: Apache-2.0
"""Camera giả cho `lerobot-record` (T3.5): đăng ký kiểu `faibotic_fake` vào `CameraConfig` của LeRobot 0.6.1.

`make_cameras_from_configs` dựng camera theo tên lớp cấu hình (bỏ hậu tố `Config`) trong module này.
Khung k là ảnh RGB tất định: `(7x + 13y + 61c + 29k + ⌊xy/8⌋) mod 256`, cùng công thức với
`packages/lerobot-compat/test/fake-pixels.ts`.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any

import numpy as np
from lerobot.cameras.camera import Camera
from lerobot.cameras.configs import CameraConfig


def pattern(width: int, height: int, seed: int) -> np.ndarray:
    """Ảnh HWC uint8 của khung có hạt giống `seed`."""
    y, x = np.mgrid[0:height, 0:width].astype(np.int64)
    c = np.arange(3, dtype=np.int64)
    v = x[..., None] * 7 + y[..., None] * 13 + c * 61 + ((x * y) >> 3)[..., None] + seed * 29
    return (v & 255).astype(np.uint8)


@CameraConfig.register_subclass("faibotic_fake")
@dataclass
class FakeCameraConfig(CameraConfig):
    """Cấu hình camera giả; `fps`, `width`, `height` bắt buộc."""


class FakeCamera(Camera):
    """Camera giả: mỗi lần đọc trả khung kế tiếp."""

    def __init__(self, config: FakeCameraConfig) -> None:
        super().__init__(config)
        self._on = False
        self._k = 0

    @property
    def is_connected(self) -> bool:
        return self._on

    @staticmethod
    def find_cameras() -> list[dict[str, Any]]:
        return []

    def connect(self, warmup: bool = True) -> None:
        self._on = True

    def read(self) -> np.ndarray:
        img = pattern(int(self.width or 0), int(self.height or 0), self._k)
        self._k += 1
        return img

    def async_read(self, timeout_ms: float = 200) -> np.ndarray:
        return self.read()

    def read_latest(self, max_age_ms: int = 500) -> np.ndarray:
        return self.read()

    def disconnect(self) -> None:
        self._on = False
