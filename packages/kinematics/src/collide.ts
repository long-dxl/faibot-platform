// SPDX-License-Identifier: Apache-2.0
// Tách từ mô phỏng F012 (repo web, commit 3cb1bf1, src/components/sim/sim-core.ts; không đổi tới 32ce0d2).
// Giữ nguyên thuật toán và hằng số; chỉ tách file, sửa import, thêm khẳng định kiểu cho chế độ strict.
// Va chạm hộp có hướng (OBB), giới hạn khớp (sim-core.ts dòng 136–196).
import { COLLIDERS, BODIES } from './model.gen.ts';
import { add, cross, dot, len, qrot, scale, sub, type Pose, type V3 } from './math.ts';
import { BI, JOINTS } from './fk.ts';

// ---------- va chạm (hộp có hướng, không engine vật lý) ----------
export interface OBB {
  c: V3;
  u: [V3, V3, V3];
  e: V3;
  r: number;
}
export const EX: V3 = [1, 0, 0];
export const EY: V3 = [0, 1, 0];
export const EZ: V3 = [0, 0, 1];
export const obb = (pose: Pose, c: V3, e: V3): OBB => ({
  c: add(pose.p, qrot(pose.q, c)),
  u: [qrot(pose.q, EX), qrot(pose.q, EY), qrot(pose.q, EZ)],
  e,
  r: Math.hypot(e[0], e[1], e[2]),
});
/** Định lý trục tách: depth > 0 là độ xuyên (theo trục ít xuyên nhất), < 0 là khe hở tối thiểu; n hướng từ A sang B */
export function sat(A: OBB, B: OBB): { depth: number; n: V3 } {
  const T = sub(B.c, A.c);
  const dist = len(T);
  if (dist > A.r + B.r + 0.002) return { depth: -(dist - A.r - B.r), n: scale(T, 1 / dist) };
  let best = Infinity;
  let bn: V3 = [0, 0, 1];
  const test = (L: V3) => {
    const l = len(L);
    if (l < 1e-6) return;
    const n = scale(L, 1 / l);
    const ra =
      A.e[0] * Math.abs(dot(A.u[0], n)) +
      A.e[1] * Math.abs(dot(A.u[1], n)) +
      A.e[2] * Math.abs(dot(A.u[2], n));
    const rb =
      B.e[0] * Math.abs(dot(B.u[0], n)) +
      B.e[1] * Math.abs(dot(B.u[1], n)) +
      B.e[2] * Math.abs(dot(B.u[2], n));
    const d = dot(T, n);
    const o = ra + rb - Math.abs(d);
    if (o < best) {
      best = o;
      bn = d >= 0 ? n : scale(n, -1);
    }
  };
  for (const u of A.u) test(u);
  for (const u of B.u) test(u);
  for (const a of A.u) for (const b of B.u) test(cross(a, b));
  return { depth: best, n: bn };
}
export const minZ = (b: OBB) =>
  b.c[2] -
  (b.e[0] * Math.abs(b.u[0][2]) + b.e[1] * Math.abs(b.u[1][2]) + b.e[2] * Math.abs(b.u[2][2]));

export const RCOL = COLLIDERS.map((c) => ({
  bi: BI[c.body],
  c: c.c as V3,
  h: c.h as V3,
  body: c.body,
}));
export const TABLE_EXEMPT = new Set(['base', 'shoulder']);
export const SLOP = 0.0008; // dung sai xuyên cho phép khi chặn
export const PUSH_EPS = 0.0002;
export const CONTACT = 0.0015; // khe ≤ 1,5 mm coi là chạm
// ngàm cố định: các lát của gripper dưới lòng bàn tay; ngàm động: các lát xa trục quay
export const FIXED_JAW = RCOL.map((c, i) =>
  c.body === 'gripper' && c.c[2] < -0.04 ? i : -1,
).filter((i) => i >= 0);
export const MOVING_JAW = RCOL.map((c, i) =>
  c.body === 'moving_jaw_so101_v1' && c.c[1] < -0.045 ? i : -1,
).filter((i) => i >= 0);
// Tự va chạm: mọi cặp hộp thuộc hai khâu KHÔNG liền kề (bỏ cha-con và hai khâu con cùng cha), kể cả servo
const PARENT_NAME = Object.fromEntries(BODIES.map((b) => [b.name, b.parent]));
const adjacent = (a: string, b: string) =>
  a === b ||
  PARENT_NAME[a] === b ||
  PARENT_NAME[b] === a ||
  (PARENT_NAME[a] !== null && PARENT_NAME[a] === PARENT_NAME[b]);
export const SELF_PAIRS: [number, number][] = [];
RCOL.forEach((a, i) =>
  RCOL.forEach((b, j) => {
    if (j > i && !adjacent(a.body, b.body)) SELF_PAIRS.push([i, j]);
  }),
);
export const robotBoxes = (poses: Pose[]) => RCOL.map((c) => obb(poses[c.bi!]!, c.c, c.h));

export const clampJoint = (i: number, v: number) =>
  Math.min(JOINTS[i]!.hi!, Math.max(JOINTS[i]!.lo!, v));
