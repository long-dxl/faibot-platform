# SPDX-License-Identifier: Apache-2.0
"""Đối chiếu với LeRobot 0.6.1: bridge chuẩn bị quan sát và trả cụm giống hệt đường `PolicyServer` của LeRobot.

Đường tham chiếu dùng chính `async_inference/helpers.py` của LeRobot (`raw_observation_to_observation`) rồi lặp lại các
bước của `PolicyServer._predict_action_chunk`; so từng bit với `LeRobotPolicy.infer`.
"""

from __future__ import annotations

from pathlib import Path
from typing import Any

import numpy as np
import numpy.typing as npt
import pytest
from conftest import build_tiny_act, lerobot_helpers, needs_lerobot

from policy_bridge.policies import SO101_STATE_NAMES, PolicyInput

pytestmark = needs_lerobot


@pytest.fixture(scope="module")
def ckpt(tmp_path_factory: pytest.TempPathFactory) -> Path:
    # Ảnh vào 60x80 khác cỡ ảnh của policy (48x64) để kiểm cả bước nội suy.
    return build_tiny_act(tmp_path_factory.mktemp("act") / "pretrained_model", 48, 64, chunk=20, seed=1)


def _reference(
    ckpt: Path, state: npt.NDArray[np.float32], img: npt.NDArray[np.uint8], actions_per_chunk: int
) -> npt.NDArray[np.float32]:
    import torch
    from lerobot.configs.policies import PreTrainedConfig
    from lerobot.policies import get_policy_class, make_pre_post_processors

    h = lerobot_helpers()
    cfg = PreTrainedConfig.from_pretrained(str(ckpt))
    policy: Any = get_policy_class(cfg.type).from_pretrained(str(ckpt))
    policy.to("cpu")
    pre, post = make_pre_post_processors(
        policy.config,
        pretrained_path=str(ckpt),
        preprocessor_overrides={
            "device_processor": {"device": "cpu"},
            "rename_observations_processor": {"rename_map": {}},
        },
        postprocessor_overrides={"device_processor": {"device": "cpu"}},
    )
    # Như robot_client: đặc trưng phần cứng → đặc trưng dataset; quan sát thô theo tên khớp và tên camera.
    hw = {n: float for n in SO101_STATE_NAMES} | {"front": img.shape}
    from lerobot.utils.feature_utils import hw_to_dataset_features

    features = hw_to_dataset_features(hw, "observation", use_video=False)
    raw = {n: float(v) for n, v in zip(SO101_STATE_NAMES, state, strict=True)} | {"front": img}
    observation = h.raw_observation_to_observation(raw, features, policy.config.image_features)
    observation = pre(observation)
    chunk = policy.predict_action_chunk(observation)
    if chunk.ndim != 3:
        chunk = chunk.unsqueeze(0)
    chunk = chunk[:, :actions_per_chunk, :]
    steps = [post(chunk[:, i, :]) for i in range(chunk.shape[1])]
    out = torch.stack(steps, dim=1).squeeze(0).detach().cpu()
    return np.asarray(out.numpy(), dtype=np.float32)


def test_buoc_chuan_bi_anh_trung_helpers(ckpt: Path) -> None:
    import torch

    from policy_bridge import lerobot_policy as lp

    h = lerobot_helpers()
    img = torch.tensor(np.random.default_rng(3).integers(0, 256, (60, 80, 3), dtype=np.uint8))
    mine = lp.prepare_image(lp.resize_robot_observation_image(img, (3, 48, 64)))
    ref = h.prepare_image(h.resize_robot_observation_image(img, (3, 48, 64)))
    assert torch.equal(mine, ref)


def test_cum_trung_tung_bit_voi_duong_policy_server(ckpt: Path) -> None:
    from policy_bridge.lerobot_policy import LeRobotPolicy

    rng = np.random.default_rng(4)
    state = rng.normal(0, 20, 6).astype(np.float32)
    img = rng.integers(0, 256, (60, 80, 3), dtype=np.uint8)
    mine = LeRobotPolicy(ckpt, actions_per_chunk=15).infer(PolicyInput(state, {"front": img}, None))
    ref = _reference(ckpt, state, img, 15)
    assert mine.shape == ref.shape == (15, 6)
    assert np.array_equal(mine, ref), float(np.abs(mine - ref).max())
