# SPDX-License-Identifier: Apache-2.0
"""Policy LeRobot 0.6.1 trong bridge: nạp checkpoint cùng pre/post-processor, trả cụm hành động.

Theo đúng các bước của `lerobot.async_inference.policy_server.PolicyServer` (0.6.1):
- nạp: `get_policy_class(type).from_pretrained` → `make_pre_post_processors(..., pretrained_path=...)` với ghi đè
  thiết bị và `rename_map`;
- mỗi quan sát: HWC → CHW, nội suy bilinear về cỡ ảnh của policy, chia 255 (`raw_observation_to_observation`,
  `prepare_image`) → pre-processor → `predict_action_chunk` → cắt `actions_per_chunk` bước → post-processor
  từng bước.

Không nhập `lerobot.async_inference` vì gói đó đòi `grpcio`; các bước chuẩn bị ảnh chép đúng thao tác của nó và được
test đối chiếu với `helpers.py` của LeRobot (`tests/test_lerobot_policy.py`).
"""

from __future__ import annotations

from pathlib import Path
from typing import Any

import numpy as np
import torch

from .images import U8
from .policies import SO101_STATE_NAMES, PolicyInput
from .protocol import F32, CameraSpec, PolicySpec

OBS_STATE = "observation.state"
OBS_IMAGES = "observation.images"
#: Policy cần câu lệnh ngôn ngữ trong mỗi quan sát.
LANGUAGE_POLICIES = frozenset({"smolvla", "pi0", "pi05", "groot"})


def resize_robot_observation_image(image: torch.Tensor, resize_dims: tuple[int, int, int]) -> torch.Tensor:
    """Như `helpers.resize_robot_observation_image` của LeRobot 0.6.1: (H, W, C) → (C, H', W') bilinear."""
    image = image.permute(2, 0, 1)
    dims = (resize_dims[1], resize_dims[2])
    resized = torch.nn.functional.interpolate(image.unsqueeze(0), size=dims, mode="bilinear", align_corners=False)
    return resized.squeeze(0)


def prepare_image(image: torch.Tensor) -> torch.Tensor:
    """Như `helpers.prepare_image`: uint8 → float32 trong [0, 1], liền bộ nhớ."""
    if image.dtype == torch.uint8:
        image = image.type(torch.float32) / 255
    return image.contiguous()


class LeRobotPolicy:
    def __init__(
        self,
        checkpoint: str | Path,
        device: str = "cpu",
        actions_per_chunk: int | None = None,
        fps: float = 30,
        state_names: tuple[str, ...] | None = None,
        action_names: tuple[str, ...] | None = None,
        rename_map: dict[str, str] | None = None,
    ) -> None:
        from lerobot.configs.policies import PreTrainedConfig
        from lerobot.policies import get_policy_class, make_pre_post_processors

        path = str(checkpoint)
        cfg = PreTrainedConfig.from_pretrained(path)
        self.policy: Any = get_policy_class(cfg.type).from_pretrained(path)
        self.policy.to(device)
        self.policy.eval()
        override = {"device": device}
        self.preprocessor, self.postprocessor = make_pre_post_processors(
            self.policy.config,
            pretrained_path=path,
            preprocessor_overrides={
                "device_processor": override,
                "rename_observations_processor": {"rename_map": rename_map or {}},
            },
            postprocessor_overrides={"device_processor": override},
        )
        pc = self.policy.config
        self.image_features: dict[str, tuple[int, int, int]] = {
            k: tuple(int(x) for x in f.shape)  # type: ignore[misc]
            for k, f in pc.image_features.items()
        }
        n_state = int(pc.robot_state_feature.shape[0])
        n_action = int(pc.action_feature.shape[0])
        chunk = int(pc.chunk_size)
        self.actions_per_chunk = chunk if actions_per_chunk is None else min(actions_per_chunk, chunk)
        s_names = state_names or (SO101_STATE_NAMES if n_state == 6 else tuple(f"s{i}" for i in range(n_state)))
        a_names = action_names or (s_names if n_action == n_state else tuple(f"a{i}" for i in range(n_action)))
        if len(s_names) != n_state or len(a_names) != n_action:
            raise ValueError("số tên state/action khác chiều của policy")
        prefix = OBS_IMAGES + "."
        self._spec = PolicySpec(
            policy_type=str(cfg.type),
            state_names=tuple(s_names),
            action_names=tuple(a_names),
            cameras=tuple(CameraSpec(k[len(prefix) :], shp[2], shp[1]) for k, shp in self.image_features.items()),
            chunk_size=self.actions_per_chunk,
            n_action_steps=min(int(getattr(pc, "n_action_steps", self.actions_per_chunk)), self.actions_per_chunk),
            fps=fps,
            needs_task=str(cfg.type) in LANGUAGE_POLICIES,
        )
        self.device = device

    @property
    def spec(self) -> PolicySpec:
        return self._spec

    def observation(self, obs: PolicyInput) -> dict[str, Any]:
        """Quan sát dạng LeRobot trước pre-processor, như `raw_observation_to_observation`."""
        out: dict[str, Any] = {OBS_STATE: torch.tensor(obs.state).unsqueeze(0)}
        for key, shape in self.image_features.items():
            img: U8 = obs.images[key[len(OBS_IMAGES) + 1 :]]
            resized = resize_robot_observation_image(torch.tensor(img), shape)
            out[key] = prepare_image(resized).unsqueeze(0)
        if obs.task is not None:
            out["task"] = obs.task
        return out

    def infer(self, obs: PolicyInput) -> F32:
        with torch.inference_mode():
            batch = self.preprocessor(self.observation(obs))
            chunk = self.policy.predict_action_chunk(batch)
            if chunk.ndim != 3:
                chunk = chunk.unsqueeze(0)
            chunk = chunk[:, : self.actions_per_chunk, :]
            steps = [self.postprocessor(chunk[:, i, :]) for i in range(chunk.shape[1])]
            actions = torch.stack(steps, dim=1).squeeze(0).detach().cpu()
        return np.ascontiguousarray(actions.numpy(), dtype=np.float32)

    def reset(self) -> None:
        self.policy.reset()
