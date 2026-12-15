// SPDX-License-Identifier: Apache-2.0
// T0.8 (bổ sung): Tự xếp trùng từng bit với mã F012 gốc; API ghi episode cho dataset tổng hợp.
import { describe, expect, it } from 'vitest';
import goldenJson from '../golden/f012-tabletop.json';
import { recordAutoEpisode, Sim } from '../../src/tabletop/index.ts';

interface Golden {
  auto: { seed: number; frames: { q: number[]; cubes: number[][] }[]; inBox: number }[];
}
const golden = goldenJson as Golden;
// JSON không giữ dấu của số 0 (-0 ghi thành 0), nên đưa -0 về 0 trước khi so.
const z0 = (v: number) => v + 0;

describe('T0.8 tabletop golden và API episode', () => {
  it('f012.golden-auto: 900 bước Tự xếp seed 1–3 trùng bit với web@3cb1bf1', () => {
    for (const g of golden.auto) {
      const sim = new Sim(g.seed);
      sim.startAuto();
      const frames: { q: number[]; cubes: number[][] }[] = [];
      for (let n = 0; n < 900; n++) {
        sim.step(1 / 60);
        if (n % 90 === 89)
          frames.push({
            q: sim.q.map(z0),
            cubes: sim.cubes.map((c) => [...c.p, ...c.q].map(z0)),
          });
      }
      expect(frames).toEqual(g.frames);
      expect(sim.inBoxCount).toBe(g.inBox);
    }
  }, 60_000);

  it('tabletop.episode: tất định theo seed, 30 Hz, state/action đơn vị LeRobot, xong 4/4', () => {
    const a = recordAutoEpisode(11);
    const b = recordAutoEpisode(11);
    expect(a).toEqual(b);
    expect(a.success).toBe(true);
    expect(a.fps).toBe(30);
    const f = a.frames;
    expect(f.length).toBeGreaterThan(30 * 5);
    expect(f[1]!.t - f[0]!.t).toBeCloseTo(1 / 30, 12);
    for (let i = 0; i + 1 < f.length; i++) expect(f[i]!.action).toEqual(f[i + 1]!.state);
    expect(f[0]!.state).toHaveLength(6);
    expect(f[0]!.cubes).toHaveLength(4);
    expect(f.at(-1)!.inBoxCount).toBe(4);
    const g = f[0]!.state[5]!;
    expect(g).toBeGreaterThanOrEqual(0);
    expect(g).toBeLessThanOrEqual(100);
  }, 60_000);
});
