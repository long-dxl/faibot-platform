// SPDX-License-Identifier: Apache-2.0
// T0.8 (bổ sung): kết quả FK/IK của gói trùng từng bit với mã F012 gốc (golden sinh bằng gen-f012-golden.ts).
import goldenJson from './golden/f012-golden.json';
import { describe, expect, it } from 'vitest';
import { DEG, fk, HOLD_PCT, ikFrame, type V3 } from '../src/index.ts';
import { HOME, mulberry32 } from './helpers.ts';

interface Golden {
  HOLD_PCT: number;
  HOME: number[];
  fk: number[][];
  ik: number[][];
}
const golden = goldenJson as Golden;

describe('T0.8 golden F012', () => {
  it('f012.golden-fk: FK và hằng gắp trùng bit', () => {
    expect(HOLD_PCT).toBe(golden.HOLD_PCT);
    expect(HOME).toEqual(golden.HOME);
    expect(fk([0.1, -0.2, 0.3, -0.4, 0.5, 0.6]).map((p) => [...p.p, ...p.q])).toEqual(golden.fk);
  });

  it('f012.golden-ik: 200 khung IK trùng bit', () => {
    const rnd = mulberry32(7);
    let q = HOME.slice();
    const out: number[][] = [];
    for (let i = 0; i < 200; i++) {
      const target: V3 = [(rnd() - 0.3) * 0.9, (rnd() - 0.5) * 1.0, rnd() * 0.5];
      const pitch = ((rnd() * 140 - 30) * Math.PI) / 180;
      q = ikFrame(q, target, pitch);
      if (i % 10 === 9) out.push(q.slice());
    }
    expect(out).toEqual(golden.ik);
    expect(DEG).toBe(Math.PI / 180);
  });
});
