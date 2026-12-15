// SPDX-License-Identifier: Apache-2.0
// T0.8: Tự xếp không chạm khối khác trên 100 seed (scripts/test-sim.mjs, repo web @ 3cb1bf1).
import { describe, expect, it } from 'vitest';
import { penetrations, Sim } from '../../src/tabletop/index.ts';
import { fmtPen, maxInto, type Pen } from './helpers.ts';

describe('T0.8 tabletop (F012)', () => {
  it('f012.autoplace-100: không chạm khối khác (100 seed), xuyên ≤ 2 mm', () => {
    let ok = 0;
    let touched = 0;
    const pen: Pen = {};
    for (let seed = 1; seed <= 100; seed++) {
      const s = new Sim(seed);
      s.startAuto();
      let prev = s.cubes.map((c) => c.p.slice());
      for (let n = 0; n < 60 * 150 && s.auto; n++) {
        s.step(1 / 60);
        const cur = s.auto?.cube;
        s.cubes.forEach((c, i) => {
          if (
            i !== cur &&
            !c.held &&
            c.vz === 0 &&
            Math.hypot(c.p[0] - prev[i]![0]!, c.p[1] - prev[i]![1]!) > 0.0005
          )
            touched++;
        });
        prev = s.cubes.map((c) => c.p.slice());
        maxInto(pen, penetrations(s));
      }
      if (s.inBoxCount === 4) ok++;
    }
    console.log(
      `  Tự xếp 100 seed: ${ok}/100 đạt 4/4, khung có khối khác bị chạm: ${touched}, xuyên tối đa (mm): ${fmtPen(pen)}`,
    );
    expect(touched).toBe(0);
    expect(ok).toBeGreaterThanOrEqual(98);
    for (const k in pen) expect(pen[k], `${k} xuyên`).toBeLessThanOrEqual(0.002);
  }, 300_000);
});
