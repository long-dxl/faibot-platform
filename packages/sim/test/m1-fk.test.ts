// SPDX-License-Identifier: Apache-2.0
// FK tâm kẹp Faibot M1 của core (`m1TcpFk`, theo cây tree.gen.ts) so với SDK Python của repo robot ở đúng commit đã
// ghim (fixtures/m1/fk-sdk.ref.json, sinh bằng fixtures/m1/fk-sdk-ref.py): 332 mẫu, hai tay, có cuộn riêng và
// yaw riêng. Cổ tay 6+1 (v0.5): gập -> yaw -> cuộn, gốc khớp yaw lệch (x, y, z) khỏi trục gập, TCP lệch trục cuộn và quay theo góc cuộn; tay phải gương y.
import { describe, expect, it } from 'vitest';
import {
  M1_NODES,
  M1_TCP_BY_SIDE_M,
  M1_TCP_LOCAL_IN_WRIST_ROLL_M,
  M1_TREE_SOURCE,
  m1NodeFrame,
  m1TcpFk,
} from '../src/index.ts';
import refText from './fixtures/m1/fk-sdk.ref.json?raw';

interface Ref {
  source: { repo: string; commit: string };
  joints: string[];
  samples: { side: 'left' | 'right'; lift: number; q: number[]; tcp_m: number[] }[];
}
const ref = JSON.parse(refText) as Ref;

const pose = (s: Ref['samples'][number]): Record<string, number> => ({
  lift: s.lift,
  ...Object.fromEntries(ref.joints.map((j, i) => [`${s.side}_${j}`, s.q[i] ?? 0])),
});

const TOL = 1e-12;

describe('M1 FK tâm kẹp: core so SDK', () => {
  it('fixture lấy từ đúng commit robot đang ghim', () => {
    expect(ref.source.repo).toBe(M1_TREE_SOURCE.repo);
    expect(ref.source.commit).toBe(M1_TREE_SOURCE.commit);
    expect(ref.samples.length).toBeGreaterThanOrEqual(300);
  });

  it(`mọi mẫu: TCP lệch SDK ≤ ${TOL} m`, () => {
    let worst = 0;
    for (const s of ref.samples) {
      const p = m1TcpFk(pose(s), s.side);
      const d = Math.hypot(
        p[0] - (s.tcp_m[0] ?? NaN),
        p[1] - (s.tcp_m[1] ?? NaN),
        p[2] - (s.tcp_m[2] ?? NaN),
      );
      worst = Math.max(worst, d);
      expect(d, `${s.side} ${JSON.stringify(s.q)} lift ${s.lift}`).toBeLessThanOrEqual(TOL);
    }
    expect(worst).toBeLessThanOrEqual(TOL);
  });

  it('cổ tay 6+1: gốc yaw lệch y (ROLL_DY) khỏi trục gập, gốc cuộn thấp hơn yaw; TCP theo từng tay (phải là gương y)', () => {
    const yaw = M1_NODES.find((n) => n.name === 'left_wrist_yaw');
    expect(yaw?.parent).toBe('left_wrist_flex');
    expect(Math.abs(yaw?.originRelM[1] ?? 0)).toBeGreaterThan(1e-3);
    const roll = M1_NODES.find((n) => n.name === 'left_wrist_roll');
    expect(roll?.parent).toBe('left_wrist_yaw');
    expect(Math.abs(roll?.originRelM[2] ?? 0)).toBeGreaterThan(1e-3);
    const r = M1_NODES.find((n) => n.name === 'right_wrist_yaw');
    expect(r?.originRelM[1]).toBe(-(yaw?.originRelM[1] ?? 0));
    expect(M1_TCP_BY_SIDE_M.left).toEqual(M1_TCP_LOCAL_IN_WRIST_ROLL_M);
    expect(M1_TCP_BY_SIDE_M.right[1]).toBe(-M1_TCP_BY_SIDE_M.left[1]);
    // TCP tay phải lấy nhầm bản tay trái thì lệch 2·|TCP_DY| = 6,6 mm: test mẫu ở trên bắt được.
    expect(2 * Math.abs(M1_TCP_BY_SIDE_M.left[1])).toBeGreaterThan(1e-3);
  });

  it('cuộn quay lệch TCP quanh trục cuộn: khoảng cách TCP tới trục giữ nguyên, vị trí đổi', () => {
    const q0 = { left_wrist_roll: 0 };
    const q1 = { left_wrist_roll: Math.PI / 2 };
    const p0 = m1TcpFk(q0, 'left');
    const p1 = m1TcpFk(q1, 'left');
    const f = m1NodeFrame('left_wrist_roll', q0);
    const lateral = (p: readonly number[]) =>
      Math.hypot((p[1] ?? 0) - f.t[1], (p[2] ?? 0) - f.t[2]);
    expect(lateral(p1)).toBeCloseTo(lateral(p0), 12);
    expect(Math.hypot(p1[1] - p0[1], p1[2] - p0[2])).toBeGreaterThan(5e-3);
    expect(p1[0]).toBeCloseTo(p0[0], 12);
  });

  it('node lạ báo lỗi', () => {
    expect(() => m1NodeFrame('nope', {})).toThrow(/không có node/);
  });
});
