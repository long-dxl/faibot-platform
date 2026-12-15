# SPDX-License-Identifier: Apache-2.0
"""ML.4 (phía Python): fixture calibrate `faibot_m1_lite` đúng hình dạng, nạp lại được bằng LeRobot
0.6.1, và bản vá `sts3095` không rò ra ngoài lúc sinh (bảng LeRobot trở về nguyên trạng)."""

from __future__ import annotations

import importlib.util
import json
from pathlib import Path
from types import ModuleType
from typing import Any

import draccus
import pytest
from lerobot.motors import MotorCalibration
from lerobot.motors.feetech import tables
from lerobot.motors.feetech.feetech import FeetechMotorsBus

HERE = Path(__file__).resolve().parent.parent


def _gen() -> ModuleType:
    spec = importlib.util.spec_from_file_location("bus_gen_fixtures_m1lite", HERE / "gen_fixtures.py")
    assert spec is not None
    assert spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


GEN = _gen()
FIXTURE: dict[str, Any] = json.loads((HERE / "fixtures" / "m1lite-calib.json").read_text())


def test_patch_does_not_leak() -> None:
    GEN.m1lite_calib_fixture()
    assert "sts3095" not in tables.MODEL_RESOLUTION
    assert "sts3095" not in tables.MODEL_PROTOCOL
    assert "sts3095" not in FeetechMotorsBus.model_resolution_table
    assert "sts3095" not in FeetechMotorsBus.model_number_table


def test_cases_cover_models() -> None:
    assert [c["name"] for c in FIXTURE["cases"]] == ["single", "paired", "single-sts3250"]
    models = {
        s["model"]
        for c in FIXTURE["cases"]
        for e in c["layout"]["arm"].values()
        for s in (e["a"], e.get("b", e["a"]))
    }
    assert models == {"sts3215", "sts3095", "sts3250"}


@pytest.mark.parametrize("case", FIXTURE["cases"], ids=lambda c: c["name"])
def test_calibration_file(case: dict[str, Any], tmp_path: Path) -> None:
    path = tmp_path / "cal.json"
    path.write_text(case["calibration_json"])
    with open(path) as f, draccus.config_type("json"):
        cal = draccus.load(dict[str, MotorCalibration], f)
    assert "lift_axis" not in cal
    for w in ("base_left_wheel", "base_back_wheel", "base_right_wheel"):
        assert (cal[w].homing_offset, cal[w].range_min, cal[w].range_max) == (0, 0, 4095)
        # bánh: calibrate không đổi Operating_Mode (vẫn vận tốc), file ghi offset 0 và biên 0-4095 xuống servo
        regs = [r for r, _ in case["writes"][w]]
        assert regs == ["Homing_Offset", "Min_Position_Limit", "Max_Position_Limit"]
        assert case["registers"][w]["Operating_Mode"] == 1
    for side in ("left", "right"):
        roll = cal[f"arm_{side}_wrist_roll"]
        assert (roll.range_min, roll.range_max) == (0, 4095)
    b_names = [n for n in cal if n.endswith("_b")]
    assert len(b_names) == (4 if case["name"] == "paired" else 0)
