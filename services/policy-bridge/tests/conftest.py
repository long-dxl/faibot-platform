# SPDX-License-Identifier: Apache-2.0
"""Fixture chung: khoá thử, ACT tí hon dựng tại chỗ (không tải trọng số), máy chủ bridge chạy trong luồng nền."""

from __future__ import annotations

import asyncio
import importlib.util
import threading
from collections.abc import Iterator
from pathlib import Path
from types import ModuleType
from typing import Any

import pytest

from policy_bridge.auth import Authenticator
from policy_bridge.policies import BridgePolicy
from policy_bridge.server import Bridge, BridgeLimits, listening_port

KEY = "khoa-thu-chi-dung-trong-test-" + "0" * 12  # chuỗi lặp: không phải bí mật


def has_lerobot() -> bool:
    return importlib.util.find_spec("lerobot") is not None and importlib.util.find_spec("torch") is not None


needs_lerobot = pytest.mark.skipif(not has_lerobot(), reason="cần lerobot==0.6.1 và torch")


def lerobot_helpers() -> ModuleType:
    """`lerobot/async_inference/helpers.py` nạp theo đường dẫn: gói `async_inference` đòi grpcio khi import."""
    import lerobot

    path = Path(lerobot.__file__).parent / "async_inference" / "helpers.py"
    spec = importlib.util.spec_from_file_location("lerobot_async_helpers", path)
    assert spec is not None
    assert spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def build_tiny_act(out: Path, height: int, width: int, chunk: int = 20, seed: int = 0) -> Path:
    """Checkpoint ACT nhỏ đúng bố cục `pretrained_model` của LeRobot 0.6.1 (model + pre/post-processor)."""
    import torch
    from lerobot.configs.types import FeatureType, PolicyFeature
    from lerobot.policies import make_pre_post_processors
    from lerobot.policies.act.configuration_act import ACTConfig
    from lerobot.policies.act.modeling_act import ACTPolicy

    torch.manual_seed(seed)
    cfg = ACTConfig(
        input_features={
            "observation.state": PolicyFeature(FeatureType.STATE, (6,)),
            "observation.images.front": PolicyFeature(FeatureType.VISUAL, (3, height, width)),
        },
        output_features={"action": PolicyFeature(FeatureType.ACTION, (6,))},
        chunk_size=chunk,
        n_action_steps=chunk,
        dim_model=64,
        n_heads=2,
        dim_feedforward=128,
        n_encoder_layers=1,
        n_decoder_layers=1,
        use_vae=False,
        pretrained_backbone_weights=None,
        device="cpu",
    )
    policy = ACTPolicy(cfg)
    joint = {
        "mean": torch.zeros(6),
        "std": torch.full((6,), 30.0),
        "min": torch.full((6,), -100.0),
        "max": torch.full((6,), 100.0),
    }
    stats = {
        "observation.state": joint,
        "action": joint,
        "observation.images.front": {
            "mean": torch.tensor([0.485, 0.456, 0.406]).view(3, 1, 1),
            "std": torch.tensor([0.229, 0.224, 0.225]).view(3, 1, 1),
            "min": torch.zeros(3, 1, 1),
            "max": torch.ones(3, 1, 1),
        },
    }
    pre, post = make_pre_post_processors(cfg, dataset_stats=stats)
    out.mkdir(parents=True, exist_ok=True)
    policy.save_pretrained(out)
    pre.save_pretrained(out)
    post.save_pretrained(out)
    return out


class RunningBridge:
    """Bridge chạy trên một event loop riêng trong luồng nền; `url` trỏ tới cổng thật trên 127.0.0.1."""

    def __init__(self, policy: BridgePolicy, limits: BridgeLimits, auth: Authenticator | None = None) -> None:
        self.bridge = Bridge(policy, auth or Authenticator(KEY), limits)
        self.loop = asyncio.new_event_loop()
        self._ready = threading.Event()
        self._stop: asyncio.Event | None = None
        self.port = 0
        self._thread = threading.Thread(target=self.loop.run_until_complete, args=(self._main(),), daemon=True)
        self._thread.start()
        assert self._ready.wait(10), "bridge không khởi động"

    async def _main(self) -> None:
        self._stop = asyncio.Event()
        async with self.bridge.serve("127.0.0.1", 0) as server:
            self.port = listening_port(server)
            self._ready.set()
            await self._stop.wait()

    @property
    def url(self) -> str:
        return f"ws://127.0.0.1:{self.port}/ws"

    def close(self) -> None:
        assert self._stop is not None
        self.loop.call_soon_threadsafe(self._stop.set)
        self._thread.join(10)
        self.bridge.close()


@pytest.fixture
def run_bridge() -> Iterator[Any]:
    started: list[RunningBridge] = []

    def start(
        policy: BridgePolicy, limits: BridgeLimits | None = None, auth: Authenticator | None = None
    ) -> RunningBridge:
        rb = RunningBridge(policy, limits or BridgeLimits(fail_delay_s=0.05), auth)
        started.append(rb)
        return rb

    yield start
    for rb in started:
        rb.close()
