// SPDX-License-Identifier: Apache-2.0
// T0.8: Tự xếp 4/4 trên 20 seed (scripts/test-sim.mjs, repo web @ 3cb1bf1).
import { describe, expect, it } from 'vitest';
import { Sim } from '../../src/tabletop/index.ts';
import { DEG, runChecked } from './helpers.ts';

describe('T0.8 tabletop (F012)', () => {
  it('f012.autoplace-20: 4/4 trên 20 seed, không vượt giới hạn, không xuyên bàn', () => {
    const times: number[] = [];
    for (let seed = 1; seed <= 20; seed++) {
      const sim = new Sim(seed);
      sim.startAuto();
      const s = runChecked(sim, 60 * 120, null, (x) => !x.auto);
      expect(sim.inBoxCount, `seed ${seed}`).toBe(4);
      expect(s.limitOk, `seed ${seed}: vượt giới hạn`).toBe(true);
      expect(s.maxStep).toBeLessThanOrEqual(6 * DEG + 1e-9);
      expect(s.maxJump).toBeLessThanOrEqual(0.02);
      expect(s.minTip, `seed ${seed}: ngàm dưới mặt bàn`).toBeGreaterThanOrEqual(-0.001);
      times.push(s.frames / 60);
    }
    console.log(
      `  Tự xếp 20 seed: 20/20 đạt 4/4, thời gian ${Math.min(...times).toFixed(1)}–${Math.max(...times).toFixed(1)} s (mô phỏng)`,
    );
  }, 120_000);
});
