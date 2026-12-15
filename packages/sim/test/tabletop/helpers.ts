// SPDX-License-Identifier: Apache-2.0
// Hàm phụ của scripts/test-sim.mjs (repo web @ 3cb1bf1), giữ nguyên logic.
import { fk, GRIPPER_BODY, JAW_BODY, JOINTS, tcpOf, type Q, type V3 } from '@faibotic/kinematics';
import { BOX, OPEN_PCT, penetrations, Sim, type Input } from '../../src/tabletop/index.ts';

export type Pen = Record<string, number>;
export const DEG = Math.PI / 180;
export const fmtPen = (p: Pen) =>
  Object.entries(p)
    .map(([k, v]) => `${k} ${(Math.max(0, v) * 1000).toFixed(2)}`)
    .join(', ');
export const dist = (a: readonly number[], b: readonly number[]) =>
  Math.hypot(a[0]! - b[0]!, a[1]! - b[1]!, a[2]! - b[2]!);
export const within = (q: number[]) =>
  q.every((v, i) => v >= JOINTS[i]!.lo! - 1e-9 && v <= JOINTS[i]!.hi! + 1e-9);

// đầu ngàm thấp nhất (thế giới) để kiểm không xuyên bàn
const FIXED_TIP: V3 = [-0.0081, 0, -0.1018];
const JAW_TIP: V3 = [-0.012, -0.0785, 0.0192];
export const rot = (q: Q, v: V3): V3 => {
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
export const tipsZ = (q: number[]) => {
  const p = fk(q);
  const g = p[GRIPPER_BODY!]!;
  const j = p[JAW_BODY!]!;
  return Math.min(g.p[2] + rot(g.q, FIXED_TIP)[2], j.p[2] + rot(j.q, JAW_TIP)[2]);
};

export interface RunStats {
  maxStep: number;
  maxJump: number;
  minTip: number;
  limitOk: boolean;
  frames: number;
}

/** chạy một mô phỏng, kiểm bất biến mỗi khung */
export function runChecked(
  sim: Sim,
  frames: number,
  inputFn: ((sim: Sim, n: number) => Input) | null,
  stopFn?: (sim: Sim) => boolean,
): RunStats {
  const dt = 1 / 60;
  let prevQ = sim.q.slice();
  let prevT = tcpOf(sim.q).p;
  const stats = { maxStep: 0, maxJump: 0, minTip: Infinity, limitOk: true, frames: 0 };
  for (let n = 0; n < frames; n++) {
    sim.step(dt, inputFn ? inputFn(sim, n) : {});
    for (let i = 0; i < 4; i++)
      stats.maxStep = Math.max(stats.maxStep, Math.abs(sim.q[i]! - prevQ[i]!));
    const t = tcpOf(sim.q).p;
    stats.maxJump = Math.max(stats.maxJump, dist(t, prevT));
    stats.minTip = Math.min(stats.minTip, tipsZ(sim.q));
    if (!within(sim.q)) stats.limitOk = false;
    prevQ = sim.q.slice();
    prevT = t;
    stats.frames = n + 1;
    if (stopFn && stopFn(sim)) break;
  }
  return stats;
}

export const maxInto = (acc: Pen, p: Pen) => {
  for (const k in p) acc[k] = Math.max(acc[k] ?? 0, p[k]!);
};

// Luồng người dùng thật (QC2 M1): giữ mũi tên xuống 1,2 s, kéo (mặt phẳng ngang tại độ cao hiện tại) tới trên khối,
// giữ Q tới khi không hạ được nữa, khép, giữ E, kéo tới trên hộp, mở (nút Mở gripper = OPEN_PCT). Không có bộ điều khiển góc chúc riêng.
export function userFlow(seed: number) {
  const sim = new Sim(seed);
  const dt = 1 / 60;
  const pen: Pen = {};
  const hold = (input: (s: Sim) => Input, frames: number, until?: (s: Sim) => boolean) => {
    for (let n = 0; n < frames; n++) {
      sim.step(dt, input(sim));
      maxInto(pen, penetrations(sim));
      if (until && until(sim)) return true;
    }
    return false;
  };
  const dragTo = (x: number, y: number) => {
    const z = sim.tcp().p[2];
    hold(
      () => ({ drag: [x, y, z] }),
      300,
      (s) => Math.hypot(s.tcp().p[0] - x, s.tcp().p[1] - y) < 0.001,
    );
    hold(() => ({}), 10);
  };
  const slots: [number, number][] = [
    [-0.0215, -0.0215],
    [0.0215, -0.0215],
    [-0.0215, 0.0215],
    [0.0215, 0.0215],
  ];
  sim.setGrip(OPEN_PCT);
  hold(() => ({ pitch: 1 }), 72);
  const misses: string[] = [];
  let drift = 0;
  for (const c of sim.cubes) {
    dragTo(c.p[0], c.p[1]);
    let lastZ = Infinity;
    const x0 = sim.tcp().p;
    hold(
      () => ({ move: [0, 0, -1] }),
      360,
      (s) => {
        const z = s.tcp().p[2];
        drift = Math.max(drift, Math.hypot(s.tcp().p[0] - x0[0], s.tcp().p[1] - x0[1]));
        const stuck = Math.abs(z - lastZ) < 1e-6;
        lastZ = z;
        return stuck;
      },
    );
    sim.setGrip(0);
    hold(() => ({}), 60);
    if (sim.held !== c) {
      const t = sim.tcp().p;
      misses.push(
        `${c.color} lệch ${(Math.hypot(t[0] - c.p[0], t[1] - c.p[1]) * 1000).toFixed(1)} mm, z ${(t[2] * 1000).toFixed(1)} mm`,
      );
      sim.setGrip(OPEN_PCT);
      hold(() => ({}), 60);
      continue;
    }
    hold(
      () => ({ move: [0, 0, 1] }),
      240,
      (s) => s.tcp().p[2] >= 0.075,
    );
    const s = slots.shift()!;
    dragTo(BOX.c[0] + s[0], BOX.c[1] + s[1]);
    sim.setGrip(OPEN_PCT);
    hold(() => ({}), 90);
  }
  return { n: sim.inBoxCount, misses, sim, drift, pen };
}
