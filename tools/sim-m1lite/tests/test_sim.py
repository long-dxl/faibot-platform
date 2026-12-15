# SPDX-License-Identifier: Apache-2.0
"""SIM.1–SIM.4: sim Pick & place trạm bàn M1 bản gọn (docs/M1-LITE-policy.md).

Cần `.cache/m1.xml` (chạy `python mjcf.py` trên máy có checkout robot); thiếu thì bỏ qua cả tệp.
"""

from __future__ import annotations

import importlib.util
import xml.etree.ElementTree as ET
from pathlib import Path

import numpy as np
import pytest

import mjcf

if not mjcf.CACHE.is_file():
    pytest.skip("thiếu .cache/m1.xml (python mjcf.py)", allow_module_level=True)

from env import CAMERAS, FEATURES, GRIPPER_MAX, ROBOT_TYPE, H, PickPlaceEnv, W, from_lerobot, to_lerobot
from expert import EPISODE_STEPS, Expert
from gen_demos import REPO_ID, generate, run_expert

CORE = Path(__file__).resolve().parents[3]
PLUGIN_CONSTANTS = CORE / "python/lerobot-robot-faibot-m1-lite/src/lerobot_robot_faibot_m1_lite/constants.py"


@pytest.fixture(scope="module")
def env() -> PickPlaceEnv:
    return PickPlaceEnv()


@pytest.fixture(scope="module")
def expert(env: PickPlaceEnv) -> Expert:
    return Expert(env)


def test_sim1_canh_tu_mjcf_ghim_khong_mesh(env: PickPlaceEnv) -> None:
    xml = mjcf.build_scene(mjcf.load_robot_xml())
    assert "<mesh" not in xml
    assert 'type="mesh"' not in xml
    assert 'mesh="' not in xml
    m = env.model
    assert m.nmesh == 0
    names = {m.joint(i).name for i in range(m.njnt)}
    assert names.isdisjoint(mjcf.DROP_JOINTS)
    acts = [m.actuator(i).name for i in range(m.nu)]
    assert acts == [f"{s}_{j}" for s in mjcf.SIDES for j in mjcf.MJCF_JOINTS]


def test_sim1_mjcf_ghim_co_g1b_kep_ham_quay(env: PickPlaceEnv) -> None:
    """MJCF 4aaaa56 đã có số G1b (vai 0,475 m, camera đầu chúi 50°), kẹp AM-ARM200 một hàm quay 0–64°
    (không còn ngón trượt, không mimic) và hai camera cổ tay cùng nhìn ra trước, chúi xuống: sim không
    ghi đè."""
    import mujoco

    m, d = env.model, env.data
    assert m.body_pos[m.body("left_shoulder").id][1] == pytest.approx(0.2375)
    assert m.body_pos[m.body("right_shoulder").id][1] == pytest.approx(-0.2375)
    names = {m.joint(i).name for i in range(m.njnt)}
    assert not any("finger" in n or "gripper_b" in n for n in names)
    assert m.neq == 0
    for s in mjcf.SIDES:
        j = m.joint(f"{s}_gripper")
        assert j.type[0] == mujoco.mjtJoint.mjJNT_HINGE
        np.testing.assert_allclose(m.jnt_range[j.id], [0.0, GRIPPER_MAX])
    assert np.degrees(GRIPPER_MAX) == pytest.approx(64.0, abs=1e-3)
    np.testing.assert_allclose(env.hi[5::6], GRIPPER_MAX)
    raw = mjcf.load_robot_xml()
    scene = ET.fromstring(mjcf.build_scene(raw))
    for cam in ET.fromstring(raw).iter("camera"):
        got = next(c for c in scene.iter("camera") if c.get("name") == cam.get("name"))
        assert got.get("xyaxes") == cam.get("xyaxes"), cam.get("name")
    mujoco.mj_resetData(m, d)
    mujoco.mj_forward(m, d)

    def look(cam: str) -> np.ndarray:
        return -d.cam_xmat[m.camera(cam).id].reshape(3, 3)[:, 2]

    assert np.degrees(np.arcsin(-look("head")[2])) == pytest.approx(50.0, abs=0.01)
    lw, rw = look("left_wrist_cam"), look("right_wrist_cam")
    # tư thế 0: tay duỗi ra trước; hai camera cổ tay cùng nhìn ra trước và chúi xuống
    assert float(lw @ rw) > 0.99, (lw, rw)
    assert lw[0] > 0.8, lw
    assert lw[2] < 0, lw


def test_sim1_cache_sai_thi_tu_choi(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    bad = tmp_path / "m1.xml"
    bad.write_text("<mujoco/>", encoding="utf-8")
    monkeypatch.setattr(mjcf, "CACHE", bad)
    with pytest.raises(RuntimeError, match="sha256"):
        mjcf.load_robot_xml()


def test_sim2_ten_thu_tu_trung_plugin() -> None:
    spec = importlib.util.spec_from_file_location("m1lite_constants", PLUGIN_CONSTANTS)
    assert spec is not None
    assert spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    assert mod.features_for(mod.MODE_TRAM_BAN) == FEATURES
    assert len(FEATURES) == 12
    assert mod.robot_type_for(mod.MODE_TRAM_BAN) == ROBOT_TYPE
    assert tuple(CAMERAS) == tuple(mod.CAMERAS)


def test_sim2_don_vi_va_quan_sat(env: PickPlaceEnv, expert: Expert) -> None:
    q = np.array([0.1, -0.5, 1.2, 0.3, -0.2, GRIPPER_MAX / 2] * 2)
    v = to_lerobot(q)
    np.testing.assert_allclose(v[0], np.degrees(0.1), rtol=1e-6)
    np.testing.assert_allclose(v[5], 50.0, rtol=1e-5)
    np.testing.assert_allclose(from_lerobot(v), q, atol=1e-6)
    obs = env.reset(0, expert.home())
    assert obs["observation.state"].shape == (12,)
    assert obs["observation.state"].dtype == np.float32
    for cam in CAMERAS:
        img = obs[f"observation.images.{cam}"]
        assert img.shape == (H, W, 3)
        assert img.dtype == np.uint8
        assert img.std() > 5, f"ảnh {cam} gần như phẳng"


def test_sim3_chuyen_gia_pick_place(env: PickPlaceEnv, expert: Expert) -> None:
    ok = [run_expert(env, expert, s, record=False)[0] for s in range(5)]
    print("SIM.3 chuyên gia", sum(ok), "/", len(ok))
    assert sum(ok) >= 4


def test_sim3_khong_cot_phuong_sai_0(env: PickPlaceEnv, expert: Expert) -> None:
    """Mọi cột action có phương sai > 0 trên vài episode (chuẩn hoá MEAN_STD của ACT)."""
    acts = []
    for s in range(3):
        env.reset(s, expert.home())
        acts.extend(expert.actions())
    std = np.std(np.stack(acts), axis=0)
    assert np.all(std > 0.1), std


def test_sim3_khong_lam_gi_thi_that_bai(env: PickPlaceEnv, expert: Expert) -> None:
    env.reset(0, expert.home())
    hold = to_lerobot(expert.home())
    for _ in range(EPISODE_STEPS):
        env.apply(hold)
    assert not env.success()


def test_sim4_dataset_nap_bang_lerobot(tmp_path: Path) -> None:
    from lerobot.datasets.lerobot_dataset import LeRobotDataset

    root = tmp_path / "ds"
    rep = generate(root, episodes=2)
    assert rep["episodes"] == 2
    ds = LeRobotDataset(REPO_ID, root=root)
    assert ds.meta.robot_type == ROBOT_TYPE
    assert ds.meta.total_episodes == 2
    assert ds.meta.total_frames == 2 * EPISODE_STEPS
    assert ds.meta.features["action"]["names"] == list(FEATURES)
    assert ds.meta.features["observation.state"]["names"] == list(FEATURES)
    item = ds[EPISODE_STEPS + 5]
    for cam in CAMERAS:
        assert tuple(item[f"observation.images.{cam}"].shape) == (3, H, W)
    assert tuple(item["action"].shape) == (12,)
