// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { estopIncompleteInfo } from './estop-report.ts';

describe('estopIncompleteInfo', () => {
  it('đọc dạng runtime hiện tại: roles', () => {
    expect(
      estopIncompleteInfo({ detail: { roles: 'leader,follower', action: 'unplug_power' } }),
    ).toEqual({
      arms: [
        { role: 'leader', motors: [] },
        { role: 'follower', motors: [] },
      ],
      sent: undefined,
      disconnected: [],
    });
  });

  it('đọc dạng runtime: motors vai.motor và disconnected', () => {
    const info = estopIncompleteInfo({
      detail: {
        roles: 'follower,leader',
        motors: 'follower.shoulder_pan,follower.gripper,leader.wrist_roll',
        sent: true,
        action: 'unplug_power',
        disconnected: 'follower',
      },
    });
    expect(info.arms).toEqual([
      { role: 'leader', motors: ['wrist_roll'] },
      { role: 'follower', motors: ['shoulder_pan', 'gripper'] },
    ]);
    expect(info.sent).toBe(true);
    expect(info.disconnected).toEqual(['follower']);
  });

  it('disconnected bỏ vai trò lạ; tay đã ngắt luôn có trong danh sách tay', () => {
    const info = estopIncompleteInfo({ detail: { disconnected: 'leader,robot' } });
    expect(info.disconnected).toEqual(['leader']);
    expect(info.arms).toEqual([{ role: 'leader', motors: [] }]);
  });

  it('motor vai lạ có tiền tố thì bỏ, không gán cho role đơn', () => {
    const info = estopIncompleteInfo({ detail: { role: 'leader', motors: 'x.gripper' } });
    expect(info.arms).toEqual([{ role: 'leader', motors: [] }]);
  });

  it('đọc tay và motor dạng role:motor, kèm sent', () => {
    const info = estopIncompleteInfo({
      detail: { motors: 'follower:elbow_flex,follower:gripper', sent: true },
    });
    expect(info.arms).toEqual([{ role: 'follower', motors: ['elbow_flex', 'gripper'] }]);
    expect(info.sent).toBe(true);
  });

  it('đọc role + motors không tiền tố, bỏ vai trò lạ', () => {
    const info = estopIncompleteInfo({
      detail: { role: 'leader', motors: 'wrist_roll', roles: 'x' },
    });
    expect(info.arms).toEqual([{ role: 'leader', motors: ['wrist_roll'] }]);
  });

  it('không có detail: danh sách rỗng', () => {
    expect(estopIncompleteInfo({}).arms).toEqual([]);
    expect(estopIncompleteInfo({}).disconnected).toEqual([]);
  });
});

describe('Faibot M1: 20 tên servo', () => {
  it('đọc đủ 20 servo của follower M1 cùng 6 motor leader', () => {
    const m1 = [
      'left_pan',
      'left_shoulder',
      'left_shoulder_b',
      'left_elbow',
      'left_elbow_b',
      'left_wrist_flex',
      'left_wrist_roll',
      'left_gripper',
      'right_pan',
      'right_shoulder',
      'right_shoulder_b',
      'right_elbow',
      'right_elbow_b',
      'right_wrist_flex',
      'right_wrist_roll',
      'right_gripper',
      'lift',
      'wheel_0',
      'wheel_1',
      'wheel_2',
    ];
    const info = estopIncompleteInfo({
      detail: {
        roles: 'leader,follower',
        motors: [...m1.map((m) => `follower.${m}`), 'leader.gripper'].join(','),
      },
    });
    expect(info.arms.find((a) => a.role === 'follower')!.motors).toEqual(m1);
    expect(info.arms.find((a) => a.role === 'leader')!.motors).toEqual(['gripper']);
  });
});
