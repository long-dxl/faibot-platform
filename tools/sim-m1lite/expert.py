# SPDX-License-Identifier: Apache-2.0
"""Chuyên gia kịch bản cho Pick & place: IK bình phương tối thiểu có giảm chấn trên Jacobian MuJoCo.

Đích của TCP tay phải: vị trí + hướng (trục x của bàn tay chĩa thẳng xuống, trục y (hướng khép ngón)
theo cạnh khối). Kẹp AM-ARM200 có một ngón cố định và TCP nằm trên mặt ngón đó (như `Robot.grasp_point`
của SDK robot): tâm khối phải cách TCP nửa cạnh khối + khe hở về phía hàm quay.
Tay 5+1: pan và ba khớp gập dựng vị trí và góc chúc, `wrist_roll` quay quanh trục thẳng đứng nên quyết
định hướng ngón; đủ 6 ràng buộc. Tay trái giữ yên ở tư thế nhà. Quỹ đạo: nội suy
Descartes giữa các điểm, IK mỗi chu kỳ.
"""

from __future__ import annotations

import math
from collections.abc import Iterator

import mujoco
import numpy as np

from env import FPS, GRIPPER_MAX, PickPlaceEnv, to_lerobot

ARM_DOF = 5
OPEN = 0.75 * GRIPPER_MAX  # hàm mở 48°, đủ rộng cho khối 3 cm
CLOSE = 0.0
GRASP_MARGIN = 0.002  # khe giữa khối và ngón cố định lúc hạ xuống (m), như margin của SDK robot


def down_frame(yaw: float) -> np.ndarray:
    """Ma trận quay (cột = trục x, y, z của bàn tay trong thế giới): x xuống, y theo `yaw`."""
    x = np.array([0.0, 0.0, -1.0])
    y = np.array([math.cos(yaw), math.sin(yaw), 0.0])
    z = np.cross(x, y)
    return np.stack([x, y, z], axis=1)


class IK:
    def __init__(self, env: PickPlaceEnv, side: str) -> None:
        self.model = env.model
        self.data = mujoco.MjData(env.model)
        self.site = env.model.site(f"{side}_tcp").id
        off = 0 if side == "left" else 6
        self.qadr = env.qadr[off : off + ARM_DOF]
        self.dadr = env.dadr[off : off + ARM_DOF]
        self.lo = env.lo[off : off + ARM_DOF]
        self.hi = env.hi[off : off + ARM_DOF]

    def solve(
        self, q0: np.ndarray, pos: np.ndarray, rot: np.ndarray, iters: int = 60, tol: float = 1e-4
    ) -> tuple[np.ndarray, float]:
        """Trả (5 góc khớp, sai số vị trí m)."""
        d = self.data
        q = q0.copy()
        jacp = np.zeros((3, self.model.nv))
        jacr = np.zeros((3, self.model.nv))
        err = math.inf
        for _ in range(iters):
            d.qpos[self.qadr] = q
            mujoco.mj_kinematics(self.model, d)
            mujoco.mj_comPos(self.model, d)
            cur = d.site_xpos[self.site]
            rc = d.site_xmat[self.site].reshape(3, 3)
            ep = pos - cur
            er = 0.5 * sum(np.cross(rc[:, i], rot[:, i]) for i in range(3))
            err = float(np.linalg.norm(ep))
            if err < tol and float(np.linalg.norm(er)) < 1e-3:
                break
            mujoco.mj_jacSite(self.model, d, jacp, jacr, self.site)
            j = np.vstack([jacp[:, self.dadr], 0.3 * jacr[:, self.dadr]])
            e = np.concatenate([ep, 0.3 * er])
            lam = 1e-4
            dq = j.T @ np.linalg.solve(j @ j.T + lam * np.eye(6), e)
            q = np.clip(q + np.clip(dq, -0.2, 0.2), self.lo, self.hi)
        return q, err


def _lerp(a: np.ndarray, b: np.ndarray, n: int) -> Iterator[np.ndarray]:
    for i in range(1, n + 1):
        s = i / n
        s = s * s * (3 - 2 * s)
        yield a + (b - a) * s


class Expert:
    """Sinh chuỗi action (đơn vị LeRobot) cho một episode; gọi `home()` trước `env.reset`."""

    HOME_RIGHT = np.array([0.30, -0.19, 0.40])
    HOME_LEFT = np.array([0.30, 0.19, 0.40])

    def __init__(self, env: PickPlaceEnv) -> None:
        self.env = env
        self.ik = {s: IK(env, s) for s in ("left", "right")}
        # Tư thế nhà: TCP thẳng trên vai mỗi bên (vai theo MJCF ghim).
        m = env.model
        for side, attr in (("left", "HOME_LEFT"), ("right", "HOME_RIGHT")):
            y = float(m.body_pos[m.body(f"{side}_shoulder").id][1])
            setattr(self, attr, np.array([getattr(self, attr)[0], y, getattr(self, attr)[2]]))
        # Hàm quay nằm phía đối diện ngón cố định theo trục y bàn tay tay phải: +1 hoặc -1.
        fixed_y = float(m.geom_pos[m.geom("right_finger_fixed_geom").id][1])
        self.jaw_sign = -math.copysign(1.0, fixed_y)
        self._home = self._solve_home()

    def _solve_home(self) -> np.ndarray:
        q = np.zeros(12)
        guess = np.array([0.0, -0.6, 1.4, 0.8, 0.0])
        ql, el = self.ik["left"].solve(guess, self.HOME_LEFT, down_frame(0.0), iters=300)
        qr, er = self.ik["right"].solve(guess, self.HOME_RIGHT, down_frame(0.0), iters=300)
        if max(el, er) > 2e-3:
            raise RuntimeError(f"IK tư thế nhà không hội tụ: {el:.4f} {er:.4f}")
        q[0:5], q[6:11] = ql, qr
        q[5] = q[11] = OPEN
        return q

    def home(self) -> np.ndarray:
        return self._home.copy()

    def actions(self) -> Iterator[np.ndarray]:
        """Action đơn vị LeRobot. Tay trái lắc chậm ± 2° quanh tư thế nhà (kẹp cố định ngẫu nhiên):
        dữ liệu thật không có khớp đứng yên tuyệt đối, và cột phương sai 0 làm chuẩn hoá MEAN_STD của ACT nổ.
        """
        assert self.env.ep is not None
        rng = np.random.default_rng(self.env.ep.seed + 7919)
        phase = rng.uniform(0, 2 * np.pi, 5)
        period = rng.uniform(80, 160, 5)
        grip_left = rng.uniform(0.5, 0.9) * GRIPPER_MAX
        for t, q in enumerate(self._plan()):
            q[0:5] = self._home[0:5] + math.radians(2.0) * np.sin(2 * np.pi * t / period + phase)
            q[5] = grip_left
            yield to_lerobot(q)

    def _plan(self) -> Iterator[np.ndarray]:
        env = self.env
        assert env.ep is not None
        lay = env.layout
        top = lay.table_top
        cube = np.array([*env.ep.cube_xy, 0.0])
        goal = np.array([*lay.target_center, 0.0])
        yaw = env.ep.cube_yaw
        grasp_z = top + lay.cube_half + 0.001
        hover = 0.10
        reach = lay.cube_half + GRASP_MARGIN

        def tcp(center: np.ndarray, y: float, z: float) -> np.ndarray:
            """TCP (mặt ngón cố định) để tâm khối nằm ở `center` khi bàn tay quay `y`."""
            side = np.array([math.cos(y), math.sin(y), 0.0])
            return center - self.jaw_sign * reach * side + np.array([0, 0, z])

        q = self._home.copy()
        pos = self.HOME_RIGHT.copy()
        cur_yaw = 0.0
        ik = self.ik["right"]

        def go(p: np.ndarray, y: float, n: int, grip: float) -> Iterator[np.ndarray]:
            nonlocal pos, cur_yaw, q
            g0 = q[11]
            for k, pk in enumerate(_lerp(pos, p, n), 1):
                yk = cur_yaw + (y - cur_yaw) * k / n
                q[6:11], _ = ik.solve(q[6:11], pk, down_frame(yk), iters=20)
                q[11] = g0 + (grip - g0) * min(1.0, 2 * k / n)
                yield q.copy()
            pos, cur_yaw = p.copy(), y

        yield from go(tcp(cube, yaw, grasp_z + hover), yaw, 30, OPEN)
        yield from go(tcp(cube, yaw, grasp_z), yaw, 22, OPEN)
        yield from go(tcp(cube, yaw, grasp_z), yaw, 14, CLOSE)
        yield from go(tcp(cube, yaw, grasp_z + hover + 0.02), yaw, 24, CLOSE)
        yield from go(tcp(goal, 0.0, grasp_z + hover + 0.02), 0.0, 34, CLOSE)
        yield from go(tcp(goal, 0.0, grasp_z + 0.004), 0.0, 22, CLOSE)
        yield from go(tcp(goal, 0.0, grasp_z + 0.004), 0.0, 14, OPEN)
        yield from go(tcp(goal, 0.0, grasp_z + hover), 0.0, 20, OPEN)
        for _ in range(EPISODE_STEPS - 180):
            yield q.copy()


EPISODE_STEPS = 200
assert FPS == 30
