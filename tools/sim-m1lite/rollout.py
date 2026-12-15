# SPDX-License-Identifier: Apache-2.0
"""Chạy policy ACT đã xuất ONNX trên sim Pick & place, in tỉ lệ thành công.

Cùng chữ ký Studio dùng (`model.policy.json`): ảnh RGB8 → float32 CHW /255, state đơn vị LeRobot; mỗi
lần gọi lấy `nActionSteps` bước đầu của cụm rồi gọi lại. ORT CPU. Seed đánh giá bắt đầu từ 10000, không
trùng seed demo.

    python rollout.py --model out/onnx --episodes 20
"""

from __future__ import annotations

import argparse
import json
import time
from collections import deque
from pathlib import Path
from typing import Any

import numpy as np
import onnxruntime as ort

from env import FEATURES, PickPlaceEnv
from expert import EPISODE_STEPS, Expert

EVAL_SEED0 = 10000


class OnnxPolicy:
    def __init__(self, model_dir: Path) -> None:
        self.spec = json.loads((model_dir / "model.policy.json").read_text(encoding="utf-8"))
        if list(self.spec["stateNames"]) != list(FEATURES) or list(self.spec["actionNames"]) != list(
            FEATURES
        ):
            raise ValueError("policy không phải 12 chiều trạm bàn")
        self.sess = ort.InferenceSession(str(model_dir / "model.onnx"), providers=["CPUExecutionProvider"])
        self.n = int(self.spec["nActionSteps"])
        self.queue: deque[np.ndarray] = deque()
        self.ms: list[float] = []

    def reset(self) -> None:
        self.queue.clear()

    def __call__(self, obs: dict[str, Any]) -> np.ndarray:
        if not self.queue:
            feed = {"observation.state": obs["observation.state"][None].astype(np.float32)}
            for cam in self.spec["cameras"]:
                img = obs[f"observation.images.{cam['name']}"]
                feed[f"observation.images.{cam['name']}"] = (
                    img.transpose(2, 0, 1)[None].astype(np.float32) / 255.0
                )
            t = time.perf_counter()
            chunk = self.sess.run(None, feed)[0][0]
            self.ms.append((time.perf_counter() - t) * 1000)
            self.queue.extend(chunk[: self.n])
        return self.queue.popleft()


def evaluate(model_dir: Path, episodes: int, seed0: int = EVAL_SEED0) -> dict[str, Any]:
    env = PickPlaceEnv()
    home = Expert(env).home()
    policy = OnnxPolicy(model_dir)
    results = []
    t0 = time.time()
    for i in range(episodes):
        obs = env.reset(seed0 + i, home)
        policy.reset()
        for _ in range(EPISODE_STEPS):
            obs = env.step(policy(obs))
        p = env.cube_pos()
        results.append({"seed": seed0 + i, "success": env.success(), "cube": [round(float(x), 4) for x in p]})
    n_ok = int(sum(r["success"] for r in results))
    return {
        "episodes": episodes,
        "success": n_ok,
        "success_rate": n_ok / max(episodes, 1),
        "infer_ms_p50": float(np.percentile(policy.ms, 50)) if policy.ms else None,
        "infer_ms_p95": float(np.percentile(policy.ms, 95)) if policy.ms else None,
        "seconds": time.time() - t0,
        "results": results,
    }


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--model", type=Path, required=True)
    ap.add_argument("--episodes", type=int, default=20)
    ap.add_argument("--out", type=Path)
    a = ap.parse_args()
    rep = evaluate(a.model, a.episodes)
    if a.out:
        a.out.write_text(json.dumps(rep, indent=1), encoding="utf-8")
    print(f"Pick & place: {rep['success']}/{rep['episodes']} thành công ({rep['success_rate']:.0%})")


if __name__ == "__main__":
    main()
