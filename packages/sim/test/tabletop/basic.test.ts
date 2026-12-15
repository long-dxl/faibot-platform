// SPDX-License-Identifier: Apache-2.0
// T0.8: các test cảnh của scripts/test-sim.mjs (repo web @ 3cb1bf1) chạy nhanh, cùng ngưỡng.
import { CUBE, fk, GRIP_ATTACH_PCT, GRIPPER_BODY, tcpOf, type V3 } from '@faibotic/kinematics';
import { describe, expect, it } from 'vitest';
import { BOX, inBox, layoutCubes, Sim, SPEED } from '../../src/tabletop/index.ts';
import { DEG, dist, rot, runChecked, userFlow } from './helpers.ts';

describe('T0.8 tabletop (F012)', () => {
  it('f012.reach-edge: kéo ra ngoài tầm với thì dừng ở biên, không nhảy', () => {
    const sim = new Sim(3);
    // kéo thẳng ra xa 1 m theo hướng +x trong 4 giây
    const far: V3 = [1.0, 0.05, 0.1];
    const s = runChecked(sim, 240, () => ({ drag: far }));
    const t1 = tcpOf(sim.q).p;
    const s2 = runChecked(sim, 60, () => ({ drag: far }));
    const t2 = tcpOf(sim.q).p;
    expect(s.limitOk && s2.limitOk).toBe(true);
    expect(s.maxStep).toBeLessThanOrEqual(6 * DEG + 1e-9);
    expect(s.maxJump).toBeLessThanOrEqual(0.02);
    expect(dist(t1, t2), 'ở biên vẫn trôi').toBeLessThan(0.002);
    expect(dist(sim.target, t2), 'đích không bị kéo về biên').toBeLessThanOrEqual(0.0045);
  }, 30_000);

  it('f012.slow: chế độ chậm = tốc độ × 0,3', () => {
    expect(SPEED.slow).toBe(0.3);
    const a = new Sim(5);
    const b = new Sim(5);
    b.slow = true;
    const p0 = tcpOf(a.q).p;
    for (let i = 0; i < 20; i++) {
      a.step(1 / 60, { move: [0, 1, 0] });
      b.step(1 / 60, { move: [0, 1, 0] });
    }
    const ra = dist(tcpOf(a.q).p, p0);
    const rb = dist(tcpOf(b.q).p, p0);
    expect(Math.abs(rb / ra - 0.3)).toBeLessThan(0.03);
  });

  it('f012.seed-layout: khối trong tầm với, cách nhau ≥ 5 cm, không đè hộp', () => {
    for (let seed = 1; seed <= 200; seed++) {
      const cubes = layoutCubes(seed);
      expect(cubes).toHaveLength(4);
      for (const c of cubes) {
        const half = BOX.inner + BOX.wall + CUBE / 2;
        expect(
          Math.abs(c.p[0] - BOX.c[0]) > half || Math.abs(c.p[1] - BOX.c[1]) > half,
          `seed ${seed}: khối đè hộp`,
        ).toBe(true);
        for (const o of cubes)
          if (o !== c)
            expect(Math.hypot(o.p[0] - c.p[0], o.p[1] - c.p[1])).toBeGreaterThanOrEqual(
              0.05 - 1e-9,
            );
      }
    }
  }, 30_000);

  it('f012.grasp: chỉ gắn khi hai ngàm chạm hai mặt đối diện và gripper ≤ 30%; ngàm dừng ở mặt khối', () => {
    expect(GRIP_ATTACH_PCT).toBe(30);
    // lệch ngang 35 mm theo bề ngang ngón: ngàm không ôm được khối, không gắp
    const sim = new Sim(7);
    const c = sim.cubes[0]!;
    sim.setGrip(100);
    for (let i = 0; i < 72; i++) sim.step(1 / 60, { pitch: 1 });
    // lệch theo bề ngang ngón (trục y gripper, tính lại sau khi tay xoay theo), không theo hướng khép
    for (let k = 0; k < 3; k++) {
      const gy = rot(fk(sim.q)[GRIPPER_BODY!]!.q, [0, 1, 0]);
      const gl = Math.hypot(gy[0], gy[1]);
      const off = [c.p[0] + (gy[0] / gl) * 0.035, c.p[1] + (gy[1] / gl) * 0.035] as const;
      for (let i = 0; i < 200; i++) sim.step(1 / 60, { drag: [off[0], off[1], sim.tcp().p[2]] });
    }
    for (let i = 0; i < 300; i++) sim.step(1 / 60, { move: [0, 0, -1] });
    sim.setGrip(0);
    for (let i = 0; i < 90; i++) sim.step(1 / 60);
    expect(sim.held, 'gắp khi ngàm không ôm khối').not.toBe(c);
    // đúng vị trí: gắp được, ngàm dừng khi chạm (không khép tới 0%), không cắm vào khối
    const s2 = userFlow(7);
    expect(s2.n).toBe(4);
    expect(s2.pen.heldJaw ?? 0, 'ngàm cắm vào khối').toBeLessThanOrEqual(0.002);
  }, 30_000);

  it('f012.reset: vị trí mới theo seed, 0/4, không cầm', () => {
    const sim = new Sim(9);
    sim.startAuto();
    runChecked(sim, 60 * 60, null, (x) => !x.auto);
    expect(sim.inBoxCount).toBe(4);
    const before = sim.cubes.map((c) => c.p.slice());
    sim.reset(10);
    expect(sim.inBoxCount).toBe(0);
    expect(sim.held).toBeNull();
    expect(sim.auto).toBeNull();
    expect(sim.cubes.every((c, i) => dist(c.p, before[i]!) > 0.01)).toBe(true);
    expect(sim.cubes.map((c) => c.p)).toEqual(layoutCubes(10).map((c) => c.p));
    expect(sim.cubes.every((c) => !inBox(c))).toBe(true);
  }, 30_000);

  it('f012.home: tư thế ban đầu dựng lên, gripper chúc về bàn; Đặt lại về đúng tư thế này', () => {
    const sim = new Sim(4);
    const t = sim.tcp();
    expect(t.p[2] > 0.12 && t.pitch > 30 * DEG).toBe(true);
    sim.step(1 / 60, { move: [1, 0, 0] });
    sim.reset(5);
    expect(sim.q).toEqual(new Sim(1).q);
  });
});
