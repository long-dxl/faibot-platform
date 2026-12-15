# SPDX-License-Identifier: Apache-2.0
"""Quy đổi đơn vị: TypeScript ↔ `MotorsBus._normalize`/`_unnormalize` của LeRobot 0.6.1."""

from __future__ import annotations

import json
from pathlib import Path

from faibotic_compat.gen_fixtures import FIXTURES, normalize_fixture
from faibotic_compat.normalize import compare, load

TOL = 1e-9


def test_t0_10_ts_degrees_matches_lerobot(ts_cases_dir: Path) -> None:
    """T0.10: 100 giá trị thô của một khớp qua nhánh DEGREES bên TS lệch < 1e-9 so với LeRobot."""
    doc = load(ts_cases_dir / "normalize-ts.json")
    assert doc["producer"] == "faibotic-ts"
    one_joint = [c for c in doc["cases"] if c["motor"] == "shoulder_pan" and c["op"] == "normalize"][:100]
    assert len(one_joint) == 100
    assert doc["motors"]["shoulder_pan"]["norm"] == "degrees"
    result = compare({**doc, "cases": one_joint})
    print(f"T0.10 shoulder_pan degrees: {result}")
    assert result["max_abs"] < TOL, result["worst"]


def test_ts_all_modes_match_lerobot_bit_exact(ts_cases_dir: Path) -> None:
    """Mọi ca TS (ba chế độ, hai chiều, gồm ngoài biên) trùng từng bit với LeRobot."""
    result = compare(load(ts_cases_dir / "normalize-ts.json"))
    print(f"TS all modes: {result}")
    assert result["exact"] == result["cases"], result["worst"]


def test_t1_5_ts_10000_values_bit_exact(ts_cases_dir: Path) -> None:
    """T1.5: ≥ 10.000 giá trị (đủ 0..4095 thô mỗi motor, gồm ngoài biên) trùng từng bit với LeRobot."""
    doc = load(ts_cases_dir / "normalize-ts.json")
    result = compare(doc)
    print(f"T1.5: {result['cases']} ca, trùng từng bit {result['exact']}, lệch lớn nhất {result['max_abs']}")
    assert result["cases"] >= 10_000
    assert result["exact"] == result["cases"], result["worst"]


def test_fixture_is_current_lerobot_output() -> None:
    """Fixture chiều Python → TS đã commit đúng bằng kết quả LeRobot hiện tại (không ai sửa tay)."""
    path = FIXTURES / "normalize_v0_6_1.json"
    assert json.loads(path.read_text(encoding="utf-8")) == normalize_fixture(), (
        "fixture cũ: chạy `$COMPAT_PYTHON -m faibotic_compat.gen_fixtures` trong tools/compat"
    )
    result = compare(load(path))
    assert result["exact"] == result["cases"]
