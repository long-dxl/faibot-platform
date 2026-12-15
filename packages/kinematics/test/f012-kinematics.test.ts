// SPDX-License-Identifier: Apache-2.0
// T0.8: hai test động học của scripts/test-sim.mjs (repo web @ 3cb1bf1), chuyển sang Vitest với cùng ngưỡng.
import so101Xml from '../model-src/so101.xml?raw';
import { describe, expect, it } from 'vitest';
import { DEG, JOINTS, ikFrame, tcpOf, type V3 } from '../src/index.ts';
import { mulberry32, HOME } from './helpers.ts';

const xml = so101Xml.replace(/<!--[\s\S]*?-->/g, '');
const xmlJoints = [...xml.matchAll(/<joint\b[^>]*name="([^"]+)"[^>]*range="([^"]+)"/g)].map(
  (m) => ({ name: m[1]!, range: m[2]!.trim().split(/\s+/).map(Number) }),
);
const dist = (a: V3, b: V3) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
const within = (q: number[]) =>
  q.every((v, i) => v >= JOINTS[i]!.lo! - 1e-9 && v <= JOINTS[i]!.hi! + 1e-9);

describe('T0.8 kinematics (F012)', () => {
  it('f012.limits: giới hạn khớp trong mô hình = so101.xml', () => {
    expect(xmlJoints).toHaveLength(6);
    expect(JOINTS).toHaveLength(6);
    for (const j of xmlJoints) {
      const m = JOINTS.find((x) => x.name === j.name);
      expect(m, `thiếu khớp ${j.name}`).toBeDefined();
      expect(Math.abs(m!.lo! - j.range[0]!)).toBeLessThan(1e-6);
      expect(Math.abs(m!.hi! - j.range[1]!)).toBeLessThan(1e-6);
    }
  });

  it('f012.ik-random: 10 000 mục tiêu ngẫu nhiên, không vượt giới hạn, không nhảy', () => {
    const rnd = mulberry32(42);
    let q = HOME.slice();
    let maxStep = 0;
    let maxJump = 0;
    for (let i = 0; i < 10000; i++) {
      // mục tiêu trong và ngoài tầm với (tới 0,6 m), góc chúc bất kỳ
      const target: V3 = [(rnd() - 0.3) * 0.9, (rnd() - 0.5) * 1.0, rnd() * 0.5];
      const pitch = (rnd() * 140 - 30) * DEG;
      const t0 = tcpOf(q).p;
      const q2 = ikFrame(q, target, pitch);
      expect(within(q2), `vượt giới hạn tại mục tiêu ${i}`).toBe(true);
      for (let j = 0; j < 6; j++) maxStep = Math.max(maxStep, Math.abs(q2[j]! - q[j]!));
      maxJump = Math.max(maxJump, dist(tcpOf(q2).p, t0));
      q = q2;
    }
    expect(maxStep).toBeLessThanOrEqual(6 * DEG + 1e-9);
    expect(maxJump).toBeLessThanOrEqual(0.02);
    console.log(
      `  IK ngẫu nhiên: khớp đổi tối đa ${(maxStep / DEG).toFixed(2)}°/khung, tâm gắp dịch tối đa ${(maxJump * 1000).toFixed(1)} mm/khung`,
    );
  }, 60_000);
});
