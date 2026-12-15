# SPDX-License-Identifier: Apache-2.0
"""ML.11: dataset Faibot M1 bản gọn (`faibot_m1_lite`, 16 chiều, 3 camera 640x480, H.264) theo LeRobot 0.6.1.

Trọng tài là LeRobot, không phải file core sinh ra:
- dict feature của robot viết tay ở đây theo bảng quy ước (tay 5+1 không `wrist_yaw`, đế, lift,
  3 camera), chạy `hw_to_dataset_features` + `combine_feature_dicts` và đường `lerobot-record`
  (`aggregate_pipeline_dataset_features` với processor mặc định), rồi so với meta core (`m1LiteDatasetMeta`,
  ghi ra `m1-lite-meta.json` bởi `packages/lerobot-compat/test/m1-lite-dataset.test.ts`);
- dataset tham chiếu do LeRobot Python tự ghi bằng features LeRobot vừa dựng (không lấy features từ core),
  cùng khung và cùng ảnh; dataset core (writer TS, mp4 qua ffmpeg vì Node không có WebCodecs) phải được
  `LeRobotDataset` nạp, action/state trùng từng bit, `info.json`, schema parquet trùng bản LeRobot,
  stats cột số trùng từng bit;
- `lerobot-dataset-viz` mở được (cần `rerun-sdk`, thiếu thì bỏ qua như T3.2).
"""

from __future__ import annotations

import importlib.util
import json
from pathlib import Path
from typing import Any

import numpy as np
import pyarrow.parquet as pq
import pytest
from lerobot.datasets.lerobot_dataset import LeRobotDataset
from lerobot.datasets.pipeline_features import aggregate_pipeline_dataset_features, create_initial_features
from lerobot.motors import MotorNormMode
from lerobot.processor import make_default_processors
from lerobot.utils.feature_utils import combine_feature_dicts, hw_to_dataset_features

from faibotic_compat.video_gate import check
from tests.test_dataset_v3_stats import IMAGE_TOL, pattern
from tests.test_transcode import _viz

# --- Bảng quy ước, viết tay (mục 1.2 và 5 của tài liệu M1 bản gọn) ---
ROBOT_TYPE = "faibot_m1_lite"
FPS = 30
ARM = ("shoulder_pan", "shoulder_lift", "elbow_flex", "wrist_flex", "wrist_roll", "gripper")
MOTORS = [
    *(f"arm_left_{j}.pos" for j in ARM),
    *(f"arm_right_{j}.pos" for j in ARM),
    "x.vel",
    "y.vel",
    "theta.vel",
    "lift_axis.height_mm",
]
CAMERAS = {"forward": (480, 640, 3), "wrist_left": (480, 640, 3), "wrist_right": (480, 640, 3)}
CAMERA_KEYS = [f"observation.images.{c}" for c in CAMERAS]
# (đơn vị, MotorNormMode hoặc None, loại lệnh)
UNITS: dict[str, tuple[str, MotorNormMode | None, str]] = {
    **{
        m: (
            ("percent_open", MotorNormMode.RANGE_0_100, "position")
            if m.endswith("_gripper.pos")
            else ("deg", MotorNormMode.DEGREES, "position")
        )
        for m in MOTORS[:12]
    },
    "x.vel": ("m/s", None, "velocity"),
    "y.vel": ("m/s", None, "velocity"),
    "theta.vel": ("deg/s", None, "velocity"),
    "lift_axis.height_mm": ("mm", None, "height"),
}
# `action_features` / `observation_features` của lớp robot (như `Robot` của LeRobot khai).
ACTION_FEATURES: dict[str, type | tuple] = dict.fromkeys(MOTORS, float)
OBSERVATION_FEATURES: dict[str, type | tuple] = {**dict.fromkeys(MOTORS, float), **CAMERAS}

VECTORS = ("action", "observation.state")
NUMERIC = (*VECTORS, "timestamp", "frame_index", "episode_index", "index", "task_index")


def _jsonish(x: Any) -> Any:  # noqa: ANN401
    """tuple → list (như JSON), đệ quy."""
    if isinstance(x, dict):
        return {k: _jsonish(v) for k, v in x.items()}
    if isinstance(x, list | tuple):
        return [_jsonish(v) for v in x]
    return x


def lerobot_features_hw() -> dict[str, dict[str, Any]]:
    """`combine_feature_dicts(hw_to_dataset_features(action), hw_to_dataset_features(observation))`."""
    return combine_feature_dicts(
        hw_to_dataset_features(ACTION_FEATURES, "action", use_video=True),
        hw_to_dataset_features(OBSERVATION_FEATURES, "observation", use_video=True),
    )


def lerobot_features_record() -> dict[str, dict[str, Any]]:
    """Đúng đường `lerobot-record` 0.6.1 với processor mặc định."""
    teleop_action, _, robot_observation = make_default_processors()
    return combine_feature_dicts(
        aggregate_pipeline_dataset_features(
            pipeline=teleop_action,
            initial_features=create_initial_features(action=ACTION_FEATURES),
            use_videos=True,
        ),
        aggregate_pipeline_dataset_features(
            pipeline=robot_observation,
            initial_features=create_initial_features(observation=OBSERVATION_FEATURES),
            use_videos=True,
        ),
    )


def test_ml11_fixture_matches_table() -> None:
    """Tự kiểm fixture: 16 tên, không `wrist_yaw`, kẹp `RANGE_0_100`, khớp tay `DEGREES`."""
    assert len(MOTORS) == 16 == len(set(MOTORS))
    assert not any("wrist_yaw" in m for m in MOTORS)
    assert sum(1 for u in UNITS.values() if u[1] is MotorNormMode.DEGREES) == 10
    assert list(UNITS) == MOTORS


def test_ml11_lerobot_record_path_equals_hw_to_dataset_features() -> None:
    """Hai đường dựng features của LeRobot cho cùng robot cho ra cùng kết quả (kể cả thứ tự khoá)."""
    a, b = lerobot_features_hw(), lerobot_features_record()
    assert list(a) == list(b)
    assert a == b


@pytest.fixture(scope="module")
def core_meta(ts_cases_dir: Path) -> dict[str, Any]:
    return json.loads((ts_cases_dir / "m1-lite-meta.json").read_text(encoding="utf-8"))


@pytest.mark.parametrize("which", ["meta", "meta15"])
def test_ml11_core_meta_matches_hw_to_dataset_features(core_meta: dict[str, Any], which: str) -> None:
    """Meta core (`m1LiteDatasetMeta`) trùng `hw_to_dataset_features` của LeRobot 0.6.1: tên, thứ tự khoá,
    dtype, shape, names. Khác duy nhất: LeRobot gắn `info: {is_depth_map: False}` cho camera (writer ghi
    trong khối `info` video của `info.json`, xem test dataset bên dưới)."""
    meta = core_meta[which]
    assert meta["robotType"] == ROBOT_TYPE
    assert meta["fps"] == (FPS if which == "meta" else 15)
    assert meta["video"] == {"codec": "h264"}
    ref = _jsonish(lerobot_features_hw())
    for key in CAMERA_KEYS:
        assert ref[key].pop("info") == {"is_depth_map": False}, key
    assert list(meta["features"]) == list(ref) == ["action", "observation.state", *CAMERA_KEYS]
    assert meta["features"] == ref


# --- Trạm bàn (mục 1.3): 12 khoá tay, viết tay, không cắt từ MOTORS ---
TRAM_BAN_ROBOT_TYPE = "faibot_m1_lite_tram_ban"
TRAM_BAN_MOTORS = [*(f"arm_left_{j}.pos" for j in ARM), *(f"arm_right_{j}.pos" for j in ARM)]


def test_ml11_tram_ban_meta_matches_hw_to_dataset_features(core_meta: dict[str, Any]) -> None:
    """Meta trạm bàn của core (`m1LiteDatasetMeta({mode: 'tram_ban'})`, 12 chiều + 3 camera) trùng
    `hw_to_dataset_features` của LeRobot 0.6.1 chạy trên dict viết tay 12 khớp tay."""
    meta = core_meta["metaTramBan"]
    assert meta["robotType"] == TRAM_BAN_ROBOT_TYPE
    assert meta["fps"] == FPS
    assert meta["video"] == {"codec": "h264"}
    action: dict[str, type | tuple] = dict.fromkeys(TRAM_BAN_MOTORS, float)
    observation: dict[str, type | tuple] = {**dict.fromkeys(TRAM_BAN_MOTORS, float), **CAMERAS}
    ref = _jsonish(
        combine_feature_dicts(
            hw_to_dataset_features(action, "action", use_video=True),
            hw_to_dataset_features(observation, "observation", use_video=True),
        )
    )
    for key in CAMERA_KEYS:
        assert ref[key].pop("info") == {"is_depth_map": False}, key
    assert list(meta["features"]) == list(ref) == ["action", "observation.state", *CAMERA_KEYS]
    assert ref["action"]["shape"] == [12]
    assert meta["features"] == ref


def test_ml11_core_units_match_table(core_meta: dict[str, Any]) -> None:
    """Đơn vị, chuẩn hoá (giá trị `MotorNormMode` của LeRobot), loại lệnh từng cột trùng bảng viết tay."""
    got = [(c["name"], c["unit"], c["norm"], c["command"]) for c in core_meta["channels"]]
    want = [(m, u, None if n is None else n.value, k) for m, (u, n, k) in UNITS.items()]
    assert got == want


@pytest.fixture(scope="module")
def case(ts_cases_dir: Path, tmp_path_factory: pytest.TempPathFactory) -> tuple[Path, Path, dict[str, Any]]:
    """(dataset core, dataset LeRobot tự ghi bằng features LeRobot dựng, nguồn khung)."""
    base = ts_cases_dir / "m1-lite-dataset"
    source: dict[str, Any] = json.loads((base / "source.json").read_text(encoding="utf-8"))
    ref = tmp_path_factory.mktemp("m1-lite-ref") / "dataset"
    ds = LeRobotDataset.create(
        source["repoId"],
        fps=FPS,
        features=lerobot_features_hw(),
        root=ref,
        robot_type=ROBOT_TYPE,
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
            for j, key in enumerate(CAMERA_KEYS):
                h, w, _ = CAMERAS[key.rsplit(".", 1)[1]]
                item[key] = pattern(w, h, source["seeds"][ep][j][i])
            ds.add_frame(item)
        ds.save_episode(parallel_encoding=False)
    ds.finalize()
    return base / "dataset", ref, source


@pytest.mark.parametrize("backend", ["pyav", "torchcodec"])
def test_ml11_loads_iterates_decodes(case: tuple[Path, Path, dict[str, Any]], backend: str) -> None:
    """LeRobotDataset 0.6.1 nạp dataset core, lặp hết khung; action/state trùng từng bit; 3 ảnh 640x480."""
    root, _, source = case
    ds = LeRobotDataset(source["repoId"], root=root, video_backend=backend)
    assert ds.meta.robot_type == ROBOT_TYPE
    assert ds.fps == ds.meta.fps == FPS
    assert ds.meta.total_episodes == len(source["episodes"])
    assert len(ds) == sum(n for n, _ in source["episodes"]) == len(source["frames"])
    for key in VECTORS:
        assert ds.features[key]["shape"] == (16,)
        assert ds.features[key]["names"] == MOTORS
    assert ds.meta.camera_keys == CAMERA_KEYS
    for i in range(len(ds)):
        item = ds[i]
        action, state = source["frames"][i]
        assert item["action"].numpy().tobytes() == np.asarray(action, np.float32).tobytes(), i
        assert item["observation.state"].numpy().tobytes() == np.asarray(state, np.float32).tobytes(), i
        for key in CAMERA_KEYS:
            img = item[key]
            assert tuple(img.shape) == (3, 480, 640), (i, key, tuple(img.shape))
            assert 0.0 <= float(img.min()) <= float(img.max()) <= 1.0
    print(f"ML.11 ({backend}): {len(ds)} khung, {ds.meta.total_episodes} episode, 16 chiều, 3 camera 640x480")


def test_ml11_info_matches_lerobot(case: tuple[Path, Path, dict[str, Any]]) -> None:
    """info.json của core trùng bản LeRobot tự ghi, trừ khối `info` video (bản LeRobot mã hoá AV1, ghi thêm
    cấu hình bộ mã hoá); trong khối đó cỡ ảnh, fps, số kênh, `is_depth_map` trùng; codec core là h264."""
    ts_root, ref_root, _ = case
    ts = json.loads((ts_root / "meta/info.json").read_text(encoding="utf-8"))
    ref = json.loads((ref_root / "meta/info.json").read_text(encoding="utf-8"))
    assert list(ts) == list(ref)
    assert list(ts["features"]) == list(ref["features"])
    for key in CAMERA_KEYS:
        a, b = ts["features"][key].pop("info"), ref["features"][key].pop("info")
        for k in ("video.height", "video.width", "video.fps", "video.channels", "is_depth_map"):
            assert a[k] == b[k], (key, k, a[k], b[k])
        assert a["video.codec"] == "h264"
    assert ts == ref
    assert ts["robot_type"] == ROBOT_TYPE
    assert ts["codebase_version"] == "v3.0"


def test_ml11_parquet_schemas_match(case: tuple[Path, Path, dict[str, Any]]) -> None:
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


def test_ml11_stats_match_lerobot(case: tuple[Path, Path, dict[str, Any]]) -> None:
    """stats.json và stats/* từng episode: cột số trùng từng bit với LeRobot; ảnh trong dung sai T3.3."""
    ts_root, ref_root, _ = case
    ts = json.loads((ts_root / "meta/stats.json").read_text(encoding="utf-8"))
    ref = json.loads((ref_root / "meta/stats.json").read_text(encoding="utf-8"))
    assert set(ts) == set(ref)
    worst_img = 0.0
    for key, fs in ref.items():
        assert list(ts[key]) == list(fs), key
        for stat, v in fs.items():
            if key in NUMERIC:
                assert ts[key][stat] == v, (key, stat)
            elif stat != "count":
                d = _diff(ts[key][stat], v)
                assert d <= IMAGE_TOL["q" if stat.startswith("q") else stat], (key, stat, d)
                worst_img = max(worst_img, d)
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
    print(f"ML.11 stats: cột số trùng từng bit; ảnh lệch lớn nhất {worst_img:.4f}")


def test_ml11_mp4_pass_video_gate(case: tuple[Path, Path, dict[str, Any]]) -> None:
    """Mỗi mp4: số khung = độ dài episode, keyframe g=2, timestamp i/fps (cổng T3.0)."""
    root, _, _ = case
    for ep in _episode_rows(root):
        for key in CAMERA_KEYS:
            path = root / (
                f"videos/{key}/chunk-{ep[f'videos/{key}/chunk_index']:03d}/file-{ep[f'videos/{key}/file_index']:03d}.mp4"
            )
            r = check(path, FPS, 2)
            assert r["ok"], (path, r["problems"])
            assert r["frames"] == ep["length"], (path, r["frames"], ep["length"])


def test_ml11_dataset_viz_opens(case: tuple[Path, Path, dict[str, Any]], tmp_path: Path) -> None:
    """`lerobot-dataset-viz` mở được dataset core (episode 2), ghi file .rrd."""
    if importlib.util.find_spec("rerun") is None:
        pytest.skip("thiếu rerun-sdk (extra lerobot[dataset-viz]): phần viz của ML.11 chưa chạy được")
    root, _, source = case
    rrd = _viz(root, tmp_path / "rrd", source["repoId"], 2)
    print(f"ML.11 viz: {rrd.name} {rrd.stat().st_size} byte")
