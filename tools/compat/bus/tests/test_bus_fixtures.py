# SPDX-License-Identifier: Apache-2.0
"""T1.1 (phía Python): fixture bus đã commit vẫn trùng kết quả LeRobot 0.6.1 đang cài (gồm ML.4)."""

from __future__ import annotations

import importlib.util
import json
from collections.abc import Callable
from pathlib import Path
from types import ModuleType
from typing import Any

import pytest

HERE = Path(__file__).resolve().parent.parent


def _gen() -> ModuleType:
    spec = importlib.util.spec_from_file_location("bus_gen_fixtures", HERE / "gen_fixtures.py")
    assert spec is not None
    assert spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


GEN = _gen()


@pytest.mark.parametrize(
    ("name", "build"),
    [
        ("sts3215-tables.json", GEN.tables_fixture),
        ("signmag.json", GEN.signmag_fixture),
        ("packets.json", GEN.packets_fixture),
        ("ops.json", GEN.ops_fixture),
        ("m1lite-calib.json", GEN.m1lite_calib_fixture),
    ],
)
def test_fixture_matches_lerobot(name: str, build: Callable[[], dict[str, Any]]) -> None:
    committed = json.loads((HERE / "fixtures" / name).read_text())
    assert committed == json.loads(json.dumps(build())), f"{name} lệch LeRobot: chạy lại gen_fixtures.py"
