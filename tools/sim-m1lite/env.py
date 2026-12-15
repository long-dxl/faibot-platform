# SPDX-License-Identifier: Apache-2.0
"""Môi trường Pick & place trạm bàn M1 bản gọn, giao diện LeRobot.

Quan sát: `observation.state` 12 chiều (tên và thứ tự `ARM_FEATURES` của plugin, khớp theo độ, kẹp
0–100) và 3 ảnh `forward`, `wrist_left`, `wrist_right` (uint8 H×W×3, render offscreen). Hành động: 12
chiều cùng đơn vị, là đích vị trí của servo. Độ của sim = góc MJCF đổi sang độ (0 = tư thế 0 của SDK);
chưa đối chiếu calibration thật. Kẹp AM-ARM200 hàm quay: 0 = hai ngón chạm, 100 = mở 64°
(`*_gripper` 0–1,11701 rad, `open_rad` của joints.json robot).
"""

from __future__ import annotations

import math
import os
import sys
from dataclasses import dataclass
from typing import Any

import numpy as np

if sys.platform.startswith("linux"):
    os.environ.setdefault("MUJOCO_GL", "osmesa")
    os.environ.setdefault("PYOPENGL_PLATFORM", os.environ["MUJOCO_GL"])

import mujoco

from mjcf import FINGER_GEOMS, MJCF_JOINTS, SIDES, Layout, build_scene, load_robot_xml

FPS = 30
SUBSTEPS = 17
JOINT_NAMES = ("shoulder_pan", "shoulder_lift", "elbow_flex", "wrist_flex", "wrist_roll", "gripper")
FEATURES = tuple(f"arm_{s}_{j}.pos" for s in SIDES for j in JOINT_NAMES)
CAMERAS = {"forward": "head", "wrist_left": "left_wrist_cam", "wrist_right": "right_wrist_cam"}
GRIPPER_MAX = 1.11701  # rad, ctrlrange của `*_gripper` trong MJCF ghim (64°)
ROBOT_TYPE = "faibot_m1_lite_tram_ban"
TASK = "Gắp khối đỏ đặt vào ô xanh"
H, W = 96, 128


def to_lerobot(q: np.ndarray) -> np.ndarray:
    """Góc MJCF (rad, kẹp rad) → đơn vị LeRobot (độ, kẹp 0–100)."""
    out = np.degrees(q).astype(np.float64)
    out[5::6] = q[5::6] / GRIPPER_MAX * 100.0
    return out.astype(np.float32)


def from_lerobot(v: np.ndarray) -> np.ndarray:
    q = np.radians(np.asarray(v, dtype=np.float64))
    q[5::6] = np.asarray(v, dtype=np.float64)[5::6] / 100.0 * GRIPPER_MAX
    return q


@dataclass
class Episode:
    cube_xy: np.ndarray
    cube_yaw: float
    seed: int


class PickPlaceEnv:
    """Một cảnh, reset theo seed. Không cần gymnasium; `step` trả quan sát mới."""

    def __init__(
        self, layout: Layout | None = None, height: int = H, width: int = W, render: bool = True
    ) -> None:
        layout = layout or Layout()
        self.layout = layout
        self.model = mujoco.MjModel.from_xml_string(build_scene(load_robot_xml(), layout, FPS))
        self.data = mujoco.MjData(self.model)
        m = self.model
        names = [f"{s}_{j}" for s in SIDES for j in MJCF_JOINTS]
        self.qadr = np.array([m.jnt_qposadr[m.joint(n).id] for n in names])
        self.dadr = np.array([m.jnt_dofadr[m.joint(n).id] for n in names])
        self.act = np.array([m.actuator(n).id for n in names])
        self.lo = m.actuator_ctrlrange[self.act, 0].copy()
        self.hi = m.actuator_ctrlrange[self.act, 1].copy()
        self.cube_q = m.jnt_qposadr[m.joint("cube").id]
        self.cube_geom = m.geom("cube").id
        self.finger_geoms = {m.geom(f"{s}_{g}").id for s in SIDES for g in FINGER_GEOMS}
        self.renderer = mujoco.Renderer(m, height, width) if render else None
        self.opt = mujoco.MjvOption()
        self.opt.geomgroup[:] = [1, 1, 0, 1, 0, 0]
        self.opt.sitegroup[:] = 0
        self.ep: Episode | None = None

    # Trạng thái ------------------------------------------------------------------------------------------

    def joint_q(self) -> np.ndarray:
        return self.data.qpos[self.qadr].copy()

    def state(self) -> np.ndarray:
        return to_lerobot(self.joint_q())

    def images(self) -> dict[str, np.ndarray]:
        if self.renderer is None:
            return {}
        out = {}
        for key, cam in CAMERAS.items():
            self.renderer.update_scene(self.data, camera=cam, scene_option=self.opt)
            out[key] = self.renderer.render().copy()
        return out

    def observation(self) -> dict[str, Any]:
        obs: dict[str, Any] = {"observation.state": self.state()}
        for k, v in self.images().items():
            obs[f"observation.images.{k}"] = v
        return obs

    # Chạy ------------------------------------------------------------------------------------------------

    def reset(self, seed: int, home_q: np.ndarray) -> dict[str, Any]:
        rng = np.random.default_rng(seed)
        lay = self.layout
        xy = np.array(lay.cube_center) + rng.uniform(-lay.cube_jitter, lay.cube_jitter, 2)
        yaw = math.radians(rng.uniform(-lay.cube_yaw_jitter_deg, lay.cube_yaw_jitter_deg))
        self.ep = Episode(cube_xy=xy, cube_yaw=yaw, seed=seed)
        mujoco.mj_resetData(self.model, self.data)
        self.data.qpos[self.qadr] = home_q
        self.data.ctrl[self.act] = home_q
        c = self.cube_q
        self.data.qpos[c : c + 3] = [xy[0], xy[1], lay.table_top + lay.cube_half]
        self.data.qpos[c + 3 : c + 7] = [math.cos(yaw / 2), 0, 0, math.sin(yaw / 2)]
        mujoco.mj_forward(self.model, self.data)
        for _ in range(10):
            mujoco.mj_step(self.model, self.data, SUBSTEPS)
        return self.observation()

    def apply(self, action: np.ndarray) -> None:
        """Đặt đích 12 khớp (đơn vị LeRobot), kẹp theo giới hạn, chạy một chu kỳ 1/30 s."""
        q = np.clip(from_lerobot(action), self.lo, self.hi)
        self.data.ctrl[self.act] = q
        mujoco.mj_step(self.model, self.data, SUBSTEPS)

    def step(self, action: np.ndarray) -> dict[str, Any]:
        self.apply(action)
        return self.observation()

    # Đánh giá --------------------------------------------------------------------------------------------

    def cube_pos(self) -> np.ndarray:
        return self.data.qpos[self.cube_q : self.cube_q + 3].copy()

    def cube_touches_finger(self) -> bool:
        for i in range(self.data.ncon):
            con = self.data.contact[i]
            pair = {int(con.geom1), int(con.geom2)}
            if self.cube_geom in pair and pair & self.finger_geoms:
                return True
        return False

    def success(self) -> bool:
        """Tâm khối trong ô đích (lệch ngang ≤ cạnh nửa ô), khối nằm trên bàn, không còn bị kẹp."""
        p = self.cube_pos()
        lay = self.layout
        inside = bool(np.all(np.abs(p[:2] - np.array(lay.target_center)) <= lay.target_half))
        resting = abs(p[2] - (lay.table_top + lay.cube_half)) <= 0.005
        return bool(inside and resting and not self.cube_touches_finger())
