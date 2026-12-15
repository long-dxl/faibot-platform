# SPDX-License-Identifier: Apache-2.0
"""TM.13: dataset Faibot M1 v0.5 (15 khớp, 3 camera, mp4 H.264) do writer TS ghi được LeRobotDataset nạp.

Ca do `packages/lerobot-compat/test/m1-dataset.test.ts` ghi vào COMPAT_CASES_DIR/m1-dataset (mp4 qua ffmpeg
vì Node không có WebCodecs; parquet, meta, stats là của writer TS). Đối chiếu với một dataset LeRobot
Python tự ghi từ cùng khung và cùng ảnh (`LeRobotDataset.create` + `add_frame` + `save_episode`,
codec mặc định AV1; H.264 của LeRobot 0.6.1 hỏng khi ghép mp4 ở `concatenate_video_files`):
- nạp, lặp hết khung bằng PyAV và torchcodec: action/state trùng từng bit, ảnh đúng cỡ từng camera;
- `robot_type`, `fps`, `features` (shape, names đúng thứ tự `spec.all_joint_names()`) trùng bản LeRobot;
- schema parquet data và meta/episodes trùng (kể cả cột videos/* và stats/*);
- stats cột số (action, state, timestamp, chỉ số) trùng từng bit; stats ảnh trong dung sai của T3.3.
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import numpy as np
import pyarrow.parquet as pq
import pytest
from lerobot.datasets.lerobot_dataset import LeRobotDataset

from faibotic_compat.video_gate import check
from tests.test_dataset_v3_stats import IMAGE_TOL, pattern

# Thứ tự `spec.all_joint_names()` của SDK M1 (tay trái, tay phải, lift), viết tay làm trọng tài.
SPEC_ORDER = [
    *(f"left_{j}" for j in ("pan", "shoulder", "elbow", "wrist_flex", "wrist_yaw", "wrist_roll", "gripper")),
    *(f"right_{j}" for j in ("pan", "shoulder", "elbow", "wrist_flex", "wrist_yaw", "wrist_roll", "gripper")),
    "lift",
]
NAMES = [f"{j}.pos" for j in SPEC_ORDER]
CAMERAS = {
    "observation.images.head": (48, 64),
    "observation.images.left_wrist": (32, 48),
    "observation.images.right_wrist": (32, 48),
}
VECTORS = ("action", "observation.state")
NUMERIC = (*VECTORS, "timestamp", "frame_index", "episode_index", "index", "task_index")


@pytest.fixture(scope="module")
def case(ts_cases_dir: Path, tmp_path_factory: pytest.TempPathFactory) -> tuple[Path, Path, dict[str, Any]]:
    """(dataset TS, dataset LeRobot tự ghi cùng khung và ảnh, nguồn)."""
    base = ts_cases_dir / "m1-dataset"
    source: dict[str, Any] = json.loads((base / "source.json").read_text(encoding="utf-8"))
    meta = source["meta"]
    ref = tmp_path_factory.mktemp("m1-ref") / "dataset"
    features = {k: {**v, "shape": tuple(v["shape"])} for k, v in meta["features"].items()}
    ds = LeRobotDataset.create(
        meta["repoId"],
        fps=meta["fps"],
        features=features,
        root=ref,
        robot_type=meta["robotType"],
        use_videos=True,
        image_writer_threads=0,
    )
    frames = iter(source["frames"])
    for ep, (n, task) in enumerate(source["episodes"]):
        for i in range(n):
            action, state = next(frames)
            item: dict[str, Any] = {
                "action": np.asarray(action, dtype=np.float32),
                "observation.state": np.asarray(state, dtype=np.float32),
                "task": task,
            }
            for j, key in enumerate(source["cameras"]):
                h, w = CAMERAS[key]
                item[key] = pattern(w, h, source["seeds"][ep][j][i])
            ds.add_frame(item)
        ds.save_episode(parallel_encoding=False)
    ds.finalize()
    return base / "dataset", ref, source


@pytest.mark.parametrize("backend", ["pyav", "torchcodec"])
def test_tm13_loads_iterates_decodes(case: tuple[Path, Path, dict[str, Any]], backend: str) -> None:
    """LeRobotDataset 0.6.1 nạp, lặp hết khung; action/state trùng từng bit; ảnh 3 camera đúng cỡ."""
    root, _, source = case
    ds = LeRobotDataset(source["meta"]["repoId"], root=root, video_backend=backend)
    assert ds.meta.robot_type == "faibot_m1"
    assert ds.fps == ds.meta.fps == 30
    assert ds.meta.total_episodes == len(source["episodes"])
    assert len(ds) == sum(n for n, _ in source["episodes"]) == len(source["frames"])
    for key in VECTORS:
        assert ds.features[key]["shape"] == (15,)
        assert ds.features[key]["names"] == NAMES
    assert ds.meta.camera_keys == list(CAMERAS)
    for i in range(len(ds)):
        item = ds[i]
        action, state = source["frames"][i]
        assert item["action"].numpy().tobytes() == np.asarray(action, np.float32).tobytes(), i
        assert item["observation.state"].numpy().tobytes() == np.asarray(state, np.float32).tobytes(), i
        for key, (h, w) in CAMERAS.items():
            img = item[key]
            assert tuple(img.shape) == (3, h, w), (i, key, tuple(img.shape))
            assert 0.0 <= float(img.min()) <= float(img.max()) <= 1.0
    print(f"TM.13 ({backend}): {len(ds)} khung, {ds.meta.total_episodes} episode, 15 khớp, 3 camera")


def test_tm13_info_matches_lerobot(case: tuple[Path, Path, dict[str, Any]]) -> None:
    """info.json trùng bản LeRobot tự ghi, trừ khối `info` của video (bản LeRobot mã hoá AV1 mặc định, ghi
    thêm cấu hình bộ mã hoá); trong khối đó cỡ ảnh, fps, số kênh trùng."""
    ts_root, ref_root, _ = case
    ts = json.loads((ts_root / "meta/info.json").read_text(encoding="utf-8"))
    ref = json.loads((ref_root / "meta/info.json").read_text(encoding="utf-8"))
    assert list(ts) == list(ref)
    assert list(ts["features"]) == list(ref["features"])
    for key in CAMERAS:
        a, b = ts["features"][key].pop("info"), ref["features"][key].pop("info")
        for k in ("video.height", "video.width", "video.fps", "video.channels"):
            assert a[k] == b[k], (key, k, a[k], b[k])
    assert ts == ref
    assert ts["robot_type"] == "faibot_m1"
    assert ts["features"]["action"]["names"] == ts["features"]["observation.state"]["names"] == NAMES


def test_tm13_parquet_schemas_match(case: tuple[Path, Path, dict[str, Any]]) -> None:
    """Schema data (gồm metadata huggingface) và cột meta/episodes (gồm videos/*, stats/*) trùng LeRobot."""
    ts_root, ref_root, _ = case
    ts_data = pq.read_schema(ts_root / "data/chunk-000/file-000.parquet")
    ref_data = pq.read_schema(ref_root / "data/chunk-000/file-000.parquet")
    assert ts_data.remove_metadata().equals(ref_data.remove_metadata()), (ts_data, ref_data)
    ts_hf = json.loads(ts_data.metadata[b"huggingface"])
    ref_hf = json.loads(ref_data.metadata[b"huggingface"])
    assert ts_hf["info"] == ref_hf["info"]
    ts_ep = pq.read_schema(ts_root / "meta/episodes/chunk-000/file-000.parquet")
    ref_ep = pq.read_schema(ref_root / "meta/episodes/chunk-000/file-000.parquet")
    assert [(f.name, str(f.type)) for f in ts_ep] == [(f.name, str(f.type)) for f in ref_ep]


def _episode_rows(root: Path) -> list[dict[str, Any]]:
    files = sorted((root / "meta/episodes").rglob("*.parquet"))
    rows = [r for p in files for r in pq.read_table(p).to_pylist()]
    return sorted(rows, key=lambda r: r["episode_index"])


def _diff(a: object, b: object) -> float:
    x, y = np.asarray(a, np.float64), np.asarray(b, np.float64)
    assert x.shape == y.shape, (x.shape, y.shape)
    return float(np.max(np.abs(x - y))) if x.size else 0.0


def test_tm13_stats_match_lerobot(case: tuple[Path, Path, dict[str, Any]]) -> None:
    """stats.json và stats/* từng episode: cột số trùng từng bit với LeRobot; ảnh trong dung sai T3.3."""
    ts_root, ref_root, _ = case
    ts = json.loads((ts_root / "meta/stats.json").read_text(encoding="utf-8"))
    ref = json.loads((ref_root / "meta/stats.json").read_text(encoding="utf-8"))
    # Thứ tự khoá của stats.json không cố định ở LeRobot (`aggregate_stats` gộp qua set); so tập khoá.
    assert set(ts) == set(ref)
    worst_img = 0.0
    for key, fs in ref.items():
        assert list(ts[key]) == list(fs), key
        for stat, v in fs.items():
            if key in NUMERIC:
                assert ts[key][stat] == v, (key, stat)
            elif stat != "count":
                kind = "q" if stat.startswith("q") else stat
                d = _diff(ts[key][stat], v)
                assert d <= IMAGE_TOL[kind], (key, stat, d)
                worst_img = max(worst_img, d)
    assert ts["action"]["count"] == [sum(r["length"] for r in _episode_rows(ts_root))]
    for a, b in zip(_episode_rows(ts_root), _episode_rows(ref_root), strict=True):
        for k, v in b.items():
            if not k.startswith("stats/"):
                continue
            key = k[len("stats/") :].rsplit("/", 1)[0]
            if key in NUMERIC:
                assert np.asarray(a[k], np.float64).tobytes() == np.asarray(v, np.float64).tobytes(), k
            elif not k.endswith("/count"):
                stat = k.rsplit("/", 1)[1]
                assert _diff(a[k], v) <= IMAGE_TOL["q" if stat.startswith("q") else stat], k
    print(f"TM.13 stats: cột số trùng từng bit; ảnh lệch lớn nhất {worst_img:.4f}")


def test_tm13_mp4_pass_video_gate(case: tuple[Path, Path, dict[str, Any]]) -> None:
    """Mỗi mp4: số khung = độ dài episode, keyframe g=2, timestamp i/fps (cổng T3.0)."""
    root, _, _ = case
    for ep in _episode_rows(root):
        for key in CAMERAS:
            path = root / (
                f"videos/{key}/chunk-{ep[f'videos/{key}/chunk_index']:03d}/file-{ep[f'videos/{key}/file_index']:03d}.mp4"
            )
            r = check(path, 30, 2)
            assert r["ok"], (path, r["problems"])
            assert r["frames"] == ep["length"], (path, r["frames"], ep["length"])
