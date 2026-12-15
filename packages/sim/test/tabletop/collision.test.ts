// SPDX-License-Identifier: Apache-2.0
// T0.8: 1000 lệnh ngẫu nhiên không xuyên quá 2 mm (scripts/test-sim.mjs, repo web @ 3cb1bf1).
import { JOINTS as J } from '@faibotic/kinematics';
import { describe, expect, it } from 'vitest';
import { mulberry32, penetrations, Sim, type Input } from '../../src/tabletop/index.ts';
import { fmtPen, maxInto, type Pen } from './helpers.ts';

describe('T0.8 tabletop (F012)', () => {
  it('f012.collision-1000: 1000 lệnh ngẫu nhiên (kéo, phím, thanh trượt, khép/mở, Tự xếp) không xuyên quá 2 mm', () => {
    const rnd = mulberry32(2026);
    const pen: Pen = {};
    let frames = 0;
    for (let ep = 0; ep < 10; ep++) {
      const sim = new Sim(500 + ep);
      for (let cmd = 0; cmd < 100; cmd++) {
        const kind = Math.floor(rnd() * 7);
        const n = 10 + Math.floor(rnd() * 50);
        let input: Input = {};
        if (kind === 0) input = { drag: [0.05 + rnd() * 0.3, (rnd() - 0.5) * 0.5, sim.tcp().p[2]] };
        else if (kind === 1)
          input = {
            move: [Math.round(rnd() * 2 - 1), Math.round(rnd() * 2 - 1), Math.round(rnd() * 2 - 1)],
          };
        else if (kind === 2)
          input = { pitch: rnd() < 0.5 ? -1 : 1, roll: Math.round(rnd() * 2 - 1) };
        else if (kind === 3) {
          const j = Math.floor(rnd() * 6);
          sim.setJoint(j, j === 5 ? rnd() * 100 : J[j]!.lo! + rnd() * (J[j]!.hi! - J[j]!.lo!));
        } else if (kind === 4) sim.setGrip(rnd() < 0.5 ? 0 : 100);
        else if (kind === 5 && rnd() < 0.3) sim.startAuto();
        else input = { move: [0, 0, -1] };
        for (let f = 0; f < n; f++) {
          sim.step(1 / 60, input);
          frames++;
          maxInto(pen, penetrations(sim));
        }
      }
    }
    console.log(`  1000 lệnh ngẫu nhiên (${frames} khung), xuyên tối đa (mm): ${fmtPen(pen)}`);
    for (const k in pen) expect(pen[k], `${k} xuyên`).toBeLessThanOrEqual(0.002);
  }, 180_000);
});
