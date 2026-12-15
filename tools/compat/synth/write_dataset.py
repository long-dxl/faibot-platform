# SPDX-License-Identifier: Apache-2.0
"""WP-309, bước 2: ghi quỹ đạo tabletop thành dataset LeRobot v3.0 bằng `LeRobotDataset` 0.6.1.

Ảnh là hình vẽ đơn giản nhìn từ trên xuống (bàn, hộp, khối, tay chiếu lên mặt bàn), không phải ảnh render.
Chạy từ tools/compat: `$COMPAT_PYTHON -m synth.write_dataset <thư mục quỹ đạo> <thư mục dataset>`.
"""

from __future__ import annotations

import argparse
import itertools
import json
import shutil
from pathlib import Path
from typing import Any, TypedDict

import numpy as np
from lerobot.datasets.lerobot_dataset import LeRobotDataset
from PIL import Image, ImageDraw

TRAJECTORY_FORMAT = "faibotic-synth/trajectory@1"
REPO_ID = "faibotic/synth-so101-tabletop-v1"
TASK = "Put the four cubes in the box"
ROBOT_TYPE = "so_follower"  # `SOFollower.name` của LeRobot 0.6.1, như lerobot-record ghi
CAMERA = "observation.images.top"
SIZE = 96  # ảnh vuông SIZE x SIZE
# Vùng bàn nhìn thấy (m): x là phía trước tay, y sang trái.
X_RANGE = (-0.08, 0.32)
Y_RANGE = (-0.23, 0.23)

COLORS: dict[str, tuple[int, int, int]] = {
    "red": (220, 50, 47),
    "green": (60, 170, 60),
    "blue": (40, 90, 220),
    "yellow": (235, 200, 30),
}


class Cube(TypedDict):
    color: str
    p: list[float]
    held: bool


class Frame(TypedDict):
    t: float
    state: list[float]
    action: list[float]
    bodies: list[list[float]]
    tcp: list[float]
    cubes: list[Cube]


def features(motors: list[str]) -> dict[str, dict[str, Any]]:
    """Đặc trưng như `hw_to_dataset_features` cho SO-101 follower với một camera."""
    vec = {"dtype": "float32", "shape": (len(motors),), "names": motors}
    return {
        "action": dict(vec),
        "observation.state": dict(vec),
        CAMERA: {"dtype": "video", "shape": (SIZE, SIZE, 3), "names": ["height", "width", "channels"]},
    }


def to_px(x: float, y: float) -> tuple[float, float]:
    """Toạ độ bàn (m) → pixel; phía trước tay hướng lên trên ảnh, y dương sang trái."""
    u = (Y_RANGE[1] - y) / (Y_RANGE[1] - Y_RANGE[0]) * SIZE
    v = (X_RANGE[1] - x) / (X_RANGE[1] - X_RANGE[0]) * SIZE
    return u, v


def render(frame: Frame, scene: dict[str, Any]) -> np.ndarray:
    """Vẽ một khung: tất định, chỉ phụ thuộc dữ liệu khung."""
    img = Image.new("RGB", (SIZE, SIZE), (200, 185, 160))
    d = ImageDraw.Draw(img)
    box = scene["box"]
    half = box["inner"] + box["wall"]
    cx, cy = box["c"]
    a, b = to_px(cx + half, cy + half), to_px(cx - half, cy - half)
    d.rectangle(
        [min(a[0], b[0]), min(a[1], b[1]), max(a[0], b[0]), max(a[1], b[1])], outline=(90, 60, 30), width=2
    )
    scale = SIZE / (X_RANGE[1] - X_RANGE[0])
    # Vẽ khối thấp trước, khối cao (đang được gắp) sau; cạnh to dần theo độ cao để thấy chiều sâu.
    for cube in sorted(frame["cubes"], key=lambda c: c["p"][2]):
        x, y, z = cube["p"]
        u, v = to_px(x, y)
        h = scene["cube"] * (1 + 2 * z) * scale / 2
        d.rectangle([u - h, v - h, u + h, v + h], fill=COLORS[cube["color"]], outline=(30, 30, 30))
    pts = [to_px(p[0], p[1]) for p in frame["bodies"]]
    for (p0, p1), body in zip(itertools.pairwise(pts), frame["bodies"][1:], strict=False):
        shade = int(max(0, min(255, 60 + body[2] * 600)))
        d.line([p0, p1], fill=(shade, shade, shade), width=3)
    u, v = to_px(frame["tcp"][0], frame["tcp"][1])
    r = 2 + 6 * max(0.0, frame["tcp"][2])
    grip = frame["state"][-1]  # gripper 0-100
    d.ellipse([u - r, v - r, u + r, v + r], outline=(255, 255, 255), fill=(int(2.5 * grip), 0, 120))
    return np.asarray(img, dtype=np.uint8)


def load_trajectory(path: Path) -> dict[str, Any]:
    """Đọc một file quỹ đạo do export-trajectories.ts ghi."""
    doc: dict[str, Any] = json.loads(path.read_text(encoding="utf-8"))
    if doc["format"] != TRAJECTORY_FORMAT:
        raise ValueError(f"{path}: format {doc['format']!r}, cần {TRAJECTORY_FORMAT!r}")
    return doc


def write(traj_dir: Path, root: Path, repo_id: str = REPO_ID) -> LeRobotDataset:
    """Ghi mọi episode trong `traj_dir` (theo thứ tự tên file) thành dataset ở `root` (xoá nếu có)."""
    files = sorted(traj_dir.glob("episode_*.json"))
    if not files:
        raise FileNotFoundError(f"không có episode_*.json trong {traj_dir}")
    first = load_trajectory(files[0])
    if root.exists():
        shutil.rmtree(root)
    ds = LeRobotDataset.create(
        repo_id,
        fps=first["fps"],
        features=features(first["motors"]),
        root=root,
        robot_type=ROBOT_TYPE,
        use_videos=True,
        image_writer_threads=0,
    )
    for path in files:
        doc = first if path == files[0] else load_trajectory(path)
        if doc["motors"] != first["motors"] or doc["fps"] != first["fps"]:
            raise ValueError(f"{path}: motors/fps khác episode đầu")
        for frame in doc["frames"]:
            ds.add_frame(
                {
                    "action": np.asarray(frame["action"], dtype=np.float32),
                    "observation.state": np.asarray(frame["state"], dtype=np.float32),
                    CAMERA: render(frame, doc["scene"]),
                    "task": TASK,
                }
            )
        ds.save_episode(parallel_encoding=False)
    ds.finalize()
    return ds


def main() -> None:
    """CLI: ghi dataset từ thư mục quỹ đạo."""
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("trajectories", type=Path)
    ap.add_argument("root", type=Path)
    ap.add_argument("--repo-id", default=REPO_ID)
    args = ap.parse_args()
    ds = write(args.trajectories, args.root, args.repo_id)
    print(f"{ds.meta.total_episodes} episode, {ds.meta.total_frames} khung → {args.root}")


if __name__ == "__main__":
    main()
