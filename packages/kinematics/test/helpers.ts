// SPDX-License-Identifier: Apache-2.0
// Phần nhỏ của cảnh F012 cần cho test động học. Gói này không import @faibotic/sim (chiều phụ thuộc),
// nên chép lại đúng công thức; golden.test.ts so HOME với giá trị sinh từ mã gốc.
import { DEG, exactAt, JOINTS, J_GRIP } from '../src/index.ts';

/** RNG có seed của F012 (sim-core.ts, `mulberry32`). */
export function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const pctToQ = (p: number) =>
  JOINTS[J_GRIP]!.lo! + (p / 100) * (JOINTS[J_GRIP]!.hi! - JOINTS[J_GRIP]!.lo!);

/** Tư thế ban đầu của F012 (`HOME` trong sim-core.ts). */
export const HOME: number[] = (() => {
  const q = exactAt(
    [0, -40 * DEG, 40 * DEG, 60 * DEG, 0, 0],
    [0.2, 0, 0.17],
    55 * DEG,
    5 * DEG,
  ) ?? [0, -100 * DEG, 85 * DEG, 70 * DEG, 0, 0];
  q[4] = 0;
  q[5] = pctToQ(60);
  return q;
})();
