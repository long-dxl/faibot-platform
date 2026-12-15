# SPDX-License-Identifier: Apache-2.0
"""File cấu hình servo: đọc cùng file JSON với HAL, kiểm fail closed trùng bộ kiểm TS (`layout.ts`)."""

from __future__ import annotations

import copy
import hashlib
import json
import shutil
import subprocess
from pathlib import Path
from typing import Any

import pytest

from lerobot_robot_faibot_m1_lite.constants import ARM_JOINTS, FEATURES, WHEELS
from lerobot_robot_faibot_m1_lite.layout import (
    LAYOUTS_DIR,
    M1LiteLayoutError,
    bus_ids,
    calibration_servos,
    load_layout,
    loads_json,
    pairs,
    parse_layout,
    read_layout,
)

CORE = Path(__file__).resolve().parents[3]
HAL_DIR = CORE / "packages" / "hal" / "src" / "plugins" / "m1-lite"
LAYOUT_TS = HAL_DIR / "layout.ts"


def _raw(name: str) -> dict[str, Any]:
    return json.loads((HAL_DIR / "layouts" / f"{name}.json").read_text(encoding="utf-8"))


def test_layouts_are_the_hal_files() -> None:
    """`layouts/` của gói là đúng file của HAL (liên kết), không phải bản chép."""
    for name in ("single", "paired"):
        ours = (LAYOUTS_DIR / f"{name}.json").read_bytes()
        hal = (HAL_DIR / "layouts" / f"{name}.json").read_bytes()
        assert hashlib.sha256(ours).digest() == hashlib.sha256(hal).digest()


def test_single_default() -> None:
    lay = read_layout()
    assert lay.name == "single"
    assert lay.hardware_verified is False
    assert lay.buses == ("left", "right")
    assert pairs(lay) == []
    assert bus_ids(lay) == {"left": [1, 2, 3, 4, 6, 7, 8, 9, 10, 11], "right": [1, 2, 3, 4, 6, 7]}
    names = [s.name for s in calibration_servos(lay)]
    assert names == [*ARM_JOINTS, *WHEELS]
    assert "lift_axis" not in names


def test_paired() -> None:
    lay = read_layout("paired")
    ps = pairs(lay)
    assert [(p.joint, p.b, p.sign) for p in ps] == [
        ("arm_left_shoulder_lift", "arm_left_shoulder_lift_b", -1),
        ("arm_left_elbow_flex", "arm_left_elbow_flex_b", -1),
        ("arm_right_shoulder_lift", "arm_right_shoulder_lift_b", -1),
        ("arm_right_elbow_flex", "arm_right_elbow_flex_b", -1),
    ]
    names = [s.name for s in calibration_servos(lay)]
    assert names.index("arm_left_shoulder_lift_b") == names.index("arm_left_shoulder_lift") + 1
    assert len(names) == 12 + 4 + 3
    assert bus_ids(lay)["right"] == [1, 2, 3, 4, 6, 7, 12, 13]
    assert lay.pair_monitor.fault_cycles == 3


def _mutations() -> list[tuple[str, str]]:
    """(tên ca, văn bản JSON) — mỗi ca một lỗi hoặc vài lỗi của file."""
    single, paired = _raw("single"), _raw("paired")
    cases: list[tuple[str, Any]] = []

    def servo(bus: str, id_: int) -> dict[str, Any]:
        return {"bus": bus, "id": id_, "model": "sts3215"}

    def mut(name: str, base: dict[str, Any], f: Any) -> None:
        d = copy.deepcopy(base)
        f(d)
        cases.append((name, d))

    mut("ok_single", single, lambda d: None)
    mut("ok_paired", paired, lambda d: None)
    mut("dup_id", single, lambda d: d["arm"]["arm_left_gripper"]["a"].update(id=1))
    mut("dup_id_lift", single, lambda d: d["lift"].update(id=8))
    mut("dup_id_b", paired, lambda d: d["arm"]["arm_left_elbow_flex"]["b"].update(id=12))
    mut("unknown_model", single, lambda d: d["arm"]["arm_left_gripper"]["a"].update(model="sts9999"))
    mut("proto_model", single, lambda d: d["lift"].update(model="__proto__"))
    mut("tostring_model", single, lambda d: d["lift"].update(model="toString"))
    mut("missing_joint", single, lambda d: d["arm"].pop("arm_right_wrist_roll"))
    mut("extra_joint", single, lambda d: d["arm"].update(arm_left_wrist_yaw={"a": servo("left", 5)}))
    mut("missing_wheel", single, lambda d: d["wheels"].pop("base_back_wheel"))
    mut("extra_wheel", single, lambda d: d["wheels"].update(base_fourth_wheel=servo("left", 20)))
    mut("bad_format", single, lambda d: d.update(format="faibot-m1-lite-servos/2"))
    mut("unknown_top", single, lambda d: d.update(extra=1))
    mut("missing_lift", single, lambda d: d.pop("lift"))
    mut("no_bus", single, lambda d: d.update(buses=[]))
    mut("bad_bus_name", single, lambda d: d["buses"].append("Left"))
    mut("bus_newline", single, lambda d: d["buses"].append("left\n"))
    mut("dup_bus", single, lambda d: d["buses"].append("left"))
    mut("unused_bus", single, lambda d: d["buses"].append("spare"))
    mut("unknown_bus", single, lambda d: d["lift"].update(bus="middle"))
    mut("id_253", single, lambda d: d["lift"].update(id=253))
    mut("id_neg", single, lambda d: d["lift"].update(id=-1))
    mut("id_float", single, lambda d: d["lift"].update(id=11.5))
    mut("id_float_int", single, lambda d: d["lift"].update(id=11.0))
    mut("id_bool", single, lambda d: d["lift"].update(id=True))
    mut("id_str", single, lambda d: d["lift"].update(id="11"))
    mut(
        "pair_not_allowed",
        single,
        lambda d: d["arm"]["arm_left_wrist_flex"].update(b={**servo("left", 20), "sign": -1}),
    )
    mut("pair_bus", paired, lambda d: d["arm"]["arm_left_elbow_flex"]["b"].update(bus="right", id=30))
    mut("pair_model", paired, lambda d: d["arm"]["arm_left_elbow_flex"]["b"].update(model="sts3215"))
    mut("pair_sign0", paired, lambda d: d["arm"]["arm_left_elbow_flex"]["b"].update(sign=0))
    mut("pair_sign_bool", paired, lambda d: d["arm"]["arm_left_elbow_flex"]["b"].update(sign=True))
    mut("pair_sign_float", paired, lambda d: d["arm"]["arm_left_elbow_flex"]["b"].update(sign=-1.0))
    mut("pair_missing_sign", paired, lambda d: d["arm"]["arm_left_elbow_flex"]["b"].pop("sign"))
    mut("thr_zero", paired, lambda d: d["pairMonitor"].update(maxPosDiffDeg=0))
    mut("thr_over", paired, lambda d: d["pairMonitor"].update(maxLoadDiffRatio=1.5))
    mut("thr_cycles_frac", paired, lambda d: d["pairMonitor"].update(faultCycles=2.5))
    mut("thr_str", paired, lambda d: d["pairMonitor"].update(loadFloorPermille="100"))
    mut("thr_unknown", paired, lambda d: d["pairMonitor"].update(extra=1))
    mut("hw_not_bool", single, lambda d: d.update(hardwareVerified="no"))
    mut("name_empty", single, lambda d: d.update(name=""))
    mut("note_num", single, lambda d: d.update(note=1))
    mut("arm_not_obj", single, lambda d: d.update(arm=[]))
    mut("joint_not_obj", single, lambda d: d["arm"].update(arm_left_gripper=7))
    mut("servo_extra_key", single, lambda d: d["lift"].update(speed=1))
    cases.append(("not_object", [1, 2]))
    out = [(n, json.dumps(d, ensure_ascii=False)) for n, d in cases]
    # Văn bản không phải JSON chuẩn: Python mặc định nhận NaN/Infinity, JS thì không.
    base = json.dumps(paired, ensure_ascii=False)
    out.append(("thr_nan", base.replace('"maxPosDiffDeg": 3', '"maxPosDiffDeg": NaN')))
    out.append(("thr_inf", base.replace('"maxPosDiffDeg": 3', '"maxPosDiffDeg": Infinity')))
    out.append(("id_neg_zero", json.dumps(single).replace('"id": 11', '"id": -0')))
    return out


def _py_result(text: str) -> list[list[str]] | str:
    try:
        raw = loads_json(text)
    except ValueError:
        return "parse_error"
    layout, issues = parse_layout(raw)
    return sorted([i.code, i.path] for i in issues) if layout is None else []


@pytest.mark.parametrize(("name", "text"), _mutations(), ids=[n for n, _ in _mutations()])
def test_fail_closed(name: str, text: str) -> None:
    got = _py_result(text)
    if name.startswith("ok_") or name == "id_float_int" or name == "pair_sign_float":
        assert got == [], got
    else:
        assert got != [], f"{name}: file sai nhưng được nạp"
    if name in ("thr_nan", "thr_inf"):
        assert got == "parse_error"


def test_error_reports_all_issues() -> None:
    raw = _raw("single")
    raw["lift"]["id"] = 8
    raw["arm"]["arm_left_gripper"]["a"]["model"] = "x"
    with pytest.raises(M1LiteLayoutError) as e:
        load_layout(raw)
    assert sorted(i.code for i in e.value.issues) == ["layout.duplicate_id", "layout.unknown_model"]


def test_same_verdict_as_ts(tmp_path: Path) -> None:
    """Cùng mã lỗi và đường dẫn với `parseM1LiteLayout` của TS trên mọi ca (Node chạy thẳng file .ts)."""
    node = shutil.which("node")
    if node is None:
        pytest.skip("không có node trong PATH")
    cases = _mutations()
    (tmp_path / "cases.json").write_text(json.dumps([t for _, t in cases]), encoding="utf-8")
    script = tmp_path / "run.mts"
    script.write_text(
        f"import {{ parseM1LiteLayout }} from {json.dumps(LAYOUT_TS.as_uri())};\n"
        "import {{ readFileSync }} from 'node:fs';\n".replace("{{", "{").replace("}}", "}")
        + "const cases = JSON.parse(readFileSync(process.argv[2], 'utf8'));\n"
        "const out = cases.map((t) => { let raw; try { raw = JSON.parse(t); } catch { return 'parse_error'; }\n"
        "  const r = parseM1LiteLayout(raw); return r.ok ? [] : r.issues.map((i) => [i.code, i.path]).sort(); });\n"
        "console.log(JSON.stringify(out));\n",
        encoding="utf-8",
    )
    res = subprocess.run([node, str(script), str(tmp_path / "cases.json")], capture_output=True, text=True, check=True)
    ts = json.loads(res.stdout)
    for (name, text), ts_got in zip(cases, ts, strict=True):
        py_got = _py_result(text)
        if isinstance(ts_got, list):
            ts_got = sorted(ts_got)
        assert py_got == ts_got, f"{name}: Python {py_got} != TS {ts_got}"


def test_features_independent_of_layout() -> None:
    from lerobot_robot_faibot_m1_lite.layout import feature_names

    assert feature_names(read_layout("single")) == feature_names(read_layout("paired")) == FEATURES
    assert len(FEATURES) == 16
