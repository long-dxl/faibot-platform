# SPDX-License-Identifier: Apache-2.0
"""T3.3 trên dataset do writer TS và recorder TS ghi (WP-304b): `meta/stats.json` và cột `stats/…` của
`meta/episodes` so với LeRobot 0.6.1 tính lại: cột số lệch < 1e-4; cột ảnh xấp xỉ (writer giữ khung
0, 6, 12, … thay cho `sample_indices`, xem README lerobot-compat), dung sai `IMAGE_TOL`.

LeRobot tính lại như `save_episode`: bộ đệm episode dựng từ parquet (đặc trưng float32, `timestamp` là
`frame_index / fps` kiểu float64, cột số nguyên int64), ảnh là các khung gốc (không phải khung giải mã từ mp4)
dựng lại từ hạt giống theo công thức của `packages/lerobot-compat/test/fake-pixels.ts`, ghi PNG như
`lerobot-record`, rồi `compute_episode_stats` và gộp dần `aggregate_stats([stats, ep])`. Phần ghi
tiếp (`resumeAt`) bắt đầu từ `load_stats` của `stats.json` ở thời điểm đó, như LeRobot khi mở lại dataset.
Ca ghi tiếp dataset LeRobot Python (`dataset-v3-python-resumed`): gộp với `stats.json` gốc của Python,
không giữ nguyên.
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import numpy as np
import pyarrow as pa
import pyarrow.parquet as pq
import pytest
from lerobot.datasets.compute_stats import aggregate_stats, compute_episode_stats, sample_indices
from lerobot.datasets.io_utils import cast_stats_to_numpy, load_stats
from PIL import Image

TOL = 1e-4
FIXTURE = Path(__file__).resolve().parent.parent / "fixtures" / "dataset_v3_python"


def pattern(width: int, height: int, seed: int) -> np.ndarray:
    """Ảnh HWC uint8: `(7x + 13y + 61c + 29·seed + ⌊xy/8⌋) mod 256` (trùng `patternRgb`)."""
    y, x = np.mgrid[0:height, 0:width].astype(np.int64)
    c = np.arange(3, dtype=np.int64)
    v = x[..., None] * 7 + y[..., None] * 13 + c * 61 + ((x * y) >> 3)[..., None] + seed * 29
    return (v & 255).astype(np.uint8)


def read_data(root: Path) -> pa.Table:
    return pa.concat_tables([pq.read_table(p) for p in sorted((root / "data").rglob("*.parquet"))])


def ts_episode_stats(root: Path) -> dict[int, dict[str, dict[str, np.ndarray]]]:
    """Cột `stats/<khoá>/<thống kê>` của mọi episode, giữ thứ tự khoá."""
    out: dict[int, dict[str, dict[str, np.ndarray]]] = {}
    for p in sorted((root / "meta" / "episodes").rglob("*.parquet")):
        t = pq.read_table(p).to_pylist()
        for row in t:
            st: dict[str, dict[str, np.ndarray]] = {}
            for k, v in row.items():
                if k.startswith("stats/"):
                    key, stat = k[len("stats/") :].rsplit("/", 1)
                    st.setdefault(key, {})[stat] = np.asarray(v)
            out[int(row["episode_index"])] = st
    return out


def py_episode(
    table: pa.Table, info: dict[str, Any], ep: int, images: dict[str, list[int]], png: Path
) -> dict[str, Any]:
    """Bộ đệm episode như LeRobot giữ trước `compute_episode_stats`."""
    rows = table.filter(pa.compute.equal(table["episode_index"], ep)).sort_by("frame_index")
    n = rows.num_rows
    data: dict[str, Any] = {}
    for key, ft in info["features"].items():
        if ft["dtype"] == "video":
            seeds = images[key]
            assert len(seeds) == n, (key, len(seeds), n)
            h, w, _ = ft["shape"]
            paths = [str(png / "missing.png")] * n
            for i in sample_indices(n):
                p = png / f"{key}-{ep}-{i}.png"
                Image.fromarray(pattern(w, h, seeds[i])).save(p)
                paths[i] = str(p)
            data[key] = paths
        elif key == "timestamp":
            data[key] = np.asarray([i / info["fps"] for i in range(n)])
        elif ft["dtype"] == "int64":
            data[key] = np.asarray(rows[key].to_pylist(), dtype=np.int64)
        else:
            col = rows[key].to_pylist()
            arr = np.asarray(col, dtype=np.float32)
            data[key] = arr.reshape(n) if tuple(ft["shape"]) == (1,) else arr
    return data


# Stats ảnh xấp xỉ (writer giữ khung 0, 6, 12, … thay cho `sample_indices`, tổng từ histogram): dung sai
# trên thang [0, 1].
IMAGE_TOL = {"mean": 0.02, "std": 0.02, "min": 0.05, "max": 0.05, "q": 0.05}
IMAGE_WORST: dict[str, float] = {}


def compare(
    ts: dict[str, Any], py: dict[str, Any], where: str, images: frozenset[str] = frozenset()
) -> float:
    """Lệch lớn nhất của cột số (< 1e-4); cột ảnh trong `images` so theo `IMAGE_TOL`, bỏ `count`."""
    assert set(ts) == set(py), (where, set(ts) ^ set(py))
    worst = 0.0
    for key, fs in py.items():
        assert list(ts[key]) == list(fs), f"{where} {key}: thứ tự thống kê"
        for stat, arr in fs.items():
            a = np.asarray(arr, dtype=np.float64)
            b = np.asarray(ts[key][stat], dtype=np.float64)
            assert a.shape == b.shape, f"{where} {key}.{stat}: shape {b.shape} != {a.shape}"
            d = float(np.max(np.abs(a - b))) if a.size else 0.0
            if key in images:
                if stat == "count":
                    continue
                kind = "q" if stat.startswith("q") else stat
                assert d <= IMAGE_TOL[kind], f"{where} {key}.{stat}: lệch {d} > {IMAGE_TOL[kind]}"
                IMAGE_WORST[kind] = max(IMAGE_WORST.get(kind, 0.0), d)
                continue
            assert d < TOL, f"{where} {key}.{stat}: lệch {d}"
            worst = max(worst, d)
    return worst


def check_case(base: Path, tmp_path: Path) -> tuple[float, int]:
    root = base / "dataset"
    source: dict[str, Any] = json.loads((base / "source.json").read_text(encoding="utf-8"))
    cams = frozenset(source["cameras"])
    info = json.loads((root / "meta" / "info.json").read_text(encoding="utf-8"))
    features = {k: {**v, "shape": tuple(v["shape"])} for k, v in info["features"].items()}
    table = read_data(root)
    ts_eps = ts_episode_stats(root)
    agg: dict[str, Any] | None = None
    worst = 0.0
    for ep in range(info["total_episodes"]):
        if ep == source.get("resumeAt") and agg is not None:
            # Phiên mới: LeRobot đọc stats.json (load_stats, float64); TS cũng vậy.
            agg = cast_stats_to_numpy(json.loads(json.dumps(_serial(agg))))
        images = {k: source["seeds"][ep][j] for j, k in enumerate(source["cameras"])}
        buf = py_episode(table, info, ep, images, tmp_path)
        py = compute_episode_stats(buf, features)
        worst = max(worst, compare(ts_eps[ep], py, f"episode {ep}", cams))
        agg = aggregate_stats([agg, py]) if agg is not None else py
    ts_stats = json.loads((root / "meta" / "stats.json").read_text(encoding="utf-8"))
    assert agg is not None
    worst = max(worst, compare(ts_stats, agg, "stats.json", cams))
    return worst, info["total_episodes"]


def _img() -> str:
    return ", ".join(f"{k} {v:.4f}" for k, v in sorted(IMAGE_WORST.items()))


def _serial(stats: dict[str, Any]) -> dict[str, Any]:
    return {k: {s: np.asarray(v).tolist() for s, v in fs.items()} for k, fs in stats.items()}


def test_t3_3_writer_stats(ts_cases_dir: Path, tmp_path: Path) -> None:
    """Writer TS, ảnh 640x480 (nhánh thu nhỏ), episode 1 khung, 501 khung, ghi tiếp ở phiên mới."""
    worst, n = check_case(ts_cases_dir / "dataset-v3-stats", tmp_path)
    print(f"T3.3 writer: {n} episode, cột số lệch {worst:.3g}; ảnh lệch {_img()}")


def test_t3_3_recorder_stats(ts_cases_dir: Path, tmp_path: Path) -> None:
    """Dataset do recorder ghi (ba worker giả lập trong bộ nhớ, camera trả null ở một tick)."""
    worst, n = check_case(ts_cases_dir / "dataset-v3-stats-recorder", tmp_path)
    print(f"T3.3 recorder: {n} episode, cột số lệch {worst:.3g}; ảnh lệch {_img()}")


@pytest.mark.parametrize("case", ["dataset-v3-python-resumed", "dataset-v3-python-disk"])
def test_t3_3_resume_python_dataset(ts_cases_dir: Path, case: str) -> None:
    """Ghi tiếp dataset LeRobot Python: stats.json = gộp stats.json gốc với các episode mới."""
    root = ts_cases_dir / case / "dataset"
    info = json.loads((root / "meta" / "info.json").read_text(encoding="utf-8"))
    features = {k: {**v, "shape": tuple(v["shape"])} for k, v in info["features"].items()}
    py_info = json.loads((FIXTURE / "meta" / "info.json").read_text(encoding="utf-8"))
    agg = load_stats(FIXTURE)
    assert agg is not None
    table = read_data(root)
    for ep in range(py_info["total_episodes"], info["total_episodes"]):
        agg = aggregate_stats([agg, compute_episode_stats(py_episode(table, info, ep, {}, root), features)])
    ts_stats = json.loads((root / "meta" / "stats.json").read_text(encoding="utf-8"))
    worst = compare(ts_stats, agg, case)
    assert ts_stats["index"]["count"] == [info["total_frames"]]
    print(f"T3.3 ghi tiếp {case}: lệch lớn nhất {worst:.3g}")
