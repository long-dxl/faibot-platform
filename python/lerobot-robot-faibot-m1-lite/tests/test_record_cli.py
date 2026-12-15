# SPDX-License-Identifier: Apache-2.0
"""`lerobot-record` 0.6.1 chạy thật (tiến trình riêng) với `--robot.type=faibot_m1_lite --teleop.type=
faibot_m1_lite_leader` trên bus giả và camera giả, cả hai chế độ; dataset mở lại bằng `LeRobotDataset`."""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
from pathlib import Path

import numpy as np
import pytest

from .test_plugin import EXPECTED_NAMES, _dist
from .test_teleop import _leader_cal

SRC = Path(__file__).resolve().parents[1] / "src"
CAM = "{type: faibot_m1_lite_sim, width: 64, height: 48, fps: 30}"


def _record(tmp_path: Path, *extra: str) -> Path:
    exe = Path(sys.executable).with_name("lerobot-record")
    if not exe.is_file():
        found = shutil.which("lerobot-record")
        if found is None:
            pytest.skip("không có lerobot-record")
        exe = Path(found)
    site = _dist(tmp_path)
    root = tmp_path / "ds"
    env = {
        **os.environ,
        "PYTHONPATH": os.pathsep.join([str(site), str(SRC)]),
        "HF_HUB_OFFLINE": "1",
        "HF_LEROBOT_CALIBRATION": str(tmp_path / "cal-home"),
    }
    cmd = [
        str(exe),
        "--robot.type=faibot_m1_lite",
        "--robot.id=sim1",
        "--robot.ports={left: sim, right: sim}",
        f"--robot.cameras={{forward: {CAM}, wrist_left: {CAM}, wrist_right: {CAM}}}",
        "--teleop.type=faibot_m1_lite_leader",
        "--teleop.use_keyboard=false",
        "--dataset.repo_id=local/m1lite-sim",
        f"--dataset.root={root}",
        "--dataset.num_episodes=1",
        "--dataset.episode_time_s=1",
        "--dataset.reset_time_s=0",
        "--dataset.single_task=test",
        "--dataset.push_to_hub=false",
        "--display_data=false",
        "--play_sounds=false",
        *extra,
    ]
    res = subprocess.run(cmd, capture_output=True, text=True, env=env, cwd=tmp_path, timeout=600, check=False)
    assert res.returncode == 0, res.stdout[-3000:] + res.stderr[-3000:]
    return root


def _load(root: Path) -> tuple[dict, np.ndarray, np.ndarray]:
    from lerobot.datasets.lerobot_dataset import LeRobotDataset

    info = json.loads((root / "meta" / "info.json").read_text(encoding="utf-8"))
    ds = LeRobotDataset("local/m1lite-sim", root=root)
    assert len(ds) == info["total_frames"] > 0
    act = np.stack([ds.hf_dataset[i]["action"].numpy() for i in range(len(ds))])
    st = np.stack([ds.hf_dataset[i]["observation.state"].numpy() for i in range(len(ds))])
    frame = ds[0]
    assert tuple(frame["observation.images.forward"].shape) == (3, 48, 64)
    return info, act, st


def test_record_no_leader(tmp_path: Path) -> None:
    root = _record(tmp_path)
    info, act, st = _load(root)
    assert info["robot_type"] == "faibot_m1_lite"
    for k in ("action", "observation.state"):
        assert info["features"][k]["names"] == EXPECTED_NAMES
        assert info["features"][k]["shape"] == [16]
    assert [k for k in info["features"] if k.startswith("observation.images.")] == [
        "observation.images.forward",
        "observation.images.wrist_left",
        "observation.images.wrist_right",
    ]
    assert act.shape[1] == st.shape[1] == 16
    assert np.isfinite(act).all()
    # Không phím: tay giữ yên ở hold; đế khoá ghi 0; lift chưa về gốc ghi 0.
    np.testing.assert_allclose(act[:, :12], st[:, :12], atol=1e-4)
    assert (act[:, 12:] == 0).all()


def test_record_one_leader_mirror(tmp_path: Path) -> None:
    cal = tmp_path / "leader-cal"
    _leader_cal(cal, "lead_leader")
    root = _record(
        tmp_path,
        "--teleop.id=lead",
        f"--teleop.calibration_dir={cal}",
        "--teleop.leader_port=sim",
        "--teleop.leader_mode=mirror",
    )
    _, act, _ = _load(root)
    pan_l, pan_r = EXPECTED_NAMES.index("arm_left_shoulder_pan.pos"), EXPECTED_NAMES.index("arm_right_shoulder_pan.pos")
    np.testing.assert_allclose(act[:, pan_r], -act[:, pan_l])
    np.testing.assert_allclose(act[:, 1:6], act[:, 7:12] * np.array([1, 1, 1, -1, 1]))


def test_record_tram_ban(tmp_path: Path) -> None:
    """`--robot.mode=tram_ban`: dataset 12 chiều tay, `robot_type = faibot_m1_lite_tram_ban`, nạp lại được."""
    root = _record(tmp_path, "--robot.mode=tram_ban")
    info, act, st = _load(root)
    assert info["robot_type"] == "faibot_m1_lite_tram_ban"
    for k in ("action", "observation.state"):
        assert info["features"][k]["names"] == EXPECTED_NAMES[:12]
        assert info["features"][k]["shape"] == [12]
    assert act.shape[1] == st.shape[1] == 12
    np.testing.assert_allclose(act, st, atol=1e-4)
    from lerobot.datasets.dataset_metadata import LeRobotDatasetMetadata

    assert LeRobotDatasetMetadata("local/m1lite-sim", root=root).robot_type == "faibot_m1_lite_tram_ban"
