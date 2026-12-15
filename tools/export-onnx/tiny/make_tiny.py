# SPDX-License-Identifier: Apache-2.0
"""Sinh `tiny-act.onnx`: model tí hon cùng chữ ký vào/ra với ACT đã xuất (C11, WP-506).

Vào: `observation.state` float32 [1, 6]; `observation.images.<cam>` float32 [1, 3, H, W] trong [0, 1].
Ra: `action` float32 [1, chunk_size, 6], đơn vị LeRobot.
Hành vi: action[t] = state + biên độ * sin(2*pi*(t+1)/chunk_size + pha_j) + 1e-3 * (độ sáng TB ảnh - 0.5).
Không có trọng số học, dưới 1 MB; dùng cho e2e rollout và test hợp đồng `PolicyRuntime`.

Chạy (cần `torch`, `onnx`):  python make_tiny.py
"""

from __future__ import annotations

import json
import math
from pathlib import Path

import torch

HERE = Path(__file__).resolve().parent
STATE_NAMES = [
    "shoulder_pan.pos",
    "shoulder_lift.pos",
    "elbow_flex.pos",
    "wrist_flex.pos",
    "wrist_roll.pos",
    "gripper.pos",
]
CAMERAS = [{"name": "front", "width": 640, "height": 480}, {"name": "wrist", "width": 640, "height": 480}]
CHUNK = 100
N_ACTION_STEPS = 100
FPS = 30
AMPLITUDE = 2.0  # độ (khớp) hoặc phần trăm (gripper); nhỏ để không chạm biên


class TinyAct(torch.nn.Module):
    def __init__(self) -> None:
        super().__init__()
        t = torch.arange(1, CHUNK + 1, dtype=torch.float32).unsqueeze(1)
        phase = torch.arange(len(STATE_NAMES), dtype=torch.float32).unsqueeze(0) * 0.7
        self.register_buffer("offsets", AMPLITUDE * torch.sin(2 * math.pi * t / CHUNK + phase))

    def forward(self, state: torch.Tensor, *images: torch.Tensor) -> torch.Tensor:
        light = torch.stack([img.mean(dim=(1, 2, 3)) for img in images], dim=1).mean(dim=1)
        return state.unsqueeze(1) + self.offsets.unsqueeze(0) + 1e-3 * (light - 0.5).view(-1, 1, 1)


def main() -> None:
    import onnx

    model = TinyAct().eval()
    state = torch.zeros(1, len(STATE_NAMES))
    images = tuple(torch.zeros(1, 3, c["height"], c["width"]) for c in CAMERAS)
    out = HERE / "tiny-act.onnx"
    torch.onnx.export(
        model,
        (state, *images),
        str(out),
        input_names=["observation.state", *[f"observation.images.{c['name']}" for c in CAMERAS]],
        output_names=["action"],
        opset_version=17,
        dynamo=False,
    )
    spec = {
        "policyType": "act",
        "stateNames": STATE_NAMES,
        "actionNames": STATE_NAMES,
        "cameras": CAMERAS,
        "chunkSize": CHUNK,
        "nActionSteps": N_ACTION_STEPS,
        "fps": FPS,
        "needsTask": False,
    }
    m = onnx.load(str(out))
    onnx.helper.set_model_props(m, {"faibotic.policy_spec": json.dumps(spec), "faibotic.tiny": "1"})
    m.producer_name = "faibotic-export-onnx-tiny"
    onnx.save(m, str(out))
    (HERE / "tiny-act.policy.json").write_text(json.dumps(spec, indent=2) + "\n", encoding="utf-8")
    print(f"{out.name}: {out.stat().st_size} byte")


if __name__ == "__main__":
    main()
