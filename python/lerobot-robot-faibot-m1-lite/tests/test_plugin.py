# SPDX-License-Identifier: Apache-2.0
"""Plugin được LeRobot 0.6.1 phát hiện và dựng; feature dataset đúng 16 tên + 3 camera (mục 1.2)."""

from __future__ import annotations

import json
import os
import subprocess
import sys
from collections.abc import Callable
from pathlib import Path

import pytest
from lerobot.robots.utils import make_robot_from_config
from lerobot.teleoperators.utils import make_teleoperator_from_config
from lerobot.utils.constants import ACTION, OBS_STR
from lerobot.utils.feature_utils import combine_feature_dicts, hw_to_dataset_features

from lerobot_robot_faibot_m1_lite import FaibotM1Lite, FaibotM1LiteConfig, FaibotM1LiteLeader, FaibotM1LiteLeaderConfig

SRC = Path(__file__).resolve().parents[1] / "src"

# Bảng mục 1.2 docs/M1-LITE-lerobot.md, viết tay (không suy từ code của gói).
EXPECTED_NAMES = [
    "arm_left_shoulder_pan.pos",
    "arm_left_shoulder_lift.pos",
    "arm_left_elbow_flex.pos",
    "arm_left_wrist_flex.pos",
    "arm_left_wrist_roll.pos",
    "arm_left_gripper.pos",
    "arm_right_shoulder_pan.pos",
    "arm_right_shoulder_lift.pos",
    "arm_right_elbow_flex.pos",
    "arm_right_wrist_flex.pos",
    "arm_right_wrist_roll.pos",
    "arm_right_gripper.pos",
    "x.vel",
    "y.vel",
    "theta.vel",
    "lift_axis.height_mm",
]
VECTOR = {"dtype": "float32", "shape": (16,), "names": EXPECTED_NAMES}
VIDEO = {"dtype": "video", "shape": (480, 640, 3), "names": ["height", "width", "channels"]}
EXPECTED_FEATURES = {
    "action": VECTOR,
    "observation.state": VECTOR,
    "observation.images.forward": VIDEO,
    "observation.images.wrist_left": VIDEO,
    "observation.images.wrist_right": VIDEO,
}


def _dist(tmp: Path) -> Path:
    """Siêu dữ liệu phân phối như sau `pip install` (chỉ METADATA), để `importlib.metadata` thấy gói."""
    d = tmp / "site" / "lerobot_robot_faibot_m1_lite-0.1.0.dist-info"
    d.mkdir(parents=True)
    (d / "METADATA").write_text(
        "Metadata-Version: 2.4\nName: lerobot_robot_faibot_m1_lite\nVersion: 0.1.0\n", encoding="utf-8"
    )
    return d.parent


def test_register_third_party_plugins_discovers(tmp_path: Path) -> None:
    """Tiến trình mới: trước khi gọi, type chưa có; `register_third_party_plugins()` import gói và đăng ký đủ."""
    site = _dist(tmp_path)
    code = (
        "import json\n"
        "from lerobot.robots.config import RobotConfig\n"
        "from lerobot.teleoperators.config import TeleoperatorConfig\n"
        "from lerobot.cameras.configs import CameraConfig\n"
        "before = 'faibot_m1_lite' in RobotConfig.get_known_choices()\n"
        "from lerobot.utils.import_utils import register_third_party_plugins\n"
        "register_third_party_plugins()\n"
        "print(json.dumps([before, 'faibot_m1_lite' in RobotConfig.get_known_choices(),\n"
        "  'faibot_m1_lite_leader' in TeleoperatorConfig.get_known_choices(),\n"
        "  'faibot_m1_lite_sim' in CameraConfig.get_known_choices()]))\n"
    )
    env = {**os.environ, "PYTHONPATH": os.pathsep.join([str(site), str(SRC)])}
    out = subprocess.run(
        [sys.executable, "-c", code], capture_output=True, text=True, check=True, env=env, cwd=tmp_path
    )
    assert json.loads(out.stdout.strip().splitlines()[-1]) == [False, True, True, True]


@pytest.mark.parametrize("layout", ["single", "paired"])
def test_factories_build_our_classes(make_config: Callable[..., FaibotM1LiteConfig], layout: str) -> None:
    robot = make_robot_from_config(make_config(layout=layout))
    assert isinstance(robot, FaibotM1Lite)
    assert robot.name == robot.robot_type == "faibot_m1_lite"
    teleop = make_teleoperator_from_config(FaibotM1LiteLeaderConfig(use_keyboard=False))
    assert isinstance(teleop, FaibotM1LiteLeader)


@pytest.mark.parametrize("layout", ["single", "paired"])
def test_dataset_features_match_table(make_config: Callable[..., FaibotM1LiteConfig], layout: str) -> None:
    """Như `lerobot-record` 0.6.1 dựng feature dataset (camera 640×480 mặc định)."""
    from lerobot_robot_faibot_m1_lite.config_faibot_m1_lite import default_cameras

    from .conftest import sim_cameras

    cams = {k: v for k, v in sim_cameras(640, 480).items()}
    robot = FaibotM1Lite(make_config(layout=layout, cameras=cams))
    feats = combine_feature_dicts(
        hw_to_dataset_features(robot.action_features, ACTION, True),
        hw_to_dataset_features(robot.observation_features, OBS_STR, True),
    )
    got = {k: {kk: v[kk] for kk in ("dtype", "shape", "names")} for k, v in feats.items()}
    assert list(got) == list(EXPECTED_FEATURES)
    assert got == EXPECTED_FEATURES
    # Camera mặc định (OpenCV) cũng 640×480.
    assert all((c.width, c.height, c.fps) == (640, 480, 30) for c in default_cameras().values())
    teleop = FaibotM1LiteLeader(FaibotM1LiteLeaderConfig(use_keyboard=False))
    assert list(teleop.action_features) == EXPECTED_NAMES


def _find_typescript(start: Path) -> Path | None:
    for d in [start, *start.parents]:
        p = d / "node_modules" / "typescript" / "lib" / "typescript.js"
        if p.is_file():
            return p
    return None


def test_same_as_core_ts_meta(tmp_path: Path) -> None:
    """Khi `m1-lite.ts` của lerobot-compat có trong cây: tên 16 chiều và 3 camera trùng meta TS của core.

    File TS được dịch bằng `typescript` của repo (`transpileModule`) rồi import trong Node.
    """
    import shutil

    core = Path(__file__).resolve().parents[3]
    ts = core / "packages" / "lerobot-compat" / "src" / "v0_6_1" / "m1-lite.ts"
    node = shutil.which("node")
    tsc = _find_typescript(core)
    if not ts.is_file():
        pytest.skip("chưa có packages/lerobot-compat/src/v0_6_1/m1-lite.ts (lane dữ liệu chưa gộp)")
    if node is None or tsc is None:
        pytest.skip("thiếu node hoặc node_modules/typescript")
    script = tmp_path / "meta.mjs"
    script.write_text(
        f"import ts from {json.dumps(tsc.as_uri())};\n"
        "import { readFileSync } from 'node:fs';\n"
        "const src = readFileSync(process.argv[2], 'utf8');\n"
        "const js = ts.transpileModule(src, { compilerOptions: { module: ts.ModuleKind.ESNext,"
        " target: ts.ScriptTarget.ES2022 } }).outputText;\n"
        "const m = await import('data:text/javascript,' + encodeURIComponent(js));\n"
        "console.log(JSON.stringify([m.M1_LITE_ROBOT_TYPE, m.M1_LITE_NAMES,"
        " m.M1_LITE_CAMERAS.map((c) => [c.name, c.height, c.width])]));\n",
        encoding="utf-8",
    )
    out = subprocess.run([node, str(script), str(ts)], capture_output=True, text=True, check=True)
    robot_type, names, cams = json.loads(out.stdout)
    assert robot_type == "faibot_m1_lite"
    assert names == EXPECTED_NAMES
    assert cams == [[k.removeprefix("observation.images."), 480, 640] for k in list(EXPECTED_FEATURES)[2:]]
