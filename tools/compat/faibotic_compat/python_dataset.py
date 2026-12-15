# SPDX-License-Identifier: Apache-2.0
"""Dataset v3 nhỏ do LeRobot 0.6.1 tự ghi (nhiều episode một file), làm fixture chiều Python → TS cho
khôi phục và ghi tiếp (WP-305b): `tools/compat/fixtures/dataset_v3_python/`.

Giá trị trùng `packages/lerobot-compat/test/recovery.test.ts` (PLAN, `frame`): khung toàn cục k có
`action = [k, -k]`, `observation.state = [k/2, 2k]`. Không camera để fixture nhỏ.
"""

from __future__ import annotations

import shutil
from pathlib import Path

import numpy as np

REPO_ID = "faibotic/python-src"
FPS = 30
# [số khung, task] mỗi episode; tên task khác nhau để kiểm task_index.
PLAN: tuple[tuple[int, str], ...] = ((4, "Pick"), (2, "Place"), (3, "Pick"))
NAME = "dataset_v3_python"


def write_python_dataset(root: Path) -> Path:
    """Ghi dataset vào `root` (xoá nếu đã có) bằng `LeRobotDataset.create`; trả `root`."""
    from lerobot.datasets.lerobot_dataset import LeRobotDataset

    if root.exists():
        shutil.rmtree(root)
    ds = LeRobotDataset.create(
        REPO_ID,
        fps=FPS,
        root=root,
        robot_type="so_follower",
        features={
            "action": {"dtype": "float32", "shape": (2,), "names": ["a.pos", "b.pos"]},
            "observation.state": {"dtype": "float32", "shape": (2,), "names": ["a.pos", "b.pos"]},
        },
        use_videos=False,
    )
    k = 0
    for n, task in PLAN:
        for _ in range(n):
            ds.add_frame(
                {
                    "action": np.asarray([k, -k], dtype=np.float32),
                    "observation.state": np.asarray([k / 2, k * 2], dtype=np.float32),
                    "task": task,
                }
            )
            k += 1
        ds.save_episode()
    ds.finalize()
    return root
