# SPDX-License-Identifier: Apache-2.0
"""Kiểm một dataset do Studio ghi (TD.1, T2.9h): LeRobotDataset 0.6.1 load, lặp hết khung, giải mã video.

Dùng: python -m faibotic_compat.load_dataset <thư mục dataset> --repo-id <ns/tên> --episodes <n>
In một dòng JSON; mã thoát khác 0 khi không đạt.
"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path
from typing import Any

from lerobot.datasets.lerobot_dataset import LeRobotDataset


def check(root: Path, repo_id: str, episodes: int, backend: str) -> dict[str, Any]:
    """Load bằng một backend video, lặp hết khung, kiểm cỡ ảnh và giá trị hữu hạn."""
    ds = LeRobotDataset(repo_id, root=root, video_backend=backend)
    problems: list[str] = []
    if ds.meta.total_episodes != episodes:
        problems.append(f"total_episodes {ds.meta.total_episodes} != {episodes}")
    cams = list(ds.meta.camera_keys)
    for i in range(len(ds)):
        item = ds[i]
        for key in ("action", "observation.state"):
            if not bool(item[key].isfinite().all()):
                problems.append(f"khung {i}: {key} không hữu hạn")
        for cam in cams:
            shape = tuple(item[cam].shape)
            if len(shape) != 3 or shape[0] != 3:
                problems.append(f"khung {i}: {cam} shape {shape}")
        if len(problems) > 5:
            break
    return {"backend": backend, "frames": len(ds), "cameras": cams, "problems": problems}


def main() -> int:
    """CLI."""
    ap = argparse.ArgumentParser()
    ap.add_argument("root", type=Path)
    ap.add_argument("--repo-id", required=True)
    ap.add_argument("--episodes", type=int, required=True)
    a = ap.parse_args()
    results = [check(a.root, a.repo_id, a.episodes, b) for b in ("pyav", "torchcodec")]
    ok = all(not r["problems"] and r["frames"] > 0 and r["cameras"] for r in results)
    print(json.dumps({"ok": ok, "results": results}, ensure_ascii=False))
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
