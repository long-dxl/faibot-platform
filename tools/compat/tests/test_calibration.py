# SPDX-License-Identifier: Apache-2.0
"""T1.4: file calibration JSON và `write_calibration`, TypeScript ↔ LeRobot 0.6.1."""

from __future__ import annotations

import json
from pathlib import Path

from faibotic_compat.calibration import check_case, load
from faibotic_compat.gen_fixtures import FIXTURES, calibration_fixture


def test_t1_4_ts_calibration_matches_lerobot(ts_cases_dir: Path) -> None:
    """File do TS ghi được `draccus` đọc như LeRobot, ghi lại trùng từng byte, lệnh ghi servo trùng."""
    doc = load(ts_cases_dir / "calibration-ts.json")
    assert doc["producer"] == "faibotic-ts"
    assert len(doc["cases"]) >= 50
    failures = {i: p for i, c in enumerate(doc["cases"]) if (p := check_case(doc["motors"], c))}
    print(f"T1.4 TS calibration: {len(doc['cases'])} ca, lệch {len(failures)}")
    assert failures == {}


def test_calibration_fixture_is_current_lerobot_output() -> None:
    """Fixture calibration đã commit đúng bằng kết quả LeRobot hiện tại."""
    path = FIXTURES / "calibration_v0_6_1.json"
    assert json.loads(path.read_text(encoding="utf-8")) == calibration_fixture(), (
        "fixture cũ: chạy tools/compat/gen-fixtures.sh"
    )
    doc = load(path)
    for case in doc["cases"]:
        assert check_case(doc["motors"], case) == []
