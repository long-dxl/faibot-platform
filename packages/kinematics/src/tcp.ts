// SPDX-License-Identifier: Apache-2.0
// Tách từ mô phỏng F012 (repo web, commit 3cb1bf1, src/components/sim/sim-core.ts; không đổi tới 32ce0d2).
// Giữ nguyên thuật toán và hằng số; chỉ tách file, sửa import, thêm khẳng định kiểu cho chế độ strict.
// Tâm vùng gắp, góc chúc, hằng gắp (sim-core.ts dòng 71–133).
import { DMath } from './detmath.ts';
import {
  add,
  compose,
  cross,
  dot,
  len,
  qaxis,
  qmul,
  qrot,
  scale,
  sub,
  type Pose,
  type V3,
} from './math.ts';
import { BI, fk, GRIPPER_BODY, J_GRIP, JAW_BODY, JOINTS, LOCAL } from './fk.ts';

// Vùng gắp: tâm giữa hai ngàm trong khung gripper (ngàm cố định mặt trong x ≈ -8 mm; khối 3 cm)
export const CUBE = 0.03;
export const GRASP_CENTER: V3 = [0.007, 0, -0.088];
export const GRASP_TOL = 0.008; // ±8 mm mỗi trục
export const GRIP_ATTACH_PCT = 30;
const FIXED_TIP: V3 = [-0.0081, 0, -0.1018];
const JAW_TIP: V3 = [-0.012, -0.0785, 0.0192]; // trong khung ngàm động
const JAW_PAD: V3 = [-0.0123, -0.076, 0.01875];

export const pctOf = (qg: number) =>
  ((qg - JOINTS[J_GRIP]!.lo!) / (JOINTS[J_GRIP]!.hi! - JOINTS[J_GRIP]!.lo!)) * 100;
export const qOfPct = (p: number) =>
  JOINTS[J_GRIP]!.lo! + (p / 100) * (JOINTS[J_GRIP]!.hi! - JOINTS[J_GRIP]!.lo!);

/** % gripper khi hai ngàm vừa chạm khối 3 cm */
export const HOLD_PCT = (() => {
  const jawLocal: Pose = { p: LOCAL[JAW_BODY!]!.p, q: LOCAL[JAW_BODY!]!.q };
  const target = GRASP_CENTER[0] + CUBE / 2;
  let lo = JOINTS[J_GRIP]!.lo;
  let hi = JOINTS[J_GRIP]!.hi;
  const xAt = (a: number) =>
    compose(
      { p: jawLocal.p, q: qmul(jawLocal.q, qaxis([0, 0, 1], a)) },
      { p: JAW_PAD, q: [1, 0, 0, 0] },
    ).p[0];
  const inc = xAt(hi!) > xAt(lo!);
  for (let i = 0; i < 50; i++) {
    const m = (lo! + hi!) / 2;
    if (xAt(m) < target === inc) lo = m;
    else hi = m;
  }
  return pctOf((lo! + hi!) / 2);
})();

export interface Tcp {
  p: V3; // tâm vùng gắp (thế giới)
  pitch: number; // góc hướng ngàm so với mặt ngang trong mặt phẳng cánh tay (π/2 = chúc thẳng xuống)
  approach: V3;
  gripper: Pose;
}
let HSIGN = 1;
export function tcpOf(q: ArrayLike<number>, poses = fk(q)): Tcp {
  const g = poses[GRIPPER_BODY!];
  const p = add(g!.p, qrot(g!.q, GRASP_CENTER));
  const a = qrot(g!.q, [0, 0, -1]);
  const lift = poses[BI.upper_arm!];
  const n = qrot(lift!.q, [0, 0, 1]);
  let h = cross(n, [0, 0, 1]);
  const hl = len(h) || 1;
  h = scale(h, HSIGN / hl);
  return { p, pitch: DMath.atan2(-a[2], dot(a, h)), approach: a, gripper: g! };
}
{
  // chọn chiều h để vươn thẳng ra trước là pitch ≈ 0
  const q = [0, 0, 0, 0, 0, 0];
  const t = tcpOf(q);
  const reach = sub(t.p, fk(q)[BI.shoulder!]!.p);
  reach[2] = 0;
  const lift = fk(q)[BI.upper_arm!];
  const h = cross(qrot(lift!.q, [0, 0, 1]), [0, 0, 1]);
  HSIGN = dot(h, reach) >= 0 ? 1 : -1;
}

/** Điểm thấp nhất của hai đầu ngàm (thế giới) */
export function tipsMinZ(poses: Pose[]) {
  const g = poses[GRIPPER_BODY!];
  const j = poses[JAW_BODY!];
  return Math.min(add(g!.p, qrot(g!.q, FIXED_TIP))[2], add(j!.p, qrot(j!.q, JAW_TIP))[2]);
}
