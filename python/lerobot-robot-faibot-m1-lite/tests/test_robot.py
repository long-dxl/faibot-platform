# SPDX-License-Identifier: Apache-2.0
"""Robot trên bus giả: cổng phần cứng, cấu hình sai, configure bánh, đế khoá, lift khoá, ghép đôi, calibration."""

from __future__ import annotations

import json
from collections.abc import Callable
from pathlib import Path
from typing import Any

import pytest
import scservo_sdk as scs
from lerobot.motors.feetech import tables
from lerobot.motors.feetech.feetech import FeetechMotorsBus

import lerobot_robot_faibot_m1_lite.faibot_m1_lite as robot_mod
from lerobot_robot_faibot_m1_lite import (
    FEATURES,
    FaibotM1Lite,
    FaibotM1LiteConfig,
    M1LiteBaseLimit,
    M1LiteHardwareLockedError,
    M1LiteLayoutError,
    M1LitePairFaultError,
    constants,
    link,
)
from lerobot_robot_faibot_m1_lite.kinematics import BaseGeometry, body_to_wheel_raw
from lerobot_robot_faibot_m1_lite.layout import bus_ids
from lerobot_robot_faibot_m1_lite.sim import sim_bank

from .conftest import UNLOCKED_BASE

MakeRobot = Callable[..., FaibotM1Lite]
ZERO = dict.fromkeys(FEATURES, 0.0)


def _act(**kw: float) -> dict[str, float]:
    a = dict(ZERO)
    for k, v in kw.items():
        a[k.replace("__", ".")] = v
    return a


# ---- cổng phần cứng ----


def test_hardware_gate_refuses_real_port_before_any_packet(
    make_robot: MakeRobot, monkeypatch: pytest.MonkeyPatch
) -> None:
    opened: list[str] = []
    monkeypatch.setattr(scs.PortHandler, "openPort", lambda self: opened.append(self.port_name) or True)
    assert constants.M1_LITE_HARDWARE_READY is False
    r = make_robot(connect=False, ports={"left": "/dev/ttyACM0", "right": "sim"})
    with pytest.raises(M1LiteHardwareLockedError, match="M1_LITE_HARDWARE_READY"):
        r.connect(calibrate=False)
    assert opened == []
    assert sim_bank(r.buses["right"]).packets == 0
    assert not r.buses["right"].is_connected


def test_hardware_gate_open_lets_real_port_through(make_robot: MakeRobot, monkeypatch: pytest.MonkeyPatch) -> None:
    """Cờ bật thì cổng không còn chặn: lỗi tiếp theo là lỗi mở cổng thật, không phải lỗi cờ."""
    monkeypatch.setattr(constants, "M1_LITE_HARDWARE_READY", True)
    r = make_robot(connect=False, ports={"left": "/dev/faibotic-no-such-port", "right": "sim"})
    with pytest.raises(ConnectionError):
        r.connect(calibrate=False)


def test_sim_connects(make_robot: MakeRobot) -> None:
    r = make_robot()
    assert r.is_connected and r.is_calibrated
    obs = r.get_observation()
    assert list(obs) == [*FEATURES, "forward", "wrist_left", "wrist_right"]
    assert obs["forward"].shape == (48, 64, 3)


# ---- cấu hình sai ----


@pytest.mark.parametrize(
    ("kw", "match"),
    [
        ({"ports": {"left": "sim"}}, "ports"),
        ({"ports": {"left": "sim", "right": "sim", "extra": "sim"}}, "ports"),
        ({"cameras": {}}, "cameras"),
        ({"base_wheel_radius_m": float("nan")}, "base_wheel_radius_m"),
        ({"base_radius_m": -0.1}, "base_radius_m"),
        ({"base_max_wheel_raw": 40000}, "base_max_wheel_raw"),
        ({"base_wheel_acceleration": 0}, "base_wheel_acceleration"),
        ({"base_wheel_torque_limit": 1001}, "base_wheel_torque_limit"),
        ({"base_limits": [M1LiteBaseLimit(100, float("inf"), 1, 1, 1)]}, "max_linear_mps"),
        ({"base_limits": [M1LiteBaseLimit(300, 1, 1, 1, 1), M1LiteBaseLimit(200, 1, 1, 1, 1)]}, "tăng dần"),
    ],
)
def test_bad_config_rejected(make_config: Callable[..., FaibotM1LiteConfig], kw: dict[str, Any], match: str) -> None:
    with pytest.raises(ValueError, match=match):
        make_config(**kw)


def test_bad_layout_file_rejected(make_config: Callable[..., FaibotM1LiteConfig], tmp_path: Path) -> None:
    from lerobot_robot_faibot_m1_lite.layout import LAYOUTS_DIR

    raw = json.loads((LAYOUTS_DIR / "single.json").read_text(encoding="utf-8"))
    raw["lift"]["id"] = 8
    bad = tmp_path / "bad.json"
    bad.write_text(json.dumps(raw), encoding="utf-8")
    with pytest.raises(M1LiteLayoutError) as e:
        make_config(layout=str(bad))
    assert [i.code for i in e.value.issues] == ["layout.duplicate_id"]
    with pytest.raises(M1LiteLayoutError):
        make_config(layout=str(tmp_path / "missing.json"))
    bad.write_text('{"format": NaN}', encoding="utf-8")
    with pytest.raises(M1LiteLayoutError):
        make_config(layout=str(bad))


def test_sts3095_patched_without_overwriting() -> None:
    assert tables.MODEL_NUMBER_TABLE["sts3095"] == 2569
    assert FeetechMotorsBus.model_number_table["sts3095"] == 2569
    assert FeetechMotorsBus.model_resolution_table["sts3095"] == 4096
    assert tables.MODEL_PROTOCOL["sts3095"] == 0
    assert FeetechMotorsBus.model_ctrl_table["sts3095"] is tables.STS_SMS_SERIES_CONTROL_TABLE
    # LeRobot gốc không đổi.
    assert tables.MODEL_NUMBER_TABLE["sts3215"] == 777
    assert tables.MODEL_NUMBER_TABLE["sts3250"] == 2825


def test_send_action_rejects_bad_action(make_robot: MakeRobot) -> None:
    r = make_robot()
    with pytest.raises(ValueError, match="thiếu"):
        r.send_action({k: v for k, v in ZERO.items() if k != "x.vel"})
    with pytest.raises(ValueError, match="thừa"):
        r.send_action({**ZERO, "arm_left_wrist_yaw.pos": 0.0})
    with pytest.raises(ValueError, match="hữu hạn"):
        r.send_action(_act(arm_left_gripper__pos=float("nan")))


# ---- configure, đế ----


def _wheel_ids(r: FaibotM1Lite) -> list[int]:
    return [r.layout.wheels[w].id for w in ("base_left_wheel", "base_back_wheel", "base_right_wheel")]


def test_configure_locked_base(make_robot: MakeRobot) -> None:
    r = make_robot()
    bank = sim_bank(r.buses["left"])
    assert not r.base_unlocked and len(r.base_lock_reasons) == 3
    for i in _wheel_ids(r):
        s = bank.servos[i]
        assert s.reg("Operating_Mode") == 1
        assert not s.torque
        assert "Torque_Limit" not in [w.name for w in bank.writes_to(i)]
    # Lift: không một gói ghi nào trước khi về gốc.
    assert bank.writes_to(r.layout.lift.id) == []
    # Đế khoá: lệnh đế ép 0, không ghi Goal_Velocity.
    n = len(bank.writes)
    sent = r.send_action(_act(x__vel=0.3, theta__vel=90.0, lift_axis__height_mm=400.0))
    assert (sent["x.vel"], sent["y.vel"], sent["theta.vel"]) == (0.0, 0.0, 0.0)
    assert sent["lift_axis.height_mm"] == 0.0
    assert not [w for w in bank.writes[n:] if w.name == "Goal_Velocity"]
    assert bank.writes_to(r.layout.lift.id) == []
    st = link.current()
    assert st is not None and not st.base_unlocked and st.base_caps is None and not st.lift_homed


def test_configure_unlocked_base_writes_and_reads_back(make_robot: MakeRobot) -> None:
    r = make_robot(**UNLOCKED_BASE)
    bank = sim_bank(r.buses["left"])
    assert r.base_unlocked
    for i in _wheel_ids(r):
        s = bank.servos[i]
        assert (s.reg("Operating_Mode"), s.reg("Acceleration"), s.reg("Torque_Limit")) == (1, 20, 600)
        assert s.torque and s.reg("Lock") == 1
        names = [w.name for w in bank.writes_to(i) if w.applied]
        # Operating_Mode (EEPROM) ghi khi Torque_Enable 0 và Lock 0, trước khi bật torque.
        assert names.index("Lock") < names.index("Operating_Mode") < names.index("Torque_Enable", names.index("Lock"))
    assert bank.writes_to(r.layout.lift.id) == []


def test_readback_mismatch_fails(make_robot: MakeRobot, monkeypatch: pytest.MonkeyPatch) -> None:
    r = make_robot(connect=False, **UNLOCKED_BASE)
    bank = sim_bank(r.buses["left"])
    wheel = bank.servos[_wheel_ids(r)[0]]
    real_write = wheel.write

    def stuck(addr: int, length: int, value: int) -> bool:
        return False if addr == 48 else real_write(addr, length, value)  # Torque_Limit không nhận

    monkeypatch.setattr(wheel, "write", stuck)
    with pytest.raises(RuntimeError, match="Torque_Limit"):
        r.connect(calibrate=False)


def test_base_disabled_from_action_by_default(make_robot: MakeRobot) -> None:
    r = make_robot(**UNLOCKED_BASE)
    bank = sim_bank(r.buses["left"])
    r.send_action(ZERO)
    sent = r.send_action(_act(x__vel=0.2))
    assert sent["x.vel"] == 0.0
    for i in _wheel_ids(r):
        assert bank.servos[i].reg("Goal_Velocity") == 0


def test_base_driven_clamped_and_ramped(make_robot: MakeRobot) -> None:
    r = make_robot(allow_base_lift_from_action=True, **UNLOCKED_BASE)
    bank = sim_bank(r.buses["left"])
    r.send_action(ZERO)
    sent = r.send_action(_act(x__vel=1.0))
    # Lift chưa về gốc: trần chặt nhất 0,1 m/s; dốc 0,2 m/s² × dt nhỏ nên chưa tới trần.
    assert 0.0 < sent["x.vel"] <= 0.1
    raw = body_to_wheel_raw(sent["x.vel"], sent["y.vel"], sent["theta.vel"], BaseGeometry(0.05, 0.125, 3000))
    for w, i in zip(("base_left_wheel", "base_back_wheel", "base_right_wheel"), _wheel_ids(r), strict=True):
        got = bank.servos[i].reg("Goal_Velocity")
        assert (-(got & 0x7FFF) if got & 0x8000 else got) == raw[w]
    for _ in range(200):
        r._base_t = (r._base_t or 0.0) - 0.1  # giả 0,1 s mỗi vòng
        sent = r.send_action(_act(x__vel=1.0, theta__vel=500.0))
    # Co cùng tỉ lệ: tỉ số x/theta giữ như lệnh.
    assert sent["x.vel"] / sent["theta.vel"] == pytest.approx(1.0 / 500.0)
    assert abs(sent["theta.vel"]) <= 30.0 + 1e-9 and abs(sent["x.vel"]) <= 0.1 + 1e-9
    # Observation đọc lại vận tốc từ bánh.
    obs = r.get_observation()
    assert obs["x.vel"] == pytest.approx(sent["x.vel"], abs=5e-3)
    r.disconnect()
    for i in _wheel_ids(r):
        assert bank.servos[i].reg("Goal_Velocity") == 0


def test_lift_ignored_even_when_allowed(make_robot: MakeRobot) -> None:
    r = make_robot(allow_base_lift_from_action=True, **UNLOCKED_BASE)
    sent = r.send_action(_act(lift_axis__height_mm=300.0))
    assert sent["lift_axis.height_mm"] == 0.0
    assert sim_bank(r.buses["left"]).writes_to(r.layout.lift.id) == []


def test_max_relative_target(make_robot: MakeRobot) -> None:
    r = make_robot(max_relative_target=5.0)
    r.get_observation()
    sent = r.send_action(_act(arm_left_elbow_flex__pos=40.0))
    assert sent["arm_left_elbow_flex.pos"] == pytest.approx(5.0)


def test_emergency_stop_reaches_every_id(make_robot: MakeRobot) -> None:
    r = make_robot(layout="paired", **UNLOCKED_BASE)
    r.emergency_stop()
    for b, bus in r.buses.items():
        bank = sim_bank(bus)
        ids = {i for i in bank.servos}
        assert ids == set(bus_ids(r.layout)[b])
        assert all(not s.torque for s in bank.servos.values())
        assert [w.name for w in bank.writes if w.id == r.layout.lift.id] in ([], ["Torque_Enable"])
    lift_writes = [w for w in sim_bank(r.buses["left"]).writes if w.id == r.layout.lift.id]
    assert [(w.name, w.value) for w in lift_writes] == [("Torque_Enable", 0)]


# ---- ghép đôi ----


def test_paired_goal_follows_sign(make_robot: MakeRobot) -> None:
    r = make_robot(layout="paired")
    bus = r.buses["left"]
    r.send_action(_act(arm_left_elbow_flex__pos=12.0, arm_left_shoulder_lift__pos=-8.0))
    pos = bus.sync_read("Present_Position", ["arm_left_elbow_flex", "arm_left_elbow_flex_b"])
    assert pos["arm_left_elbow_flex"] == pytest.approx(12.0, abs=0.1)
    assert pos["arm_left_elbow_flex_b"] == pytest.approx(-12.0, abs=0.1)
    r.get_observation()  # không lệch: không lỗi


@pytest.mark.parametrize("kind", ["position", "load"])
def test_pair_fault_disables_pair_after_cycles(make_robot: MakeRobot, kind: str) -> None:
    r = make_robot(layout="paired")
    bank = sim_bank(r.buses["right"])
    b_id = r.layout.arm["arm_right_shoulder_lift"].b.id  # type: ignore[union-attr]
    a_id = r.layout.arm["arm_right_shoulder_lift"].a.id
    if kind == "position":
        bank.servos[b_id].actual += 60  # ~5,3°
    else:
        bank.servos[a_id].load = 500
        bank.servos[b_id].load = 100  # cùng chiều trong khung khớp phải là -500
    r.get_observation()
    r.get_observation()
    with pytest.raises(M1LitePairFaultError, match="arm_right_shoulder_lift"):
        r.get_observation()
    assert not bank.servos[a_id].torque and not bank.servos[b_id].torque
    assert bank.servos[r.layout.arm["arm_right_elbow_flex"].a.id].torque
    with pytest.raises(M1LitePairFaultError):
        r.send_action(ZERO)


def test_pair_transient_resets_count(make_robot: MakeRobot) -> None:
    r = make_robot(layout="paired")
    bank = sim_bank(r.buses["left"])
    b = bank.servos[r.layout.arm["arm_left_elbow_flex"].b.id]  # type: ignore[union-attr]
    for _ in range(5):
        b.actual += 60
        r.get_observation()
        r.get_observation()
        b.actual -= 60
        r.get_observation()


# ---- calibration ----


@pytest.mark.parametrize("layout", ["single", "paired"])
def test_calibrate_writes_lerobot_file(make_robot: MakeRobot, monkeypatch: pytest.MonkeyPatch, layout: str) -> None:
    r = make_robot(connect=False, layout=layout, ports={"left": "sim", "right": "sim"})
    for bus in r.buses.values():
        bus.connect()
    banks = {b: sim_bank(bus) for b, bus in r.buses.items()}
    for bank in banks.values():
        for s in bank.servos.values():
            s.actual = 2000 + s.id
    monkeypatch.setattr("builtins.input", lambda *_: "")
    calls = {"n": 0}

    def enter() -> bool:
        calls["n"] += 1
        if calls["n"] == 1:  # lần đầu: người dùng đưa khớp tới hai đầu
            for bank in banks.values():
                for s in bank.servos.values():
                    s.actual += 700
            return False
        return True

    monkeypatch.setattr(robot_mod, "_enter_pressed", enter)
    r.calibrate()
    data = json.loads(r.calibration_fpath.read_text(encoding="utf-8"))
    names = [s.name for s in r._servos]
    assert list(data) == names
    assert "lift_axis" not in data
    if layout == "paired":
        assert "arm_left_elbow_flex_b" in data
    for w in ("base_left_wheel", "base_back_wheel", "base_right_wheel"):
        assert data[w]["homing_offset"] == 0 and (data[w]["range_min"], data[w]["range_max"]) == (0, 4095)
    for side in ("left", "right"):
        roll = data[f"arm_{side}_wrist_roll"]
        assert (roll["range_min"], roll["range_max"]) == (0, 4095)
        el = data[f"arm_{side}_elbow_flex"]
        assert el["homing_offset"] == 2003 - 2047
        assert el["range_max"] - el["range_min"] == 700
        assert set(el) == {"id", "drive_mode", "homing_offset", "range_min", "range_max"}
    # File đọc lại được bằng bộ nạp của LeRobot, và servo đã mang đúng calibration.
    r2 = FaibotM1Lite(r.config)
    assert r2.calibration == r.calibration
    assert all(bus.is_calibrated for bus in r.buses.values())
    for bus in r.buses.values():
        bus.disconnect(False)
