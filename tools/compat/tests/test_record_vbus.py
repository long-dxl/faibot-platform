# SPDX-License-Identifier: Apache-2.0
"""T3.5: so từng file dataset do `lerobot-record` 0.6.1 ghi trên bus ảo với dataset writer TS ghi
cùng đặc trưng.

`record()` của LeRobot chạy SOFollower và SOLeader qua hai `VirtualStsBus` (pty,
`packages/sim/bin/vbus-serve.ts`), calibration lấy từ `bus/fixtures/calib-lerobot.json` (LeRobot ghi xuống
servo ảo lúc kết nối), một camera giả (`faibotic_compat.fakecamera`), 2 episode ngắn. Writer TS
(`packages/lerobot-compat/test/record-compare.test.ts`) ghi lại cùng đặc trưng, fps, số khung, task. Phải
trùng: schema parquet của data, meta/episodes (gồm stats/*, videos/*), tasks; khoá `info.json` ở mọi tầng
trừ tham số bộ mã hoá chỉ LeRobot ghi; giá trị `info.json` trừ trường codec đã ghi lệch
(`video.codec`, `video.pix_fmt`). Stats cột số của dataset Python cũng được kiểm lại bằng
`compute_episode_stats` (T3.3 trên dataset `lerobot-record`).
"""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
from collections.abc import Iterator
from pathlib import Path
from typing import Any

import numpy as np
import pyarrow as pa
import pyarrow.parquet as pq
import pytest

HERE = Path(__file__).resolve().parent.parent
CORE = HERE.parent.parent
BUS = HERE / "bus"
CALIB = BUS / "fixtures" / "calib-lerobot.json"
# Trường đã ghi lệch có chủ ý: codec (ADR 0008) và tham số bộ mã hoá chỉ LeRobot biết.
CODEC_FIELDS = {"video.codec", "video.pix_fmt"}
ENCODER_FIELDS = {
    "video.crf",
    "video.extra_options",
    "video.fast_decode",
    "video.preset",
    "video.video_backend",
}


def _serve(tmp: Path, name: str) -> tuple[subprocess.Popen[str], str]:
    node = shutil.which("node")
    if node is None:
        pytest.skip("không có node")
    proc = subprocess.Popen(
        [node, str(CORE / "packages/sim/bin/vbus-serve.ts"), "--python", sys.executable],
        stdout=subprocess.PIPE,
        text=True,
    )
    assert proc.stdout is not None
    line = proc.stdout.readline().strip()
    assert line.startswith("VBUS_PTY="), line
    return proc, line.removeprefix("VBUS_PTY=")


@pytest.fixture
def ports(tmp_path: Path) -> Iterator[tuple[str, str]]:
    sys.path.insert(0, str(BUS / "tests"))
    from test_vbus_pty import _warm_up  # type: ignore[import-not-found]

    a, pa_ = _serve(tmp_path, "follower")
    b, pb = _serve(tmp_path, "leader")
    try:
        _warm_up(pa_)
        _warm_up(pb)
        yield pa_, pb
    finally:
        for p in (a, b):
            p.terminate()
            p.wait(timeout=10)


def _keys(x: object, prefix: str = "") -> set[str]:
    if isinstance(x, dict):
        out = set()
        for k, v in x.items():
            out |= {f"{prefix}{k}"} | _keys(v, f"{prefix}{k}.")
        return out
    return set()


def _record(port_f: str, port_l: str, tmp: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    from lerobot.configs import DatasetRecordConfig
    from lerobot.robots.so_follower import SOFollowerRobotConfig
    from lerobot.scripts.lerobot_record import RecordConfig, record
    from lerobot.teleoperators.so_leader import SOLeaderTeleopConfig

    from faibotic_compat.fakecamera import FakeCameraConfig

    calib = tmp / "calib"
    calib.mkdir()
    shutil.copy(CALIB, calib / "f.json")
    shutil.copy(CALIB, calib / "l.json")
    # Servo ảo chưa có calibration: LeRobot hỏi "ENTER để dùng file", trả lời rỗng = ghi file xuống servo.
    monkeypatch.setattr("builtins.input", lambda prompt="": "")
    root = tmp / "py"
    cfg = RecordConfig(
        robot=SOFollowerRobotConfig(
            port=port_f,
            id="f",
            calibration_dir=calib,
            cameras={"up": FakeCameraConfig(fps=30, width=64, height=48)},
        ),
        teleop=SOLeaderTeleopConfig(port=port_l, id="l", calibration_dir=calib),
        dataset=DatasetRecordConfig(
            repo_id="local/t35",
            single_task="Pick the cube",
            root=root,
            fps=30,
            episode_time_s=1,
            reset_time_s=0,
            num_episodes=2,
            push_to_hub=False,
        ),
        play_sounds=False,
    )
    record(cfg)
    return root


def test_t3_5_record_vbus_matches_ts(
    ports: tuple[str, str], tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from lerobot.datasets.compute_stats import aggregate_stats, compute_episode_stats
    from lerobot.datasets.io_utils import load_tasks
    from lerobot.datasets.lerobot_dataset import LeRobotDataset

    py = _record(*ports, tmp_path, monkeypatch)
    info = json.loads((py / "meta/info.json").read_text(encoding="utf-8"))
    assert info["total_episodes"] == 2, info
    eps = pq.read_table(py / "meta/episodes/chunk-000/file-000.parquet").to_pylist()

    # Writer TS ghi lại cùng đặc trưng, fps, số khung, task.
    user = {k: v for k, v in info["features"].items() if k not in DEFAULT}
    meta = {
        "repoId": "local/t35",
        "robotType": info["robot_type"],
        "fps": info["fps"],
        "features": {
            k: {"dtype": v["dtype"], "shape": v["shape"], "names": v["names"]} for k, v in user.items()
        },
    }
    data = pq.read_table(py / "data/chunk-000/file-000.parquet").to_pandas().sort_values("index")
    values = {k: [list(map(float, r)) for r in data[k]] for k, v in user.items() if v["dtype"] != "video"}
    src = {"meta": meta, "episodes": [[e["length"], e["tasks"][0]] for e in eps], "values": values}
    (tmp_path / "source.json").write_text(json.dumps(src), encoding="utf-8")
    subprocess.run(
        [
            "pnpm",
            "-s",
            "vitest",
            "run",
            "--project",
            "@faibotic/lerobot-compat",
            "test/record-compare.test.ts",
        ],
        cwd=CORE,
        env={**os.environ, "T35_DIR": str(tmp_path)},
        check=True,
    )
    ts = tmp_path / "ts"
    ts_info = json.loads((ts / "meta/info.json").read_text(encoding="utf-8"))

    # info.json: cùng khoá mọi tầng trừ tham số bộ mã hoá chỉ LeRobot ghi; cùng giá trị trừ codec
    # (tổng đếm trùng vì ghi cùng số khung).
    assert list(ts_info) == list(info)
    only_py = _keys(info) - _keys(ts_info)
    assert _keys(ts_info) - _keys(info) == set()
    assert {k.split(".info.", 1)[-1] for k in only_py} <= ENCODER_FIELDS, only_py
    skip = CODEC_FIELDS | ENCODER_FIELDS
    for k, v in info.items():
        if k != "features":
            assert ts_info[k] == v, k
            continue
        for f, spec in v.items():
            pa_, ta = dict(spec), dict(ts_info["features"][f])
            pi = {x: y for x, y in (pa_.pop("info", None) or {}).items() if x not in skip}
            ti = {x: y for x, y in (ta.pop("info", None) or {}).items() if x not in skip}
            assert pa_ == ta, f
            assert pi == ti, (f, pi, ti)

    def schema(p: Path) -> list[tuple[str, str]]:
        return [(f.name, str(f.type)) for f in pq.read_schema(p)]

    for rel in ("data/chunk-000/file-000.parquet", "meta/episodes/chunk-000/file-000.parquet"):
        assert schema(ts / rel) == schema(py / rel), rel
    a = pq.read_schema(ts / "data/chunk-000/file-000.parquet").metadata[b"huggingface"]
    b = pq.read_schema(py / "data/chunk-000/file-000.parquet").metadata[b"huggingface"]
    assert json.loads(a)["info"] == json.loads(b)["info"]
    assert (
        pq.read_schema(ts / "meta/tasks.parquet")
        .remove_metadata()
        .equals(pq.read_schema(py / "meta/tasks.parquet").remove_metadata())
    )
    files_py = sorted(p.relative_to(py).as_posix() for p in py.rglob("*") if p.is_file())
    files_ts = sorted(p.relative_to(ts).as_posix() for p in ts.rglob("*") if p.is_file())
    # LeRobot gộp nhiều episode một file; writer TS một episode một file (ARCHITECTURE §4).
    assert {p.split("/chunk-")[0] for p in files_py} == {p.split("/chunk-")[0] for p in files_ts}

    # T3.3 trên dataset lerobot-record: stats.json = gộp compute_episode_stats tính lại (chỉ cột số; ảnh
    # giải mã từ mp4 lệch do nén).
    ds = LeRobotDataset("local/t35", root=py)
    stats = json.loads((py / "meta/stats.json").read_text(encoding="utf-8"))
    table = pq.read_table(py / "data/chunk-000/file-000.parquet").to_pandas()
    agg = None
    for e in range(2):
        rows = table[table["episode_index"] == e].sort_values("frame_index")
        buf: dict[str, Any] = {}
        for k, ft in ds.meta.features.items():
            if ft["dtype"] == "video":
                continue
            if k == "timestamp":
                buf[k] = np.arange(len(rows)) / info["fps"]
            elif ft["dtype"] == "int64":
                buf[k] = rows[k].to_numpy(dtype=np.int64)
            else:
                buf[k] = np.stack(rows[k].to_numpy()).astype(np.float32)
        ep = compute_episode_stats(buf, ds.meta.features)
        agg = aggregate_stats([agg, ep]) if agg is not None else ep
    assert agg is not None
    for k, fs in agg.items():
        for s, v in fs.items():
            d = float(np.max(np.abs(np.asarray(stats[k][s], float) - np.asarray(v, float))))
            assert d < 1e-4, (k, s, d)
    # Giá trị từng hàng data, nội dung tasks, stats số của TS so với Python.
    ts_data = pq.read_table(ts / "data/chunk-000/file-000.parquet")
    for f in sorted((ts / "data").rglob("*.parquet"))[1:]:
        ts_data = pa.concat_tables([ts_data, pq.read_table(f)])
    ts_df = ts_data.to_pandas().sort_values("index").reset_index(drop=True)
    py_df = data.reset_index(drop=True)
    for col in py_df.columns:
        a_ = np.stack(py_df[col].to_numpy()) if py_df[col].dtype == object else py_df[col].to_numpy()
        b_ = np.stack(ts_df[col].to_numpy()) if ts_df[col].dtype == object else ts_df[col].to_numpy()
        assert a_.dtype == b_.dtype, col
        assert np.array_equal(a_, b_), col
    assert load_tasks(ts).equals(load_tasks(py))
    ts_stats = json.loads((ts / "meta/stats.json").read_text(encoding="utf-8"))
    worst = stats_diff(ts_stats, stats, info)
    assert worst < 1e-4, worst
    ts_eps = pq.read_table(ts / "meta/episodes/chunk-000/file-000.parquet")
    for f in sorted((ts / "meta/episodes").rglob("*.parquet"))[1:]:
        ts_eps = pa.concat_tables([ts_eps, pq.read_table(f)])
    for a_, b_ in zip(ts_eps.to_pylist(), eps, strict=True):
        for k, v in b_.items():
            if k.startswith("stats/") and not _is_video_stat(k, info):
                d = float(np.max(np.abs(np.asarray(a_[k], float) - np.asarray(v, float))))
                assert d < 1e-4, (k, d)
    # Đột biến: sai một giá trị stats của TS thì phép so phải đỏ.
    bad = json.loads(json.dumps(ts_stats))
    bad["action"]["mean"][0] += 1e-3
    assert stats_diff(bad, stats, info) >= 1e-4
    print(
        f"T3.5: {info['total_frames']} khung lerobot-record; schema, khoá info.json, giá trị data, "
        f"tasks trùng writer TS; stats số lệch {worst:.3g}"
    )


def _is_video_stat(col: str, info: dict[str, Any]) -> bool:
    key = col[len("stats/") :].rsplit("/", 1)[0]
    return info["features"].get(key, {}).get("dtype") == "video"


def stats_diff(ts: dict[str, Any], py: dict[str, Any], info: dict[str, Any]) -> float:
    """Lệch lớn nhất của stats số (ảnh so ở T3.3: khung camera giả hai bên khác hạt giống)."""
    worst = 0.0
    for k, fs in py.items():
        if info["features"][k]["dtype"] == "video":
            continue
        assert set(ts[k]) == set(fs), k
        for s, v in fs.items():
            worst = max(worst, float(np.max(np.abs(np.asarray(ts[k][s], float) - np.asarray(v, float)))))
    return worst


DEFAULT = {"timestamp", "frame_index", "episode_index", "index", "task_index"}
