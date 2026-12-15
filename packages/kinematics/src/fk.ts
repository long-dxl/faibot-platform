// SPDX-License-Identifier: Apache-2.0
// Tách từ mô phỏng F012 (repo web, commit 3cb1bf1, src/components/sim/sim-core.ts; không đổi tới 32ce0d2).
// Giữ nguyên thuật toán và hằng số; chỉ tách file, sửa import, thêm khẳng định kiểu cho chế độ strict.
// Mô hình khớp và FK (sim-core.ts dòng 46–69).
import { BODIES } from './model.gen.ts';
import { compose, qaxis, qmul, type Pose, type Q, type V3 } from './math.ts';

// ---------- mô hình ----------
export const JOINTS = BODIES.filter((b) => b.joint).map((b) => ({
  name: b.joint!.name,
  body: b.name,
  lo: b.joint!.range[0],
  hi: b.joint!.range[1],
}));
export const NJ = JOINTS.length; // 6: shoulder_pan, shoulder_lift, elbow_flex, wrist_flex, wrist_roll, gripper
export const BI = Object.fromEntries(BODIES.map((b, i) => [b.name, i]));
export const PARENT = BODIES.map((b) => (b.parent ? BI[b.parent] : -1));
export const JOINT_OF_BODY = BODIES.map((b) => JOINTS.findIndex((j) => j.body === b.name));
export const LOCAL = BODIES.map((b) => ({ p: b.pos as V3, q: b.quat as Q }));
export const GRIPPER_BODY = BI.gripper;
export const JAW_BODY = BI.moving_jaw_so101_v1;
export const J_LIFT = 1;
export const J_GRIP = 5;
export const J_ROLL = 4;

/** Vị trí thế giới của mọi body */
export function fk(q: ArrayLike<number>): Pose[] {
  const out: Pose[] = new Array<Pose>(BODIES.length);
  for (let i = 0; i < BODIES.length; i++) {
    const j = JOINT_OF_BODY[i];
    const b = BODIES[i];
    const local: Pose =
      j! >= 0 ? { p: LOCAL[i]!.p, q: qmul(LOCAL[i]!.q, qaxis(b!.joint!.axis, q[j!]!)) } : LOCAL[i]!;
    out[i] = PARENT[i]! < 0 ? local : compose(out[PARENT[i]!]!, local);
  }
  return out;
}
