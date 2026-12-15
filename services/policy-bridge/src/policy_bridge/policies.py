# SPDX-License-Identifier: Apache-2.0
"""Policy chạy trong bridge: giao diện chung và policy giả chạy CPU (không cần LeRobot, không tải model).

Policy LeRobot thật nằm ở `lerobot_policy.py` (nhập lười vì kéo theo torch).
"""

from __future__ import annotations

import time
from dataclasses import dataclass
from typing import Protocol

import numpy as np

from .images import U8
from .protocol import F32, CameraSpec, PolicySpec

SO101_STATE_NAMES = (
    "shoulder_pan.pos",
    "shoulder_lift.pos",
    "elbow_flex.pos",
    "wrist_flex.pos",
    "wrist_roll.pos",
    "gripper.pos",
)


@dataclass(frozen=True)
class PolicyInput:
    """Quan sát đã giải mã: state float32, ảnh RGB8 HWC theo tên camera, câu lệnh."""

    state: F32
    images: dict[str, U8]
    task: str | None


class BridgePolicy(Protocol):
    @property
    def spec(self) -> PolicySpec: ...

    def infer(self, obs: PolicyInput) -> F32:
        """Trả cụm (steps, action_dim) float32, đơn vị LeRobot. Chạy trong luồng riêng."""
        ...

    def reset(self) -> None: ...


class FakePolicy:
    """Policy giả xác định: a[i, j] = state[j] + 0,1 (i + 1) + độ sáng trung bình các ảnh (0..1).

    Đủ để kiểm hình dạng cụm, thứ tự bước, và việc ảnh thật sự tới policy; `delay_ms` giả thời gian suy luận.
    """

    def __init__(
        self,
        chunk_size: int = 50,
        n_action_steps: int | None = None,
        cameras: tuple[CameraSpec, ...] = (CameraSpec("front", 640, 480),),
        state_names: tuple[str, ...] = SO101_STATE_NAMES,
        fps: float = 30,
        needs_task: bool = False,
        delay_ms: float = 0.0,
    ) -> None:
        self._spec = PolicySpec(
            policy_type="fake",
            state_names=state_names,
            action_names=state_names,
            cameras=cameras,
            chunk_size=chunk_size,
            n_action_steps=chunk_size if n_action_steps is None else n_action_steps,
            fps=fps,
            needs_task=needs_task,
        )
        self._delay_s = delay_ms / 1000
        self.resets = 0

    @property
    def spec(self) -> PolicySpec:
        return self._spec

    def infer(self, obs: PolicyInput) -> F32:
        if self._delay_s > 0:
            time.sleep(self._delay_s)
        bright = float(np.mean([img.mean() / 255.0 for img in obs.images.values()])) if obs.images else 0.0
        steps = np.arange(1, self._spec.chunk_size + 1, dtype=np.float32)[:, None]
        out = obs.state[None, :].astype(np.float32) + np.float32(0.1) * steps + np.float32(bright)
        return out.astype(np.float32)

    def reset(self) -> None:
        self.resets += 1
