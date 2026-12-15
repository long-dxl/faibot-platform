# SPDX-License-Identifier: Apache-2.0
"""WP-307: chuyển mã H.264 → AV1 (faibotic_compat.transcode) và T3.2 (`lerobot-dataset-viz` mở được).

Dataset H.264 nguồn do LeRobot 0.6.1 tự ghi (`rgb_encoder` h264) để test chạy không cần trình duyệt; thêm
dataset do Studio ghi trong Chrome khi có COMPAT_T36_DIR (tools/spikes/codec/run-t36.sh).
T3.2 cần `rerun-sdk` (extra `dataset-viz` của lerobot); thiếu thì bỏ qua và báo rõ.
"""

from __future__ import annotations

import importlib.util
import json
import os
import shutil
import subprocess
import sys
from pathlib import Path

import numpy as np
import pytest
from lerobot.configs.video import RGBEncoderConfig
from lerobot.datasets.lerobot_dataset import LeRobotDataset
from lerobot.datasets.video_utils import get_video_info

from faibotic_compat.transcode import transcode_dataset
from faibotic_compat.video_gate import check

W, H, FPS = 128, 96, 30
EPISODES = (20, 13)
CAM = "observation.images.up"
REPO = "faibotic/transcode-src"


def _image(ep: int, i: int) -> np.ndarray:
    """Ảnh tất định: gradient trôi và một khối di chuyển."""
    y, x = np.mgrid[0:H, 0:W]
    img = np.stack([(x * 2 + i * 3) % 256, (y * 2 + ep * 40) % 256, ((x + y + i * 5) // 2) % 256], axis=-1)
    img[10:30, (i * 4) % (W - 20) : (i * 4) % (W - 20) + 20] = (230, 40, 40)
    return img.astype(np.uint8)


@pytest.fixture(scope="module")
def h264_dataset(tmp_path_factory: pytest.TempPathFactory) -> Path:
    root = tmp_path_factory.mktemp("h264") / "ds"
    ds = LeRobotDataset.create(
        REPO,
        fps=FPS,
        root=root,
        robot_type="so_follower",
        features={
            "action": {"dtype": "float32", "shape": (2,), "names": ["a.pos", "b.pos"]},
            CAM: {"dtype": "video", "shape": (H, W, 3), "names": ["height", "width", "channels"]},
        },
        rgb_encoder=RGBEncoderConfig(vcodec="h264"),
    )
    for ep, n in enumerate(EPISODES):
        for i in range(n):
            ds.add_frame({"action": np.asarray([ep, i], dtype=np.float32), CAM: _image(ep, i), "task": "t"})
        ds.save_episode()
    ds.finalize()
    info = json.loads((root / "meta/info.json").read_text(encoding="utf-8"))
    assert info["features"][CAM]["info"]["video.codec"] == "h264"
    return root


def _videos(root: Path) -> list[Path]:
    return sorted((root / "videos").rglob("*.mp4"))


@pytest.mark.parametrize("backend", ["pyav", "torchcodec"])
def test_transcode_h264_to_av1_loads_and_matches(h264_dataset: Path, tmp_path: Path, backend: str) -> None:
    dst = tmp_path / "av1"
    summary = transcode_dataset(h264_dataset, dst)
    assert summary["frames"] == sum(EPISODES)
    info = json.loads((dst / "meta/info.json").read_text(encoding="utf-8"))
    block = info["features"][CAM]["info"]
    probed = get_video_info(_videos(dst)[0])
    assert block["video.codec"] == probed["video.codec"] == "av1"
    assert block["video.pix_fmt"] == "yuv420p"
    assert block["video.g"] == 2
    for mp4 in _videos(dst):
        r = check(mp4, FPS, 2)
        assert r["ok"], (mp4, r["problems"])
    src = LeRobotDataset(REPO, root=h264_dataset, video_backend=backend)
    out = LeRobotDataset(REPO, root=dst, video_backend=backend)
    assert len(src) == len(out) == sum(EPISODES)
    worst = 0.0
    for i in range(len(out)):
        a, b = src[i], out[i]
        assert np.array_equal(a["action"].numpy(), b["action"].numpy())
        assert int(a["frame_index"]) == int(b["frame_index"])
        worst = max(worst, float((a[CAM] - b[CAM]).abs().mean()))
    # Lệch trung bình mỗi khung (ảnh 0..1) giữa giải mã H.264 và AV1, crf 30 [ngưỡng tạm].
    assert worst < 0.05, worst
    print(f"chuyển mã ({backend}): {summary}, lệch trung bình lớn nhất mỗi khung {worst:.4f}")


def test_transcode_studio_dataset(tmp_path: Path) -> None:
    """Dataset Studio ghi trong Chrome (H.264, có thể yuvj420p) chuyển sang AV1 vẫn load được."""
    raw = os.environ.get("COMPAT_T36_DIR", "")
    if raw == "":
        pytest.skip("chưa có COMPAT_T36_DIR: chạy tools/spikes/codec/run-t36.sh")
    src = Path(raw) / "dataset"
    dst = tmp_path / "av1"
    summary = transcode_dataset(src, dst)
    info = json.loads((src / "meta/info.json").read_text(encoding="utf-8"))
    a = LeRobotDataset(info.get("repo_id", "faibotic/t36-crash"), root=src)
    b = LeRobotDataset(info.get("repo_id", "faibotic/t36-crash"), root=dst)
    assert len(a) == len(b)
    for i in (0, len(b) // 2, len(b) - 1):
        for key in a.meta.video_keys:
            assert float((a[i][key] - b[i][key]).abs().mean()) < 0.05
    print(f"chuyển mã dataset Studio: {summary}")


def _viz(root: Path, out: Path, repo: str = REPO, episode: int = 1) -> Path:
    exe = shutil.which("lerobot-dataset-viz") or str(Path(sys.executable).with_name("lerobot-dataset-viz"))
    out.mkdir(parents=True, exist_ok=True)
    subprocess.run(
        [exe, "--repo-id", repo, "--root", str(root), "--episode-index", str(episode), "--save", "1",
         "--output-dir", str(out), "--num-workers", "0"],
        check=True,
        timeout=600,
    )  # fmt: skip
    files = list(out.glob("*.rrd"))
    assert len(files) == 1, files
    assert files[0].stat().st_size > 0
    return files[0]


def test_t3_2_dataset_viz_opens_h264_and_av1(h264_dataset: Path, tmp_path: Path) -> None:
    """T3.2: lerobot-dataset-viz mở được dataset H.264 (như Studio ghi) và bản AV1, ghi file .rrd."""
    if importlib.util.find_spec("rerun") is None:
        pytest.skip("thiếu rerun-sdk (extra lerobot[dataset-viz]): T3.2 chưa chạy được ở môi trường này")
    av1 = tmp_path / "av1"
    transcode_dataset(h264_dataset, av1)
    for name, root in (("h264", h264_dataset), ("av1", av1)):
        rrd = _viz(root, tmp_path / f"rrd-{name}")
        print(f"T3.2 {name}: {rrd.name} {rrd.stat().st_size} byte")


def test_t3_2_dataset_viz_opens_ts_written_episode(ts_cases_dir: Path, tmp_path: Path) -> None:
    """T3.2 trên episode do writer TS ghi (ghi tiếp dataset LeRobot Python, khôi phục sau crash, trên đĩa)."""
    if importlib.util.find_spec("rerun") is None:
        pytest.skip("thiếu rerun-sdk (extra lerobot[dataset-viz]): T3.2 chưa chạy được ở môi trường này")
    base = ts_cases_dir / "dataset-v3-python-disk"
    source = json.loads((base / "source.json").read_text(encoding="utf-8"))
    for ep in (2, 4):
        rrd = _viz(base / "dataset", tmp_path / f"rrd-{ep}", source["repoId"], ep)
        print(f"T3.2 writer TS, episode {ep}: {rrd.name} {rrd.stat().st_size} byte")
