# SPDX-License-Identifier: Apache-2.0
"""Hai chế độ `tram_ban` / `di_dong` (docs/M1-LITE-lerobot.md mục 1.3) trên bus giả: feature 12/16, robot_type,
dò bánh/lift lệch chế độ hai chiều, không gói nào ngoài ping tới ID bánh/lift ở trạm bàn, teleop 12 khoá,
calibration chung."""

from __future__ import annotations

import json
from collections.abc import Callable
from pathlib import Path
from typing import Any

import pytest
from lerobot.robots.utils import make_robot_from_config
from lerobot.utils.constants import ACTION, OBS_STR
from lerobot.utils.feature_utils import combine_feature_dicts, hw_to_dataset_features

import lerobot_robot_faibot_m1_lite.faibot_m1_lite as robot_mod
from lerobot_robot_faibot_m1_lite import (
    FaibotM1Lite,
    FaibotM1LiteConfig,
    FaibotM1LiteLeader,
    FaibotM1LiteLeaderConfig,
    M1LiteConfigMismatchError,
    link,
)
from lerobot_robot_faibot_m1_lite.layout import physical_servos
from lerobot_robot_faibot_m1_lite.sim import SimServo, sim_bank

from .conftest import UNLOCKED_BASE, Keys, sim_cameras
from .test_plugin import EXPECTED_FEATURES, EXPECTED_NAMES

MakeRobot = Callable[..., FaibotM1Lite]
MakeTeleop = Callable[..., tuple[FaibotM1LiteLeader, Keys]]

# Mục 1.3: 12 khoá tay đúng thứ tự mục 1.2 (viết tay qua bảng 16 chiều, không suy từ code của gói).
ARM_NAMES = EXPECTED_NAMES[:12]
assert ARM_NAMES[-1] == "arm_right_gripper.pos"


def _features(robot: FaibotM1Lite) -> dict[str, dict[str, Any]]:
    feats = combine_feature_dicts(
        hw_to_dataset_features(robot.action_features, ACTION, True),
        hw_to_dataset_features(robot.observation_features, OBS_STR, True),
    )
    return {k: {kk: v[kk] for kk in ("dtype", "shape", "names")} for k, v in feats.items()}


def _probe(robot: FaibotM1Lite) -> list[tuple[str, int]]:
    """(bus, ID) của 3 bánh và lift theo file cấu hình servo."""
    return [(s.bus, s.id) for s in physical_servos(robot.layout) if s.role in ("wheel", "lift")]


def _add_base_lift(robot: FaibotM1Lite) -> None:
    for s in physical_servos(robot.layout):
        if s.role in ("wheel", "lift"):
            bus = robot.buses[s.bus]
            sim_bank(bus).servos[s.id] = SimServo(s.id, int(bus.model_number_table[s.model]))


# ---- feature, robot_type ----


@pytest.mark.parametrize("layout", ["single", "paired"])
@pytest.mark.parametrize(("mode", "n"), [("tram_ban", 12), ("di_dong", 16)])
def test_dataset_features_per_mode(
    make_config: Callable[..., FaibotM1LiteConfig], layout: str, mode: str, n: int
) -> None:
    robot = FaibotM1Lite(make_config(layout=layout, mode=mode, cameras=sim_cameras(640, 480)))
    names = EXPECTED_NAMES[:n]
    vector = {"dtype": "float32", "shape": (n,), "names": names}
    want = {**EXPECTED_FEATURES, "action": vector, "observation.state": vector}
    got = _features(robot)
    assert list(got) == list(want)
    assert got == want
    assert robot.name == robot.robot_type == ("faibot_m1_lite_tram_ban" if mode == "tram_ban" else "faibot_m1_lite")


def test_default_mode_is_di_dong(make_config: Callable[..., FaibotM1LiteConfig]) -> None:
    cfg = make_config()
    assert cfg.mode == "di_dong"
    assert FaibotM1Lite(cfg).robot_type == "faibot_m1_lite"


def test_factory_tram_ban(make_config: Callable[..., FaibotM1LiteConfig]) -> None:
    """Cùng `--robot.type=faibot_m1_lite`; chế độ chỉ đổi tên đối tượng, không đổi lớp hay type đăng ký."""
    robot = make_robot_from_config(make_config(mode="tram_ban"))
    assert isinstance(robot, FaibotM1Lite)
    assert robot.robot_type == "faibot_m1_lite_tram_ban"
    assert FaibotM1Lite.name == "faibot_m1_lite"
    assert robot.config.type == "faibot_m1_lite"


@pytest.mark.parametrize(
    ("kw", "match"),
    [
        ({"mode": "ban"}, "mode"),
        ({"mode": "tram_ban", **UNLOCKED_BASE}, "tram_ban"),
        ({"mode": "tram_ban", "base_wheel_radius_m": 0.05}, "base_wheel_radius_m"),
        ({"mode": "tram_ban", "allow_base_lift_from_action": True}, "allow_base_lift_from_action"),
    ],
)
def test_bad_mode_config(make_config: Callable[..., FaibotM1LiteConfig], kw: dict[str, Any], match: str) -> None:
    with pytest.raises(ValueError, match=match):
        make_config(**kw)


def test_same_calibration_file_both_modes(
    make_config: Callable[..., FaibotM1LiteConfig], monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """Thư mục calibration mặc định theo type `faibot_m1_lite`, không theo chế độ (mục 1.3 điều 3)."""
    import lerobot.robots.robot as base_robot

    monkeypatch.setattr(base_robot, "HF_LEROBOT_CALIBRATION", tmp_path / "home")
    a = FaibotM1Lite(make_config(mode="tram_ban", calibration_dir=None))
    b = FaibotM1Lite(make_config(mode="di_dong", calibration_dir=None))
    assert a.calibration_fpath == b.calibration_fpath
    assert a.calibration_dir.name == "faibot_m1_lite"


# ---- trạm bàn chạy ----


@pytest.mark.parametrize("layout", ["single", "paired"])
def test_tram_ban_runs_without_touching_base_lift(make_robot: MakeRobot, layout: str) -> None:
    r = make_robot(mode="tram_ban", layout=layout)
    obs = r.get_observation()
    assert list(obs) == [*ARM_NAMES, "forward", "wrist_left", "wrist_right"]
    sent = r.send_action(dict.fromkeys(ARM_NAMES, 1.0))
    assert list(sent) == ARM_NAMES
    with pytest.raises(ValueError, match="thừa"):
        r.send_action({**dict.fromkeys(ARM_NAMES, 0.0), "x.vel": 0.0})
    r.disconnect()
    for bus_name, id_ in _probe(r):
        # Gói duy nhất tới ID bánh/lift: ping dò lúc kết nối (1 + số lần thử lại), không đọc, không ghi.
        assert sim_bank(r.buses[bus_name]).traffic_to(id_) == ["ping"] * (1 + robot_mod._PROBE_RETRY)
    arm = {s.name for s in physical_servos(r.layout) if s.role in ("arm", "pair_b")}
    assert all(set(bus.motors) <= arm for bus in r.buses.values())
    assert link.current() is None


def test_tram_ban_calibrate_keeps_wheel_entries(make_robot: MakeRobot, monkeypatch: pytest.MonkeyPatch) -> None:
    """Calibrate lại tay ở trạm bàn giữ nguyên mục bánh của file chung (bánh chỉ calibrate được ở di động)."""
    d = make_robot(connect=False, mode="di_dong")
    wheels = {n: c for n, c in d._sim_calibration().items() if n.startswith("base_")}
    d.calibration = d._sim_calibration()
    d._save_calibration()
    r = make_robot(connect=False, mode="tram_ban")
    for bus in r.buses.values():
        bus.connect()
    monkeypatch.setattr("builtins.input", lambda *_: "c")
    banks = [sim_bank(bus) for bus in r.buses.values()]
    calls = {"n": 0}

    def enter() -> bool:
        calls["n"] += 1
        if calls["n"] == 1:
            for bank in banks:
                for s in bank.servos.values():
                    s.actual += 500
            return False
        return True

    monkeypatch.setattr(robot_mod, "_enter_pressed", enter)
    r.calibrate()
    data = json.loads(r.calibration_fpath.read_text(encoding="utf-8"))
    assert list(data) == [s.name for s in physical_servos(r.layout) if s.role != "lift"]
    for n, c in wheels.items():
        assert data[n]["homing_offset"] == c.homing_offset
        assert (data[n]["range_min"], data[n]["range_max"]) == (c.range_min, c.range_max)
    assert data["arm_left_elbow_flex"]["range_max"] - data["arm_left_elbow_flex"]["range_min"] == 500
    for bus in r.buses.values():
        bus.disconnect(False)


# ---- lệch chế độ ----


def _no_state_change(r: FaibotM1Lite) -> None:
    # Chỉ ping dò (bus không có ID bánh/lift thì không có gói nào), không ghi, cổng đã đóng.
    kinds: set[str] = set()
    for bus in r.buses.values():
        bank = sim_bank(bus)
        assert bank.writes == []
        kinds |= {k for k, _ in bank.traffic}
        assert not bus.is_connected
    assert kinds == {"ping"}
    assert not r.is_connected


@pytest.mark.parametrize("layout", ["single", "paired"])
def test_mismatch_tram_ban_but_base_present(make_robot: MakeRobot, layout: str) -> None:
    r = make_robot(connect=False, mode="tram_ban", layout=layout)
    _add_base_lift(r)
    with pytest.raises(M1LiteConfigMismatchError, match=r"--robot\.mode=di_dong") as e:
        r.connect(calibrate=False)
    assert e.value.code == "hal.config_mismatch"
    assert e.value.mode == "tram_ban" and e.value.suggested_mode == "di_dong"
    assert set(e.value.found) == {"base_left_wheel", "base_back_wheel", "base_right_wheel", "lift_axis"}
    _no_state_change(r)


def test_mismatch_tram_ban_lift_only(make_robot: MakeRobot) -> None:
    r = make_robot(connect=False, mode="tram_ban")
    bus = r.buses[r.layout.lift.bus]
    sim_bank(bus).servos[r.layout.lift.id] = SimServo(r.layout.lift.id, int(bus.model_number_table["sts3095"]))
    with pytest.raises(M1LiteConfigMismatchError) as e:
        r.connect(calibrate=False)
    assert e.value.found == ["lift_axis"]


@pytest.mark.parametrize("layout", ["single", "paired"])
def test_mismatch_di_dong_but_no_base(make_robot: MakeRobot, layout: str) -> None:
    r = make_robot(connect=False, mode="di_dong", layout=layout)
    for bus_name, id_ in _probe(r):
        del sim_bank(r.buses[bus_name]).servos[id_]
    with pytest.raises(M1LiteConfigMismatchError, match=r"--robot\.mode=tram_ban") as e:
        r.connect(calibrate=False)
    assert e.value.suggested_mode == "tram_ban"
    assert e.value.found == []
    _no_state_change(r)


def test_mismatch_di_dong_partial(make_robot: MakeRobot) -> None:
    """Thấy bánh, thiếu lift: không gợi ý đổi chế độ, báo kiểm dây/nguồn."""
    r = make_robot(connect=False, mode="di_dong")
    del sim_bank(r.buses[r.layout.lift.bus]).servos[r.layout.lift.id]
    with pytest.raises(M1LiteConfigMismatchError, match="Kiểm dây") as e:
        r.connect(calibrate=False)
    assert e.value.suggested_mode is None
    assert e.value.missing == ["lift_axis"]


def test_di_dong_probe_then_runs(make_robot: MakeRobot) -> None:
    r = make_robot(mode="di_dong", **UNLOCKED_BASE)
    assert r.is_connected
    lift = sim_bank(r.buses[r.layout.lift.bus])
    # Lift khoá: chỉ ping dò, không đọc/ghi.
    assert lift.traffic_to(r.layout.lift.id) == ["ping"]


# ---- teleop ----


def test_teleop_tram_ban_returns_12(make_robot: MakeRobot, make_teleop: MakeTeleop) -> None:
    r = make_robot(mode="tram_ban")
    t, keys = make_teleop(use_keyboard=False)
    t.connect()
    assert list(t.action_features) == ARM_NAMES
    keys.down = {"w", "a", "z", "u", "r"}  # phím đế/lift: không tác dụng
    a1 = t.get_action()
    a2 = t.get_action()
    assert list(a1) == list(a2) == ARM_NAMES
    assert a1 == pytest.approx({k: r.hold[k] for k in ARM_NAMES})
    r.send_action(a2)
    keys.down = {"2", "i"}
    t.get_action()
    a3 = t.get_action()
    assert list(a3) == ARM_NAMES
    assert a3["arm_right_elbow_flex.pos"] >= r.hold["arm_right_elbow_flex.pos"]


def test_teleop_di_dong_still_16(make_robot: MakeRobot, make_teleop: MakeTeleop) -> None:
    make_robot(mode="di_dong")
    t, _ = make_teleop(use_keyboard=False)
    t.connect()
    assert list(t.get_action()) == EXPECTED_NAMES
    assert list(t.action_features) == EXPECTED_NAMES


@pytest.mark.parametrize(("teleop_mode", "robot_mode"), [("di_dong", "tram_ban"), ("tram_ban", "di_dong")])
def test_teleop_mode_mismatch(
    make_robot: MakeRobot, make_teleop: MakeTeleop, teleop_mode: str, robot_mode: str
) -> None:
    make_robot(mode=robot_mode)
    t, _ = make_teleop(use_keyboard=False, mode=teleop_mode)
    t.connect()
    with pytest.raises(RuntimeError, match=r"hal\.config_mismatch"):
        t.get_action()


def test_teleop_bad_mode() -> None:
    with pytest.raises(ValueError, match="mode"):
        FaibotM1LiteLeaderConfig(mode="ban")


def test_teleop_one_leader_tram_ban(make_robot: MakeRobot, make_teleop: MakeTeleop, tmp_path: Path) -> None:
    from .test_teleop import _leader_cal

    cal = tmp_path / "leader-cal"
    _leader_cal(cal, "lead_leader")
    make_robot(mode="tram_ban")
    t, _ = make_teleop(use_keyboard=False, calibration_dir=cal, leader_port="sim", leader_mode="mirror")
    t.connect()
    a = t.get_action()
    assert list(a) == ARM_NAMES
    assert a["arm_right_shoulder_pan.pos"] == pytest.approx(-a["arm_left_shoulder_pan.pos"])
