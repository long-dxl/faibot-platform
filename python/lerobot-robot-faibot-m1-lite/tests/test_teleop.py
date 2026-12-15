# SPDX-License-Identifier: Apache-2.0
"""Teleop gộp `faibot_m1_lite_leader`: không leader (bàn phím), 1 leader 3 chế độ, 2 leader; luôn 16 khoá."""

from __future__ import annotations

import json
from collections.abc import Callable
from pathlib import Path
from typing import Any

import pytest

from lerobot_robot_faibot_m1_lite import FEATURES, FaibotM1Lite, FaibotM1LiteLeader, FaibotM1LiteLeaderConfig, link
from lerobot_robot_faibot_m1_lite.sim import sim_bank

from .conftest import UNLOCKED_BASE, Keys

MakeRobot = Callable[..., FaibotM1Lite]
MakeTeleop = Callable[..., tuple[FaibotM1LiteLeader, Keys]]
SO_JOINTS = ["shoulder_pan", "shoulder_lift", "elbow_flex", "wrist_flex", "wrist_roll", "gripper"]


def _tick(t: FaibotM1LiteLeader, dt: float = 0.05) -> dict[str, float]:
    """Một vòng teleop với dt giả."""
    if t._t is not None:
        t._t -= dt
    a = t.get_action()
    assert list(a) == list(FEATURES)
    assert all(isinstance(v, float) for v in a.values())
    return a


def _leader_cal(dir_: Path, name: str) -> None:
    """File calibration SO-101 leader (định dạng LeRobot) để leader giả kết nối không cần calibrate."""
    dir_.mkdir(parents=True, exist_ok=True)
    cal = {
        j: {"id": i + 1, "drive_mode": 0, "homing_offset": 0, "range_min": 1024, "range_max": 3072}
        for i, j in enumerate(SO_JOINTS)
    }
    cal["wrist_roll"].update(range_min=0, range_max=4095)
    (dir_ / f"{name}.json").write_text(json.dumps(cal), encoding="utf-8")


def _set_leader(t: FaibotM1LiteLeader, key: str, raw: dict[str, int]) -> dict[str, float]:
    """Đặt vị trí thô các khớp leader giả; trả action của chính leader đó (độ / %)."""
    lead = t.leaders[key]
    bank = sim_bank(lead.bus)
    for j, v in raw.items():
        bank.servos[lead.bus.motors[j].id].actual = v
    return lead.get_action()


def test_requires_robot_in_process(make_teleop: MakeTeleop) -> None:
    t, _ = make_teleop(use_keyboard=False)
    t.connect()
    with pytest.raises(RuntimeError, match="faibot_m1_lite"):
        t.get_action()


def test_no_leader_holds_then_jogs(make_robot: MakeRobot, make_teleop: MakeTeleop) -> None:
    r = make_robot()
    bank = sim_bank(r.buses["left"])
    bank.servos[r.layout.arm["arm_left_elbow_flex"].a.id].actual = 2048 + 114  # ~10°
    r.configure()  # hold đọc lại sau configure
    r._publish()
    t, keys = make_teleop()
    t.connect()
    a = _tick(t)
    assert a["arm_left_elbow_flex.pos"] == pytest.approx(r.hold["arm_left_elbow_flex.pos"])
    assert a["arm_left_elbow_flex.pos"] == pytest.approx(10.02, abs=0.01)
    # Nhích: tay trái mặc định, i = elbow +, 30 độ/s × 0,1 s.
    keys.down = {"i"}
    a = _tick(t, 0.1)
    assert a["arm_left_elbow_flex.pos"] == pytest.approx(r.hold["arm_left_elbow_flex.pos"] + 3.0)
    # Chọn tay phải, kẹp mở (v) 50 %/s.
    keys.down = {"2", "v"}
    a = _tick(t, 0.1)
    assert a["arm_right_gripper.pos"] == pytest.approx(r.hold["arm_right_gripper.pos"] + 5.0)
    assert a["arm_left_elbow_flex.pos"] == pytest.approx(r.hold["arm_left_elbow_flex.pos"] + 3.0)
    # Kẹp không vượt 0–100.
    keys.down = {"v"}
    for _ in range(50):
        a = _tick(t, 0.1)
    assert a["arm_right_gripper.pos"] == 100.0
    # Đế khoá: phím đế không có tác dụng; lift chưa về gốc: giữ.
    keys.down = {"w", "a", "z", "u"}
    a = _tick(t)
    assert (a["x.vel"], a["y.vel"], a["theta.vel"], a["lift_axis.height_mm"]) == (0.0, 0.0, 0.0, 0.0)
    # Không có phím thoát: q không làm gì.
    keys.down = {"q"}
    _tick(t)
    assert t.is_connected


def test_new_session_resets_targets(make_robot: MakeRobot, make_teleop: MakeTeleop) -> None:
    r = make_robot()
    t, keys = make_teleop()
    t.connect()
    _tick(t)
    keys.down = {"i"}
    _tick(t, 0.1)
    keys.down = set()
    r.disconnect()
    r.connect(calibrate=False)
    a = _tick(t)
    assert a["arm_left_elbow_flex.pos"] == pytest.approx(r.hold["arm_left_elbow_flex.pos"])


def test_base_keys_when_unlocked(make_robot: MakeRobot, make_teleop: MakeTeleop) -> None:
    make_robot(**UNLOCKED_BASE)
    t, keys = make_teleop()
    t.connect()
    keys.down = {"w", "a", "z"}
    a = _tick(t)
    # Chéo 0,1·√2 m/s vượt trần 0,1: co cả ba thành phần cùng tỉ lệ 1/√2 (giữ hướng).
    assert (a["x.vel"], a["y.vel"], a["theta.vel"]) == pytest.approx((0.1 / 2**0.5, 0.1 / 2**0.5, 30.0 / 2**0.5))
    keys.down = {"s", "x"}
    a = _tick(t)
    assert (a["x.vel"], a["theta.vel"]) == pytest.approx((-0.1, -30.0))
    # r tăng mức khi bấm xuống, không tăng tiếp khi còn giữ; trần (lift chưa về gốc: 0,1 m/s, 30 độ/s) vẫn áp.
    keys.down = {"r"}
    _tick(t)
    _tick(t)
    assert t._speed == 1
    keys.down = {"d"}
    a = _tick(t)
    assert a["y.vel"] == pytest.approx(-0.1)
    keys.down = set()
    a = _tick(t)
    assert (a["x.vel"], a["y.vel"], a["theta.vel"]) == (0.0, 0.0, 0.0)


def test_lift_keys_when_homed(make_robot: MakeRobot, make_teleop: MakeTeleop) -> None:
    """Logic u/j khi lift đã về gốc (bản này chưa có về gốc: giả trạng thái robot)."""
    make_robot()
    st = link.current()
    assert st is not None
    link.publish(
        link.RobotState(
            session=st.session,
            hold=st.hold,
            present=st.present,
            base_unlocked=False,
            base_caps=None,
            lift_homed=True,
            lift_height_mm=200.0,
            lift_limits_mm=(0.0, 600.0),
        )
    )
    t, keys = make_teleop()
    t.connect()
    assert _tick(t)["lift_axis.height_mm"] == 200.0
    keys.down = {"u"}
    a = _tick(t, 0.1)
    assert a["lift_axis.height_mm"] == pytest.approx(215.0)
    for _ in range(10):
        a = _tick(t, 0.1)
    assert a["lift_axis.height_mm"] == pytest.approx(250.0)  # vượt tối đa 50 mm so với độ cao đọc
    keys.down = set()
    a = _tick(t)
    assert a["lift_axis.height_mm"] == 200.0


@pytest.mark.parametrize("mode", ["left", "right", "mirror"])
def test_one_leader(make_robot: MakeRobot, make_teleop: MakeTeleop, tmp_path: Path, mode: str) -> None:
    r = make_robot()
    _leader_cal(tmp_path / "leader-cal", "lead_leader")
    t, _ = make_teleop(leader_port="sim", leader_mode=mode, use_keyboard=False)
    t.connect()
    raw = {"shoulder_pan": 2300, "shoulder_lift": 1800, "elbow_flex": 2500, "wrist_flex": 2000, "wrist_roll": 3000}
    raw["gripper"] = 2600
    lead = _set_leader(t, "single", raw)
    a = _tick(t)
    hold = r.hold
    driven = {"left": ["left"], "right": ["right"], "mirror": ["left", "right"]}[mode]
    for side in ("left", "right"):
        for j in SO_JOINTS:
            k = f"arm_{side}_{j}.pos"
            if side not in driven:
                assert a[k] == hold[k]
                continue
            want = lead[f"{j}.pos"]
            if mode == "mirror" and side == "right" and j in ("shoulder_pan", "wrist_roll"):
                want = -want
            assert a[k] == pytest.approx(want)
    assert all(a[f"arm_{side}_shoulder_pan.pos"] != 0.0 for side in driven)
    # Bàn phím tắt: đế 0, lift giữ.
    assert (a["x.vel"], a["lift_axis.height_mm"]) == (0.0, 0.0)
    # Gửi thẳng vào robot được (16 khoá).
    r.send_action(a)


def test_one_leader_sign_offset(make_robot: MakeRobot, make_teleop: MakeTeleop, tmp_path: Path) -> None:
    make_robot()
    _leader_cal(tmp_path / "leader-cal", "lead_leader")
    t, _ = make_teleop(
        leader_port="sim", use_keyboard=False, joint_sign={"elbow_flex": -1}, joint_offset_deg={"wrist_flex": 5.0}
    )
    t.connect()
    lead = _set_leader(t, "single", {"elbow_flex": 2500, "wrist_flex": 2000})
    a = _tick(t)
    assert a["arm_left_elbow_flex.pos"] == pytest.approx(-lead["elbow_flex.pos"])
    assert a["arm_left_wrist_flex.pos"] == pytest.approx(lead["wrist_flex.pos"] + 5.0)


def test_two_leaders(make_robot: MakeRobot, make_teleop: MakeTeleop, tmp_path: Path) -> None:
    r = make_robot(layout="paired")
    _leader_cal(tmp_path / "leader-cal", "lead_left")
    _leader_cal(tmp_path / "leader-cal", "lead_right")
    t, _ = make_teleop(left_leader_port="sim:a", right_leader_port="sim:b", use_keyboard=False)
    t.connect()
    left = _set_leader(t, "left", {"shoulder_pan": 2300, "elbow_flex": 2400})
    right = _set_leader(t, "right", {"shoulder_pan": 1800, "elbow_flex": 1700})
    a = _tick(t)
    for j in SO_JOINTS:
        assert a[f"arm_left_{j}.pos"] == pytest.approx(left[f"{j}.pos"])
        assert a[f"arm_right_{j}.pos"] == pytest.approx(right[f"{j}.pos"])
    assert a["arm_left_shoulder_pan.pos"] != a["arm_right_shoulder_pan.pos"]
    r.send_action(a)


@pytest.mark.parametrize(
    ("kw", "match"),
    [
        ({"leader_port": "sim", "left_leader_port": "sim"}, "chỉ khai"),
        ({"left_leader_port": "sim"}, "cả left_leader_port"),
        ({"leader_mode": "both"}, "leader_mode"),
        ({"joint_sign": {"elbow_flex": 2}}, "joint_sign"),
        ({"joint_sign": {"gripper": -1}}, "joint_sign"),
        ({"joint_offset_deg": {"wrist_flex": float("nan")}}, "joint_offset_deg"),
        ({"jog_deg_per_s": 0}, "jog_deg_per_s"),
    ],
)
def test_bad_teleop_config(kw: dict[str, Any], match: str) -> None:
    with pytest.raises(ValueError, match=match):
        FaibotM1LiteLeaderConfig(**kw)


def test_num_leaders() -> None:
    assert FaibotM1LiteLeaderConfig().num_leaders == 0
    assert FaibotM1LiteLeaderConfig(leader_port="sim").num_leaders == 1
    assert FaibotM1LiteLeaderConfig(left_leader_port="sim", right_leader_port="sim").num_leaders == 2


@pytest.mark.parametrize(
    "kw",
    [
        {"leader_port": "/dev/ttyACM9"},
        {"left_leader_port": "sim", "right_leader_port": "/dev/ttyACM9"},
    ],
)
def test_leader_hardware_gate(make_teleop: MakeTeleop, kw: dict[str, Any], monkeypatch: pytest.MonkeyPatch) -> None:
    """Leader trên cổng thật bị chặn bởi cờ phần cứng trước khi mở cổng."""
    from lerobot_robot_faibot_m1_lite import M1LiteHardwareLockedError

    opened: list[str] = []
    t, _ = make_teleop(use_keyboard=False, **kw)
    for lead in t.leaders.values():
        monkeypatch.setattr(lead.bus, "connect", lambda *a, _p=lead.config.port, **k: opened.append(_p))
    with pytest.raises(M1LiteHardwareLockedError):
        t.connect()
    assert opened == []
