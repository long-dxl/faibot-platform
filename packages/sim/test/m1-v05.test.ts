// SPDX-License-Identifier: Apache-2.0
// VirtualM1 v0.5 (P-L, robot commit b690e93): ba bus như `spec.SERVO_BUS` (left = BUS_L, right = BUS_R, base = BUS_B),
// 18 servo mỗi khớp một servo, yaw cổ tay ID 21/22, pan STS3095; tư thế home v0.5 (khuỷu 102°, gập 68°) đọc lại qua
// đúng bus; lỗi giả đi theo bus của servo; rút cáp cả ba bus.
import { describe, expect, it } from 'vitest';
import {
  BROADCAST_ID,
  buildPacket,
  INST,
  M1_SIM_PAIRS,
  M1_SIM_SERVOS,
  M1_TREE_POSES,
  STS3095_MODEL_NUMBER_SIM,
  VirtualM1,
} from '../src/index.ts';
import { syncRead, transact, u16 } from './m1-helpers.ts';

const STEPS_PER_RAD = 4096 / (2 * Math.PI);

describe('VirtualM1 v0.5: ba bus', () => {
  it('bảng 18 servo: ID 1–16, 21, 22; bus theo tay, đế; không có cặp ghép đôi', () => {
    expect(M1_SIM_SERVOS.map((s) => s.id)).toEqual([
      1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 21, 22,
    ]);
    expect(M1_SIM_PAIRS).toEqual({});
    const on = (b: string) => M1_SIM_SERVOS.filter((s) => s.bus === b).map((s) => s.id);
    expect(on('left')).toEqual([1, 2, 3, 4, 5, 6, 21]);
    expect(on('right')).toEqual([7, 8, 9, 10, 11, 12, 22]);
    expect(on('base')).toEqual([13, 14, 15, 16]);
    const model = (n: string) => M1_SIM_SERVOS.find((s) => s.name === n)!.model;
    expect(['left_pan', 'left_shoulder', 'right_elbow', 'lift'].map(model)).toEqual(
      Array(4).fill('sts3095'),
    );
    expect(['left_wrist_yaw', 'right_wrist_flex', 'left_gripper', 'wheel_0'].map(model)).toEqual(
      Array(4).fill('sts3215'),
    );
  });

  it('mỗi bus chỉ có servo của nó: PING quảng bá, model', async () => {
    const m1 = new VirtualM1();
    expect(m1.busNames).toEqual(['left', 'right', 'base']);
    for (const b of m1.busNames) {
      const want = M1_SIM_SERVOS.filter((s) => s.bus === b).map((s) => s.id);
      const ping = await transact(m1.bus(b), buildPacket(BROADCAST_ID, INST.PING), want.length);
      expect(
        [...ping.keys()].sort((x, y) => x - y),
        b,
      ).toEqual(want);
    }
    const r = await syncRead(m1.bus('left'), 3, 2, [1, 21]);
    expect(u16(r.get(1)!.data)).toBe(STS3095_MODEL_NUMBER_SIM);
    expect(u16(r.get(21)!.data)).toBe(777);
    expect(() => m1.bus('main')).toThrow(/không có bus/);
  });

  it('tư thế home v0.5 đọc lại qua bus tay: khuỷu 102°, gập 68°, yaw 0; lift 0 m trên bus đế', async () => {
    const m1 = new VirtualM1({ pose: 'home' });
    const q = M1_TREE_POSES['home']!;
    expect(q['left_elbow']! / (Math.PI / 180)).toBeCloseTo(102, 4);
    expect(q['left_wrist_flex']! / (Math.PI / 180)).toBeCloseTo(68, 4);
    const r = await syncRead(m1.bus('right'), 56, 2, [9, 10, 22]);
    expect(u16(r.get(9)!.data)).toBe(Math.round(2048 + q['right_elbow']! * STEPS_PER_RAD));
    expect(u16(r.get(10)!.data)).toBe(Math.round(2048 + q['right_wrist_flex']! * STEPS_PER_RAD));
    expect(u16(r.get(22)!.data)).toBe(2048);
    const l = await syncRead(m1.bus('base'), 56, 2, [16]);
    expect(u16(l.get(16)!.data)).toBe(0);
  });

  it('lỗi giả theo bus của servo: yaw trái im lặng chỉ mất trên bus left; rút cáp mọi bus', async () => {
    const m1 = new VirtualM1();
    const h = m1.inject({ kind: 'silent', servo: 'left_wrist_yaw' });
    expect((await syncRead(m1.bus('left'), 56, 2, [1, 21])).size).toBe(1);
    expect((await syncRead(m1.bus('right'), 56, 2, [7, 22])).size).toBe(2);
    h.clear();
    expect((await syncRead(m1.bus('left'), 56, 2, [1, 21])).size).toBe(2);
    expect(m1.busOf('lift')).toBe(m1.bus('base'));
    m1.unplug();
    expect(m1.busNames.every((b) => m1.bus(b).isUnplugged)).toBe(true);
    m1.replug();
    expect(m1.busNames.some((b) => m1.bus(b).isUnplugged)).toBe(false);
    expect(() => m1.inject({ kind: 'silent', servo: 'left_shoulder_b' })).toThrow(/không có servo/);
    expect(() => m1.inject({ kind: 'pair_drift', joint: 'left_shoulder', degPerS: 1 })).toThrow(
      /không phải khớp ghép đôi/,
    );
  });
});
