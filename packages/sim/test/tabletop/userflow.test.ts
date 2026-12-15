// SPDX-License-Identifier: Apache-2.0
// T0.8: luồng người dùng 100 seed (scripts/test-sim.mjs, repo web @ 3cb1bf1).
import { describe, expect, it } from 'vitest';
import { fmtPen, maxInto, userFlow, type Pen } from './helpers.ts';

describe('T0.8 tabletop (F012)', () => {
  it('f012.userflow-100: mũi tên xuống, kéo, giữ Q, khép, E, kéo, mở; seed 1–100 ≥ 98% khối vào hộp', () => {
    let total = 0;
    let drift = 0;
    const pen: Pen = {};
    const bad: string[] = [];
    for (let seed = 1; seed <= 100; seed++) {
      const r = userFlow(seed);
      total += r.n;
      drift = Math.max(drift, r.drift);
      maxInto(pen, r.pen);
      if (r.n < 4) bad.push(`seed ${seed}: ${r.n}/4 ${r.misses.join('; ')}`);
    }
    console.log(
      `  luồng người dùng: ${total}/400 khối vào hộp (${(total / 4).toFixed(1)}%), tâm gắp trôi ngang tối đa khi giữ Q ${(drift * 1000).toFixed(2)} mm${bad.length ? '\n   ' + bad.slice(0, 10).join('\n   ') : ''}`,
    );
    console.log(`  xuyên tối đa (mm): ${fmtPen(pen)}`);
    expect(total).toBeGreaterThanOrEqual(392);
    for (const k in pen) expect(pen[k], `${k} xuyên`).toBeLessThanOrEqual(0.002);
    expect(drift).toBeLessThanOrEqual(0.003);
  }, 300_000);
});
