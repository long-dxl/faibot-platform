// SPDX-License-Identifier: Apache-2.0
// Tách từ mô phỏng F012 (repo web, commit 3cb1bf1, src/components/sim/sim-core.ts; không đổi tới 32ce0d2).
// Giữ nguyên thuật toán và hằng số; chỉ tách file, sửa import, thêm khẳng định kiểu cho chế độ strict.
// Toán vector và quaternion (sim-core.ts dòng 6–44).
import { DMath } from './detmath.ts';

export type V3 = [number, number, number];
export type Q = [number, number, number, number]; // w x y z
export interface Pose {
  p: V3;
  q: Q;
}

// ---------- toán ----------
export const qmul = (a: Q, b: Q): Q => [
  a[0] * b[0] - a[1] * b[1] - a[2] * b[2] - a[3] * b[3],
  a[0] * b[1] + a[1] * b[0] + a[2] * b[3] - a[3] * b[2],
  a[0] * b[2] - a[1] * b[3] + a[2] * b[0] + a[3] * b[1],
  a[0] * b[3] + a[1] * b[2] - a[2] * b[1] + a[3] * b[0],
];
export const qconj = (a: Q): Q => [a[0], -a[1], -a[2], -a[3]];
export const qrot = (q: Q, v: V3): V3 => {
  const [w, x, y, z] = q;
  const tx = 2 * (y * v[2] - z * v[1]);
  const ty = 2 * (z * v[0] - x * v[2]);
  const tz = 2 * (x * v[1] - y * v[0]);
  return [
    v[0] + w * tx + (y * tz - z * ty),
    v[1] + w * ty + (z * tx - x * tz),
    v[2] + w * tz + (x * ty - y * tx),
  ];
};
export const qaxis = (axis: number[], a: number): Q => {
  const s = DMath.sin(a / 2);
  return [DMath.cos(a / 2), axis[0]! * s, axis[1]! * s, axis[2]! * s];
};
export const add = (a: V3, b: V3): V3 => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
export const sub = (a: V3, b: V3): V3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
export const scale = (a: V3, s: number): V3 => [a[0] * s, a[1] * s, a[2] * s];
export const dot = (a: V3, b: V3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
export const len = (a: V3) => Math.hypot(a[0], a[1], a[2]);
export const cross = (a: V3, b: V3): V3 => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];
export const compose = (a: Pose, b: Pose): Pose => ({
  p: add(a.p, qrot(a.q, b.p)),
  q: qmul(a.q, b.q),
});
export const inverse = (a: Pose): Pose => {
  const qi = qconj(a.q);
  return { p: scale(qrot(qi, a.p), -1), q: qi };
};
export const wrapPi = (a: number) => DMath.atan2(DMath.sin(a), DMath.cos(a));
export const DEG = Math.PI / 180;
