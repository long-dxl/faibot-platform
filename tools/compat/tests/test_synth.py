# SPDX-License-Identifier: Apache-2.0
"""T3.10: dataset tổng hợp bản 1 (cảnh tabletop, ghi bằng LeRobotDataset 0.6.1).

Đòi: 20-50 episode, dưới 50 MB, `LeRobotDataset` load được và lặp hết frame bằng cả torchcodec lẫn PyAV,
sinh lại với cùng seed cho cùng dữ liệu (cùng file quỹ đạo, cùng hàng parquet, cùng khung ảnh giải mã).
"""

from __future__ import annotations

import os
import subprocess
from pathlib import Path

import av
import numpy as np
import pytest
import torch
from lerobot.datasets.lerobot_dataset import LeRobotDataset

from synth.write_dataset import CAMERA, REPO_ID, write

HERE = Path(__file__).resolve().parent.parent
EXPORT = HERE / "synth" / "export-trajectories.ts"
# Test dùng 20 episode (cận dưới của T3.10) cho nhanh; build.sh mặc định 30, cùng mã ghi.
EPISODES = int(os.environ.get("SYNTH_EPISODES", "20"))
CHECK_REPRO = 3  # số episode đầu sinh lại để so


def export(out: Path, episodes: int, seed: int = 1) -> Path:
    """Chạy bước Node (cảnh tabletop) và trả thư mục quỹ đạo."""
    subprocess.run(["node", str(EXPORT), str(out), str(episodes), str(seed)], check=True)
    return out


@pytest.fixture(scope="module")
def full(tmp_path_factory: pytest.TempPathFactory) -> tuple[Path, Path]:
    """Bộ đủ: (thư mục quỹ đạo, thư mục dataset)."""
    base = tmp_path_factory.mktemp("synth")
    traj = export(base / "trajectories", EPISODES)
    write(traj, base / "dataset")
    return traj, base / "dataset"


def decode_frames(path: Path) -> np.ndarray:
    """Mọi khung của một mp4 (RGB) bằng PyAV."""
    with av.open(str(path)) as c:
        return np.stack([f.to_ndarray(format="rgb24") for f in c.decode(video=0)])


def test_t3_10_size_and_count(full: tuple[Path, Path]) -> None:
    """20-50 episode, cả bộ dưới 50 MB."""
    _, root = full
    ds = LeRobotDataset(REPO_ID, root=root, video_backend="pyav")
    size = sum(p.stat().st_size for p in root.rglob("*") if p.is_file())
    print(f"T3.10: {ds.meta.total_episodes} episode, {ds.meta.total_frames} khung, {size / 1e6:.2f} MB")
    assert 20 <= ds.meta.total_episodes <= 50
    assert size < 50e6
    assert ds.meta.info.codebase_version == "v3.0"
    assert ds.meta.robot_type == "so_follower"


@pytest.mark.parametrize("backend", ["torchcodec", "pyav"])
def test_t3_10_load_and_iterate_all_frames(full: tuple[Path, Path], backend: str) -> None:
    """Load bằng LeRobotDataset và lặp hết frame, ảnh giải mã được, timestamp đúng nhịp 30 fps."""
    _, root = full
    ds = LeRobotDataset(REPO_ID, root=root, video_backend=backend)
    n = 0
    for item in torch.utils.data.DataLoader(ds, batch_size=256, num_workers=0):
        img = item[CAMERA]
        assert img.shape[1:] == (3, 96, 96)
        assert torch.allclose(item["timestamp"], item["frame_index"].float() / ds.fps, atol=1e-4)
        n += img.shape[0]
    assert n == ds.meta.total_frames == len(ds)


def test_t3_10_same_seed_same_data(full: tuple[Path, Path], tmp_path: Path) -> None:
    """Sinh lại CHECK_REPRO episode đầu với cùng seed: quỹ đạo trùng từng byte, dữ liệu và ảnh trùng."""
    traj_full, root_full = full
    traj = export(tmp_path / "trajectories", CHECK_REPRO)
    for p in sorted(traj.glob("episode_*.json")):
        assert p.read_bytes() == (traj_full / p.name).read_bytes(), p.name
    write(traj, tmp_path / "dataset")
    a = LeRobotDataset(REPO_ID, root=root_full, video_backend="pyav")
    b = LeRobotDataset(REPO_ID, root=tmp_path / "dataset", video_backend="pyav")
    cols = ["action", "observation.state", "timestamp", "frame_index", "episode_index", "index", "task_index"]
    rows_a = a.hf_dataset.select(range(len(b))).with_format("numpy")
    rows_b = b.hf_dataset.with_format("numpy")
    for col in cols:
        np.testing.assert_array_equal(np.asarray(rows_a[col]), np.asarray(rows_b[col]), err_msg=col)
    for ep in range(CHECK_REPRO):
        ia, ib = a.meta.episodes[ep], b.meta.episodes[ep]
        assert ia["length"] == ib["length"]
    vid_a = decode_frames(a.root / a.meta.get_video_file_path(0, CAMERA))
    vid_b = decode_frames(b.root / b.meta.get_video_file_path(0, CAMERA))
    np.testing.assert_array_equal(vid_a[: len(vid_b)], vid_b)
