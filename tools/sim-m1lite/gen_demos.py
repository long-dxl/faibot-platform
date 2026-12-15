# SPDX-License-Identifier: Apache-2.0
"""Sinh dataset demo Pick & place trạm bàn bằng chuyên gia, ghi LeRobotDataset v3 bằng chính LeRobot 0.6.1.

Mỗi khung: ảnh và `observation.state` đọc trước khi áp action, `action` là đích chuyên gia gửi ở khung
đó. Episode chuyên gia thất bại bị bỏ (không ghi), seed kế tiếp được thử; in số thử và số đạt.

    python gen_demos.py --root out/dataset --episodes 40
"""

from __future__ import annotations

import argparse
import json
import shutil
import time
from pathlib import Path
from typing import Any

import numpy as np

from env import CAMERAS, FEATURES, FPS, ROBOT_TYPE, TASK, H, PickPlaceEnv, W
from expert import Expert

REPO_ID = "faibotic/sim-m1lite-tram-ban-pickplace"


def features() -> dict[str, dict[str, Any]]:
    """Như `hw_to_dataset_features` của LeRobot cho robot 12 khớp + 3 camera."""
    names = list(FEATURES)
    out: dict[str, dict[str, Any]] = {
        "action": {"dtype": "float32", "shape": (len(names),), "names": names},
        "observation.state": {"dtype": "float32", "shape": (len(names),), "names": names},
    }
    for cam in CAMERAS:
        out[f"observation.images.{cam}"] = {
            "dtype": "video",
            "shape": (H, W, 3),
            "names": ["height", "width", "channels"],
        }
    return out


def run_expert(
    env: PickPlaceEnv, expert: Expert, seed: int, record: bool
) -> tuple[bool, list[dict[str, Any]]]:
    obs = env.reset(seed, expert.home())
    frames = []
    for a in expert.actions():
        if record:
            frames.append({**obs, "action": a, "task": TASK})
        obs = env.step(a) if record else (env.apply(a) or {})
    return env.success(), frames


def generate(root: Path, episodes: int, seed0: int = 0, max_tries: int | None = None) -> dict[str, Any]:
    from lerobot.datasets.lerobot_dataset import LeRobotDataset

    if root.exists():
        shutil.rmtree(root)
    env = PickPlaceEnv()
    expert = Expert(env)
    ds = LeRobotDataset.create(
        REPO_ID,
        fps=FPS,
        features=features(),
        root=root,
        robot_type=ROBOT_TYPE,
        use_videos=True,
        image_writer_threads=0,
    )
    t0 = time.time()
    tries = ok = 0
    limit = max_tries if max_tries is not None else episodes * 3
    seed = seed0
    while ok < episodes and tries < limit:
        tries += 1
        success, frames = run_expert(env, expert, seed, record=True)
        seed += 1
        if not success:
            continue
        for f in frames:
            ds.add_frame(f)
        ds.save_episode(parallel_encoding=False)
        ok += 1
    ds.finalize()
    rep = {"episodes": ok, "tries": tries, "expert_success": ok / max(tries, 1), "seconds": time.time() - t0}
    (root / "gen-report.json").write_text(json.dumps(rep, indent=1), encoding="utf-8")
    if ok < episodes:
        raise RuntimeError(f"chuyên gia chỉ đạt {ok}/{tries}")
    return rep


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--root", type=Path, required=True)
    ap.add_argument("--episodes", type=int, default=40)
    ap.add_argument("--seed", type=int, default=0)
    a = ap.parse_args()
    print(json.dumps(generate(a.root, a.episodes, a.seed)))


if __name__ == "__main__":
    np.set_printoptions(precision=3, suppress=True)
    main()
