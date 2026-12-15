# SPDX-License-Identifier: Apache-2.0
"""TM.14: dataset Faibot M1 do Studio ghi trên bus ảo.

Studio chạy runtime thật, VirtualM1, recorder.worker thật và hai camera giả. e2e
`apps/studio/e2e/m1-record.spec.ts` ghi 2 episode, lấy file khỏi OPFS rồi chạy file này với
M1_STUDIO_DATASET=<thư mục dataset>, M1_STUDIO_REPO_ID=<ns/tên>.
- Episode 0: hai tay đối xứng (12 khớp được lái).
- Episode 1: chỉ tay trái; giữa episode, người đẩy tay phải đang giữ lực (lỗi giả `right_arm_pushed`:
  right_pan, right_elbow) rồi lift bị nâng từ ngoài (`lift_raised`).
Kiểm theo ADR ghi dataset M1 (LOG-GD0 22/11):
- LeRobotDataset 0.6.1 nạp được, lặp hết khung bằng PyAV và torchcodec, ảnh mọi camera đúng cỡ;
- `robot_type = faibot_m1`; `action`, `observation.state` float32 (15,), names theo
  `spec.all_joint_names()`;
- khớp giữ yên (tay phải ở episode 1): action một giá trị cả episode (goal đang giữ), bằng vị trí
  đọc ở khung đầu; khớp bị đẩy thì vị trí đọc rời xa goal giữ mà action không đổi;
- lift khoá: action = vị trí đọc ở từng khung, trùng từng bit, và đổi khi lift bị nâng;
- khớp được lái: action đổi theo leader.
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

# Thứ tự `spec.all_joint_names()` của SDK M1, viết tay làm trọng tài (như test_dataset_v3_m1.py).
SPEC_ORDER = [
    *(f"left_{j}" for j in ("pan", "shoulder", "elbow", "wrist_flex", "wrist_yaw", "wrist_roll", "gripper")),
    *(f"right_{j}" for j in ("pan", "shoulder", "elbow", "wrist_flex", "wrist_yaw", "wrist_roll", "gripper")),
    "lift",
]
NAMES = [f"{j}.pos" for j in SPEC_ORDER]
RIGHT = [i for i, j in enumerate(SPEC_ORDER) if j.startswith("right_")]
LEFT = [i for i, j in enumerate(SPEC_ORDER) if j.startswith("left_")]
LIFT = SPEC_ORDER.index("lift")
PUSHED = [SPEC_ORDER.index("right_pan"), SPEC_ORDER.index("right_elbow")]
# Đẩy 0,3 rad và 0,2 rad (~17°, ~11°): vị trí đọc phải rời goal giữ hơn ngưỡng này (độ).
PUSH_MIN_DEG = 5.0
# Lift nâng 0,1 m = 20 % hành trình.
LIFT_MIN_PERCENT = 10.0


@pytest.fixture(scope="module")
def studio_dataset() -> tuple[Path, str]:
    raw = os.environ.get("M1_STUDIO_DATASET", "")
    repo = os.environ.get("M1_STUDIO_REPO_ID", "")
    if raw == "" or repo == "":
        pytest.skip("chưa có M1_STUDIO_DATASET/M1_STUDIO_REPO_ID: chạy qua e2e m1-record.spec.ts")
    root = Path(raw)
    if not (root / "meta" / "info.json").is_file():
        pytest.fail(f"không phải dataset: {root}")
    return root, repo


def _frames(root: Path) -> dict[str, np.ndarray]:
    """Mọi khung của data/*.parquet theo thứ tự (episode_index, frame_index)."""
    tables = [pq.read_table(p) for p in sorted((root / "data").rglob("*.parquet"))]
    ep = np.concatenate([t.column("episode_index").to_numpy() for t in tables])
    fi = np.concatenate([t.column("frame_index").to_numpy() for t in tables])
    order = np.lexsort((fi, ep))
    out: dict[str, np.ndarray] = {"episode_index": ep[order]}
    for key in ("action", "observation.state"):
        rows = [np.asarray(x, dtype=np.float32) for t in tables for x in t.column(key).to_pylist()]
        out[key] = np.stack(rows)[order]
    return out


def test_tm14_info(studio_dataset: tuple[Path, str]) -> None:
    root, _ = studio_dataset
    info: dict[str, Any] = json.loads((root / "meta" / "info.json").read_text(encoding="utf-8"))
    assert info["robot_type"] == "faibot_m1"
    assert info["total_episodes"] == 2
    for key in ("action", "observation.state"):
        f = info["features"][key]
        assert f["dtype"] == "float32"
        assert f["shape"] == [15]
        assert f["names"] == NAMES
    cams = [k for k in info["features"] if k.startswith("observation.images.")]
    assert len(cams) >= 2, cams


@pytest.mark.parametrize("backend", ["pyav", "torchcodec"])
def test_tm14_lerobot_loads(studio_dataset: tuple[Path, str], backend: str) -> None:
    root, repo = studio_dataset
    ds = LeRobotDataset(repo, root=root, video_backend=backend)
    assert ds.meta.total_episodes == 2
    assert ds.meta.robot_type == "faibot_m1"
    assert ds.meta.features["action"]["names"] == NAMES
    assert tuple(ds.meta.features["observation.state"]["shape"]) == (15,)
    cams = list(ds.meta.camera_keys)
    assert len(cams) >= 2
    for i in range(len(ds)):
        item = ds[i]
        for key in ("action", "observation.state"):
            assert tuple(item[key].shape) == (15,), (i, key)
            assert bool(item[key].isfinite().all()), (i, key)
        for cam in cams:
            h, w, _ = ds.meta.features[cam]["shape"]
            assert tuple(item[cam].shape) == (3, h, w), (i, cam)


def test_tm14_action_adr(studio_dataset: tuple[Path, str]) -> None:
    root, _ = studio_dataset
    fr = _frames(root)
    act, st, ep = fr["action"], fr["observation.state"], fr["episode_index"]
    for e in (0, 1):
        a, s = act[ep == e], st[ep == e]
        assert len(a) >= 20, (e, len(a))
        # lift khoá: action = vị trí đọc ở từng khung, trùng từng bit
        assert np.array_equal(a[:, LIFT].view(np.uint32), s[:, LIFT].view(np.uint32)), e
        # tay trái luôn được lái: action đổi theo leader
        assert float(np.ptp(a[:, LEFT[0]])) > 0.5, e
    mirror, left, left_st = act[ep == 0], act[ep == 1], st[ep == 1]
    # episode 0: hai tay đối xứng, tay phải được lái
    assert float(np.ptp(mirror[:, RIGHT[0]])) > 0.5
    # episode 1: tay phải giữ yên, action = goal đang giữ (một giá trị cả episode) = vị trí đọc ở khung đầu
    for i in RIGHT:
        col = left[:, i]
        assert np.unique(col).size == 1, (SPEC_ORDER[i], np.unique(col)[:5])
        assert col[0] == left_st[0, i], (SPEC_ORDER[i], float(col[0]), float(left_st[0, i]))
    # khớp bị đẩy: vị trí đọc rời goal giữ, action không theo
    for i in PUSHED:
        gap = float(np.abs(left[:, i] - left_st[:, i]).max())
        assert gap > PUSH_MIN_DEG, (SPEC_ORDER[i], gap)
    # lift bị nâng giữa episode 1: action theo vị trí đọc
    assert float(np.ptp(left[:, LIFT])) > LIFT_MIN_PERCENT
