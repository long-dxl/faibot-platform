# SPDX-License-Identifier: Apache-2.0
"""T3.6 (phần Node), WP-305b: dataset chết giữa lúc lưu episode, khôi phục rồi ghi tiếp bằng writer TS
vẫn được LeRobotDataset 0.6.1 load, lặp hết frame, mọi giá trị đúng nguồn, chỉ số liền nhau."""

from __future__ import annotations

import json
import os
import re
from pathlib import Path
from typing import Any

import numpy as np
import pytest
from lerobot.datasets.lerobot_dataset import LeRobotDataset


def test_t3_6_recovered_dataset_loads(ts_cases_dir: Path) -> None:
    base = ts_cases_dir / "dataset-v3-recovered"
    source: dict[str, Any] = json.loads((base / "source.json").read_text(encoding="utf-8"))
    assert source["recovery"]["state"] == "recovered"
    assert source["recovery"]["lostEpisode"] == 1
    root = base / "dataset"
    assert not (root / ".faibotic" / "open.json").exists()
    ds = LeRobotDataset(source["meta"]["repoId"], root=root)
    episodes = source["episodes"]
    assert ds.meta.total_episodes == len(episodes)
    assert len(ds) == sum(n for n, _ in episodes) == len(source["frames"])
    k = 0
    for ep, (n, task) in enumerate(episodes):
        for i in range(n):
            item = ds[k]
            action, state = source["frames"][k]
            assert int(item["episode_index"]) == ep
            assert int(item["frame_index"]) == i
            assert int(item["index"]) == k
            assert item["task"] == task
            f32 = np.float32
            np.testing.assert_array_equal(item["action"].numpy(), np.asarray(action, dtype=f32))
            np.testing.assert_array_equal(item["observation.state"].numpy(), np.asarray(state, dtype=f32))
            k += 1


def test_t3_6_browser_kill_recovered() -> None:
    """T3.6 trong Chrome thật (tools/spikes/codec/run-t36.sh, COMPAT_T36_DIR): giết trình duyệt giữa
    episode 6, mở lại thì 5 episode đầu còn nguyên, episode 6 bị loại, không sót đánh dấu hay file tạm."""
    raw = os.environ.get("COMPAT_T36_DIR", "")
    if raw == "":
        pytest.skip("chưa có COMPAT_T36_DIR: chạy tools/spikes/codec/run-t36.sh")
    result: dict[str, Any] = json.loads((Path(raw) / "recover.json").read_text(encoding="utf-8"))
    assert "error" not in result, result.get("error")
    rec = result["recovery"]
    assert rec["state"] == "recovered"
    assert rec["episodes"] == result["openedWith"]["totalEpisodes"]
    if result["request"]["kill"] == "recording":
        assert rec["episodes"] == 5
        assert rec["lostEpisode"] == 5
    else:
        # Giết lúc đang lưu episode 6: bị loại (5) hoặc đã kịp chốt (6), không có trạng thái giữa.
        assert rec["episodes"] in (5, 6)
        assert rec["lostEpisode"] == (5 if rec["episodes"] == 5 else None)
    assert rec["frames"] == sum(n for n, _ in result["source"]["episodes"][: rec["episodes"]])
    assert result["leftoverInternal"] == []
    assert result["handle"]["totalEpisodes"] == 7
    root = Path(raw) / "dataset"
    assert not any(p.name.endswith((".crswap", ".faibotic-tmp")) for p in root.rglob("*"))


def test_python_dataset_fixture_is_current(tmp_path: Path) -> None:
    """Fixture dataset Python (fixtures/dataset_v3_python) đúng bằng kết quả LeRobot 0.6.1 hiện tại: nhiều
    episode một file, task khác nhau. Sinh lại: `$COMPAT_PYTHON -m faibotic_compat.gen_fixtures`."""
    import pyarrow.parquet as pq

    from faibotic_compat.python_dataset import NAME, PLAN, REPO_ID, write_python_dataset

    committed = Path(__file__).resolve().parent.parent / "fixtures" / NAME
    fresh = write_python_dataset(tmp_path / NAME)
    files = sorted(p.relative_to(committed).as_posix() for p in committed.rglob("*") if p.is_file())
    assert files == sorted(p.relative_to(fresh).as_posix() for p in fresh.rglob("*") if p.is_file())
    assert "data/chunk-000/file-000.parquet" in files
    assert not any(p.startswith("data/chunk-000/file-001") for p in files)
    for rel in files:
        a, b = committed / rel, fresh / rel
        if rel.endswith(".json"):
            assert json.loads(a.read_text(encoding="utf-8")) == json.loads(b.read_text(encoding="utf-8")), rel
        else:
            assert pq.read_table(a).equals(pq.read_table(b)), rel
    ds = LeRobotDataset(REPO_ID, root=committed)
    assert ds.meta.total_episodes == len(PLAN)
    assert ds.meta.total_tasks == len({t for _, t in PLAN})
    assert len(ds) == sum(n for n, _ in PLAN)


def test_python_dataset_resumed_after_crash_loads(ts_cases_dir: Path) -> None:
    """Dataset do LeRobot 0.6.1 ghi (3 episode một file), writer TS ghi tiếp, chết giữa lúc lưu episode 4,
    khôi phục theo meta/episodes rồi ghi tiếp đủ: LeRobotDataset load, mọi giá trị, task và chỉ số đúng."""
    base = ts_cases_dir / "dataset-v3-python-resumed"
    source: dict[str, Any] = json.loads((base / "source.json").read_text(encoding="utf-8"))
    assert source["recovery"]["state"] == "recovered"
    assert source["recovery"]["episodes"] == 4
    root = base / "dataset"
    assert not (root / ".faibotic").exists()
    ds = LeRobotDataset(source["repoId"], root=root)
    episodes = source["episodes"]
    assert ds.meta.total_episodes == len(episodes)
    assert ds.meta.total_tasks == len({t for _, t in episodes})
    assert len(ds) == sum(n for n, _ in episodes)
    k = 0
    for ep, (n, task) in enumerate(episodes):
        for i in range(n):
            item = ds[k]
            assert int(item["episode_index"]) == ep
            assert int(item["frame_index"]) == i
            assert int(item["index"]) == k
            assert item["task"] == task
            f32 = np.float32
            np.testing.assert_array_equal(item["action"].numpy(), np.asarray([k, -k], dtype=f32))
            state = np.asarray([k / 2, k * 2], dtype=f32)
            np.testing.assert_array_equal(item["observation.state"].numpy(), state)
            k += 1


def test_python_dataset_on_disk_recovered_has_only_v3_layout(ts_cases_dir: Path) -> None:
    """Dataset LeRobot 0.6.1 trên đĩa, writer TS ghi tiếp, chết giữa lúc lưu episode 4, nút Khôi phục rồi ghi
    tiếp: thư mục chỉ còn bố cục v3.0 và file của người dùng (không `.faibotic/`, file tạm, thư mục rỗng, file
    mồ côi), LeRobotDataset load đủ 5 episode, mọi file dữ liệu đều thuộc một episode."""
    base = ts_cases_dir / "dataset-v3-python-disk"
    source: dict[str, Any] = json.loads((base / "source.json").read_text(encoding="utf-8"))
    root = base / "dataset"
    v3 = re.compile(
        r"^(?:meta/(?:info\.json|stats\.json|tasks\.parquet)"
        r"|(?:data|meta/episodes)/chunk-\d{3,}/file-\d{3,}\.parquet"
        r"|videos/[^/]+/chunk-\d{3,}/file-\d{3,}\.mp4)$"
    )
    files = sorted(p.relative_to(root).as_posix() for p in root.rglob("*") if p.is_file())
    dirs = [p for p in root.rglob("*") if p.is_dir()]
    stray = [f for f in files if not v3.match(f) and f not in source["userFiles"]]
    assert stray == [], stray
    assert [d for d in dirs if not any(d.iterdir())] == []
    ds = LeRobotDataset(source["repoId"], root=root)
    episodes = source["episodes"]
    assert ds.meta.total_episodes == len(episodes)
    assert len(ds) == sum(n for n, _ in episodes)
    referenced = {
        f"data/chunk-{int(ep['data/chunk_index']):03d}/file-{int(ep['data/file_index']):03d}.parquet"
        for ep in ds.meta.episodes
    }
    on_disk = {f for f in files if f.startswith("data/")}
    assert on_disk == referenced
    k = 0
    for ep, (n, task) in enumerate(episodes):
        for i in range(n):
            item = ds[k]
            assert int(item["episode_index"]) == ep
            assert int(item["frame_index"]) == i
            assert item["task"] == task
            np.testing.assert_array_equal(item["action"].numpy(), np.asarray([k, -k], dtype=np.float32))
            k += 1
