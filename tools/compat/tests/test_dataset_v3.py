# SPDX-License-Identifier: Apache-2.0
"""T3.1 (phần không video), WP-302: dataset do writer TS ghi được LeRobotDataset 0.6.1 load và trùng
với dataset LeRobot tự ghi từ cùng dữ liệu (info.json, schema parquet, giá trị từng khung, tasks)."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import numpy as np
import pyarrow.parquet as pq
import pytest
from lerobot.datasets.io_utils import load_tasks
from lerobot.datasets.lerobot_dataset import LeRobotDataset

COLUMNS = ["action", "observation.state", "timestamp", "frame_index", "episode_index", "index", "task_index"]


@pytest.fixture(scope="module")
def pair(ts_cases_dir: Path, tmp_path_factory: pytest.TempPathFactory) -> tuple[Path, Path, dict[str, Any]]:
    """(dataset TS, dataset LeRobot tự ghi cùng dữ liệu, nguồn)."""
    base = ts_cases_dir / "dataset-v3"
    source: dict[str, Any] = json.loads((base / "source.json").read_text(encoding="utf-8"))
    meta = source["meta"]
    ref = tmp_path_factory.mktemp("ref") / "dataset"
    features = {k: {**v, "shape": tuple(v["shape"])} for k, v in meta["features"].items()}
    ds = LeRobotDataset.create(
        meta["repoId"],
        fps=meta["fps"],
        features=features,
        root=ref,
        robot_type=meta["robotType"],
        use_videos=False,
    )
    frames = iter(source["frames"])
    for n, task in source["episodes"]:
        for _ in range(n):
            action, state = next(frames)
            ds.add_frame(
                {
                    "action": np.asarray(action, dtype=np.float32),
                    "observation.state": np.asarray(state, dtype=np.float32),
                    "task": task,
                }
            )
        ds.save_episode()
    ds.finalize()
    return base / "dataset", ref, source


def test_t3_1_core_loads_and_matches_lerobot(pair: tuple[Path, Path, dict[str, Any]]) -> None:
    """LeRobotDataset load được, lặp hết frame, mọi giá trị trùng từng bit với bản LeRobot tự ghi."""
    ts_root, ref_root, source = pair
    ts = LeRobotDataset(source["meta"]["repoId"], root=ts_root)
    ref = LeRobotDataset(source["meta"]["repoId"], root=ref_root)
    assert len(ts) == len(ref) == sum(n for n, _ in source["episodes"])
    assert ts.meta.total_episodes == ref.meta.total_episodes
    for i in range(len(ts)):
        a, b = ts[i], ref[i]
        for col in COLUMNS:
            assert np.array_equal(a[col].numpy(), b[col].numpy()), (i, col)
        assert a["task"] == b["task"]
    print(f"T3.1 lõi: {len(ts)} khung, {ts.meta.total_episodes} episode trùng bản LeRobot")


def test_info_json_matches(pair: tuple[Path, Path, dict[str, Any]]) -> None:
    """info.json trùng khoá và giá trị với bản LeRobot (trừ không có khoá nào khác)."""
    ts_root, ref_root, _ = pair
    ts_info = json.loads((ts_root / "meta/info.json").read_text(encoding="utf-8"))
    ref_info = json.loads((ref_root / "meta/info.json").read_text(encoding="utf-8"))
    assert ts_info == ref_info
    assert list(ts_info) == list(ref_info)


def test_parquet_schemas_match(pair: tuple[Path, Path, dict[str, Any]]) -> None:
    """Schema data trùng (gồm metadata huggingface trừ fingerprint); episodes trùng mọi cột, kể cả stats/*."""
    ts_root, ref_root, _ = pair
    ts_data = pq.read_schema(ts_root / "data/chunk-000/file-000.parquet")
    ref_data = pq.read_schema(ref_root / "data/chunk-000/file-000.parquet")
    assert ts_data.remove_metadata().equals(ref_data.remove_metadata()), (ts_data, ref_data)
    ts_hf = json.loads(ts_data.metadata[b"huggingface"])
    ref_hf = json.loads(ref_data.metadata[b"huggingface"])
    assert ts_hf["info"] == ref_hf["info"]

    ts_ep = pq.read_schema(ts_root / "meta/episodes/chunk-000/file-000.parquet")
    ref_ep = pq.read_schema(ref_root / "meta/episodes/chunk-000/file-000.parquet")
    # WP-304b: cả cột stats/… (tên, thứ tự, kiểu) trùng bản LeRobot.
    assert [(f.name, str(f.type)) for f in ts_ep] == [(f.name, str(f.type)) for f in ref_ep]

    assert load_tasks(ts_root).equals(load_tasks(ref_root))
    assert (
        pq.read_schema(ts_root / "meta/tasks.parquet")
        .remove_metadata()
        .equals(pq.read_schema(ref_root / "meta/tasks.parquet").remove_metadata())
    )


def test_t3_3_stats_match_lerobot(pair: tuple[Path, Path, dict[str, Any]]) -> None:
    """T3.3: stats.json và stats từng episode lệch < 1e-4 so với bản LeRobot tự ghi từ cùng dữ liệu."""
    ts_root, ref_root, _ = pair
    ts = json.loads((ts_root / "meta/stats.json").read_text(encoding="utf-8"))
    ref = json.loads((ref_root / "meta/stats.json").read_text(encoding="utf-8"))
    assert set(ts) == set(ref)
    worst = 0.0
    for key, fs in ref.items():
        assert list(ts[key]) == list(fs), key
        for stat, v in fs.items():
            d = float(np.max(np.abs(np.asarray(ts[key][stat], float) - np.asarray(v, float))))
            assert d < 1e-4, (key, stat, d)
            worst = max(worst, d)
    a = pq.read_table(ts_root / "meta/episodes/chunk-000/file-000.parquet").to_pylist()[0]
    b = pq.read_table(ref_root / "meta/episodes/chunk-000/file-000.parquet").to_pylist()[0]
    for k, v in b.items():
        if k.startswith("stats/"):
            d = float(np.max(np.abs(np.asarray(a[k], float) - np.asarray(v, float))))
            assert d < 1e-4, (k, d)
    print(f"T3.3 lõi: stats lệch lớn nhất {worst:.3g} so với LeRobot")
