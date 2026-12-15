# SPDX-License-Identifier: Apache-2.0
"""T3.1 đủ (WP-303a): dataset 10 episode x 2 camera do writer v3 ghi trong Chrome headless (WebCodecs +
Mediabunny) được LeRobotDataset 0.6.1 load, lặp hết khung, giải mã bằng cả PyAV và torchcodec.

Dataset do tools/spikes/codec/run-t31.sh sinh, đường dẫn qua COMPAT_T31_DIR (chứa `dataset/` và
`result.json`). Không có biến này thì bỏ qua (tools/compat/run.sh không chạy trình duyệt).
"""

from __future__ import annotations

import json
import os
from pathlib import Path
from typing import Any

import numpy as np
import pyarrow.parquet as pq
import pytest
from lerobot.datasets.lerobot_dataset import LeRobotDataset
from lerobot.datasets.video_utils import get_video_duration_in_s, get_video_info

from faibotic_compat.video_gate import check

CAMERAS = ("observation.images.up", "observation.images.side")
STREAM_KEYS = ("video.height", "video.width", "video.codec", "video.pix_fmt", "video.fps", "video.channels")


@pytest.fixture(scope="module")
def t31() -> tuple[Path, dict[str, Any]]:
    raw = os.environ.get("COMPAT_T31_DIR", "")
    if raw == "":
        pytest.skip("chưa có COMPAT_T31_DIR: chạy tools/spikes/codec/run-t31.sh")
    base = Path(raw)
    result = json.loads((base / "result.json").read_text(encoding="utf-8"))
    assert "error" not in result, result.get("error")
    return base / "dataset", result


@pytest.mark.parametrize("backend", ["pyav", "torchcodec"])
def test_t3_1_loads_iterates_decodes(t31: tuple[Path, dict[str, Any]], backend: str) -> None:
    """LeRobotDataset load, lặp hết khung, ảnh giải mã đúng cỡ, action/state trùng từng bit với nguồn."""
    root, result = t31
    src = result["source"]
    ds = LeRobotDataset(src["meta"]["repoId"], root=root, video_backend=backend)
    total = sum(n for n, _ in src["episodes"])
    # T3.1: 10 episode như yêu cầu; T3.6 (run-t36.sh, có `phase`): 7 episode sau khôi phục và ghi tiếp.
    want = 7 if "phase" in result["request"] else result["request"].get("episodes", 10)
    assert ds.meta.total_episodes == len(src["episodes"]) == want
    assert len(ds) == total == len(src["frames"])
    for i in range(len(ds)):
        item = ds[i]
        action, state = src["frames"][i]
        assert np.array_equal(item["action"].numpy(), np.asarray(action, dtype=np.float32)), i
        assert np.array_equal(item["observation.state"].numpy(), np.asarray(state, dtype=np.float32)), i
        for cam in CAMERAS:
            img = item[cam]
            assert tuple(img.shape) == (3, 480, 640), (i, cam, tuple(img.shape))
            assert float(img.min()) >= 0.0
            assert float(img.max()) <= 1.0
    print(f"T3.1 ({backend}): {len(ds)} khung, {ds.meta.total_episodes} episode, 2 camera")


def test_every_mp4_passes_video_gate(t31: tuple[Path, dict[str, Any]]) -> None:
    """Mỗi mp4: PyAV = torchcodec = số hàng parquet của episode, keyframe g=2, ts i/fps (cổng T3.0)."""
    root, result = t31
    eps = pq.read_table(root / "meta/episodes").to_pylist()
    assert len(eps) == len(result["source"]["episodes"])
    for ep in eps:
        for cam in CAMERAS:
            path = root / (
                f"videos/{cam}/chunk-{ep[f'videos/{cam}/chunk_index']:03d}/"
                f"file-{ep[f'videos/{cam}/file_index']:03d}.mp4"
            )
            r = check(path, 30, 2)
            assert r["ok"], (path, r["problems"])
            assert r["frames"] == ep["length"], (path, r["frames"], ep["length"])
            assert ep[f"videos/{cam}/from_timestamp"] == 0.0
            assert ep[f"videos/{cam}/to_timestamp"] == pytest.approx(get_video_duration_in_s(path), abs=1e-9)


def test_info_video_block_matches_get_video_info(t31: tuple[Path, dict[str, Any]]) -> None:
    """Khối `info` trong info.json trùng phần `get_video_info` đọc từ file (codec thật, cỡ, fps, pix_fmt)."""
    root, result = t31
    info = json.loads((root / "meta/info.json").read_text(encoding="utf-8"))
    codec = result["request"]["codec"]
    for cam in CAMERAS:
        block = info["features"][cam]["info"]
        probed = get_video_info(root / f"videos/{cam}/chunk-000/file-000.mp4")
        for key in STREAM_KEYS:
            assert block[key] == probed[key], (cam, key, block[key], probed[key])
        assert block["has_audio"] is probed["has_audio"] is False
        assert block["video.codec"] == codec
        assert list(block)[:7] == list(probed)[:7]
