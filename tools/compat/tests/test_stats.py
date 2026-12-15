# SPDX-License-Identifier: Apache-2.0
"""T3.3: stats của `dataset-v3/stats.ts` lệch < 1e-4 so với `compute_stats.py` của LeRobot 0.6.1 tính lại.

Hai ca:
- dataset tổng hợp bản 1 (WP-309, 3 episode): cột số đọc từ parquet, ảnh là các khung đã lấy mẫu theo
  `sample_indices` giải mã từ video; LeRobot tính lại bằng `compute_episode_stats` (ảnh qua file PNG như khi
  ghi) rồi gộp dần bằng `aggregate_stats` như `save_episode`;
- ca biên sinh có seed: ảnh 640x480 (nhánh thu nhỏ), cột hằng, cột một phần tử dài (cộng theo cặp), int64,
  episode một khung.
Cùng đầu vào đưa sang TypeScript qua `packages/lerobot-compat/test/stats-cli.ts`.
"""

from __future__ import annotations

import json
import os
import subprocess
from pathlib import Path
from typing import Any

import numpy as np
import pyarrow as pa
import pyarrow.parquet as pq
import pytest
from lerobot.datasets.compute_stats import aggregate_stats, compute_episode_stats, sample_indices
from lerobot.datasets.lerobot_dataset import LeRobotDataset
from PIL import Image

from synth.write_dataset import REPO_ID, write

HERE = Path(__file__).resolve().parent.parent
CORE = HERE.parent.parent
CLI = CORE / "packages" / "lerobot-compat" / "test" / "stats-cli.ts"
EXPORT = HERE / "synth" / "export-trajectories.ts"
EPISODES = int(os.environ.get("STATS_EPISODES", "3"))
TOL = 1e-4
SAMPLE_LENGTHS = [1, 2, 5, 99, 100, 101, 300, 625, 1000, 1296, 2401, 4096, 6561, 10000, 54321]


class Case:
    """Thư mục ca thử: case.json + file nhị phân; giữ dữ liệu cho phía Python."""

    def __init__(self, root: Path) -> None:
        self.root = root
        self.episodes_in: list[dict[str, Any]] = []
        self.episodes_py: list[dict[str, Any]] = []
        self.png = root / "png"
        self.png.mkdir(parents=True, exist_ok=True)

    def add_episode(
        self, vectors: dict[str, np.ndarray], images: dict[str, tuple[int, dict[int, np.ndarray]]]
    ) -> None:
        """`vectors`: (N,) hoặc (N, d). `images`: tên → (độ dài episode, {chỉ số mẫu: ảnh HWC uint8})."""
        e = len(self.episodes_in)
        meta: dict[str, Any] = {}
        py: dict[str, Any] = {}
        for k, v in vectors.items():
            f = f"ep{e}-{k}.bin"
            v.astype(v.dtype.newbyteorder("<")).tofile(self.root / f)
            dim = 1 if v.ndim == 1 else v.shape[1]
            meta[k] = {
                "kind": "vector",
                "dtype": str(v.dtype),
                "rows": int(v.shape[0]),
                "dim": dim,
                "file": f,
            }
            py[k] = v
        for k, (length, frames) in images.items():
            idx = sample_indices(length)
            assert sorted(frames) == idx
            f = f"ep{e}-{k}.u8"
            first = frames[idx[0]]
            np.stack([frames[i] for i in idx]).astype(np.uint8).tofile(self.root / f)
            meta[k] = {
                "kind": "image",
                "width": int(first.shape[1]),
                "height": int(first.shape[0]),
                "channels": int(first.shape[2]),
                "count": len(idx),
                "file": f,
            }
            paths = [str(self.png / "missing.png")] * length
            for i in idx:
                p = self.png / f"ep{e}-{k}-{i}.png"
                Image.fromarray(frames[i]).save(p)
                paths[i] = str(p)
            py[k] = paths
        self.episodes_in.append(meta)
        self.episodes_py.append(py)

    def run_ts(self) -> dict[str, Any]:
        (self.root / "case.json").write_text(
            json.dumps({"episodes": self.episodes_in, "sampleLengths": SAMPLE_LENGTHS}), encoding="utf-8"
        )
        subprocess.run(["node", str(CLI), str(self.root)], check=True)
        return json.loads((self.root / "ts-out.json").read_text(encoding="utf-8"))

    def run_py(self, features: dict[str, Any]) -> tuple[list[dict], dict]:
        eps = [compute_episode_stats(dict(ep), features) for ep in self.episodes_py]
        agg = None
        for ep in eps:
            agg = aggregate_stats([agg, ep]) if agg is not None else ep
        return eps, agg


def compare(ts: dict[str, Any], py: dict[str, dict[str, np.ndarray]], where: str) -> tuple[float, int, int]:
    """Lệch tuyệt đối lớn nhất, số giá trị trùng từng bit, tổng số giá trị."""
    assert set(ts) == set(py), where
    worst = 0.0
    same = total = 0
    for key, fs in py.items():
        assert list(ts[key]) == list(fs), f"{where} {key}: thứ tự khoá"
        for stat, arr in fs.items():
            t = ts[key][stat]
            a = np.asarray(arr)
            assert list(t["shape"]) == list(a.shape), f"{where} {key}.{stat}: shape {t['shape']} != {a.shape}"
            got = np.asarray(t["data"], dtype=np.float64)
            want = a.astype(np.float64).ravel()
            assert np.all(np.isfinite(got)), f"{where} {key}.{stat}"
            d = float(np.max(np.abs(got - want))) if got.size else 0.0
            worst = max(worst, d)
            same += int(np.sum(got == want))
            total += got.size
            assert d < TOL, f"{where} {key}.{stat}: lệch {d}"
    return worst, same, total


@pytest.fixture(scope="module")
def synth(tmp_path_factory: pytest.TempPathFactory) -> Path:
    base = tmp_path_factory.mktemp("synth-stats")
    subprocess.run(["node", str(EXPORT), str(base / "traj"), str(EPISODES), "1"], check=True)
    write(base / "traj", base / "dataset")
    return base / "dataset"


def test_t3_3_dataset_tong_hop(synth: Path, tmp_path: Path) -> None:
    ds = LeRobotDataset(REPO_ID, root=synth)
    features = ds.meta.features
    table = pa.concat_tables(
        [pq.read_table(p) for p in sorted((synth / "data").rglob("*.parquet"))]
    ).to_pandas()
    cam = ds.meta.video_keys[0]
    case = Case(tmp_path)
    for e in range(ds.meta.total_episodes):
        rows = table[table["episode_index"] == e].sort_values("frame_index")
        vectors: dict[str, np.ndarray] = {}
        for k, ft in features.items():
            if ft["dtype"] in ("image", "video", "string"):
                continue
            col = rows[k].to_numpy()
            if tuple(ft["shape"]) == (1,):
                v = np.asarray([np.asarray(x).reshape(-1)[0] for x in col], dtype=ft["dtype"])
            else:
                v = np.stack([np.asarray(x, dtype=ft["dtype"]) for x in col])
            vectors[k] = v
        start = int(rows["index"].iloc[0])
        length = len(rows)
        frames = {
            i: (ds[start + i][cam].numpy().transpose(1, 2, 0) * 255).round().astype(np.uint8)
            for i in sample_indices(length)
        }
        case.add_episode(vectors, {cam: (length, frames)})
    ts = case.run_ts()
    py_eps, py_agg = case.run_py(features)
    report = []
    for e, (t, p) in enumerate(zip(ts["episodes"], py_eps, strict=True)):
        report.append(compare(t, p, f"episode {e}"))
    report.append(compare(ts["aggregate"], py_agg, "gộp"))
    worst = max(r[0] for r in report)
    same = sum(r[1] for r in report)
    total = sum(r[2] for r in report)
    print(
        f"T3.3 dataset tổng hợp: lệch tối đa {worst:.3g}, trùng từng bit {same}/{total}, TS {ts['ms']:.0f} ms"
    )

    # stats.json của TS đọc lại bằng json cho đúng giá trị LeRobot ghi (cột số: cùng dữ liệu với dataset).
    ts_json = json.loads(ts["statsJson"])
    stored = json.loads((synth / "meta" / "stats.json").read_text(encoding="utf-8"))
    for k in ("observation.state", "action", "timestamp", "frame_index", "index"):
        for stat, v in stored[k].items():
            np.testing.assert_allclose(np.asarray(ts_json[k][stat]), np.asarray(v), rtol=0, atol=TOL)


def test_t3_3_ca_bien(tmp_path: Path) -> None:
    rng = np.random.default_rng(7)
    case = Case(tmp_path)
    features = {
        "observation.state": {"dtype": "float32", "shape": (6,), "names": None},
        "x1": {"dtype": "float32", "shape": (1,), "names": None},
        "i64": {"dtype": "int64", "shape": (1,), "names": None},
        "observation.images.front": {"dtype": "video", "shape": (480, 640, 3), "names": None},
    }
    for length in (300, 1, 40):
        state = (rng.normal(0, 40, (length, 6))).astype(np.float32)
        state[:, 2] = np.float32(12.5)  # cột hằng
        x1 = rng.uniform(-180, 180, length).astype(np.float32)
        i64 = rng.integers(0, 10_000, length).astype(np.int64)
        idx = sample_indices(length)
        frames = {i: rng.integers(0, 256, (480, 640, 3), dtype=np.uint8) for i in idx}
        case.add_episode(
            {"observation.state": state, "x1": x1, "i64": i64},
            {"observation.images.front": (length, frames)},
        )
    ts = case.run_ts()
    py_eps, py_agg = case.run_py(features)
    report = [
        compare(t, p, f"episode {e}") for e, (t, p) in enumerate(zip(ts["episodes"], py_eps, strict=True))
    ]
    report.append(compare(ts["aggregate"], py_agg, "gộp"))
    worst = max(r[0] for r in report)
    same = sum(r[1] for r in report)
    total = sum(r[2] for r in report)
    print(f"T3.3 ca biên: lệch tối đa {worst:.3g}, trùng từng bit {same}/{total}")
    for n, idx in ts["sampleIndices"].items():
        assert idx == sample_indices(int(n)), n
