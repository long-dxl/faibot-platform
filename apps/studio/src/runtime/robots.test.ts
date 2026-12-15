// SPDX-License-Identifier: Apache-2.0
// Chọn loại follower (lưu trên máy), bảng servo từ mô tả tay, ba bảng ghép M1, việc khoá với M1 ở đợt 1.
import { describe, expect, it } from 'vitest';
import { M1_AUX, M1_CAPABILITIES, M1_JOINT_SPECS } from './fake-m1.ts';
import { M1_MAPS, M1_TELEOP_MODES } from './joint-map.ts';
import { M1_LITE_TYPE } from './m1lite.ts';
import {
  FOLLOWER_TYPES,
  connectType,
  followerTypes,
  isDeviceFormat,
  loadFollowerType,
  lockedFeature,
  saveFollowerType,
  servoNames,
  servoRows,
} from './robots.ts';
import { m1ScenePose } from '../twin/M1TwinView.tsx';

const desc = {
  role: 'follower' as const,
  type: 'faibot_m1',
  joints: M1_JOINT_SPECS,
  auxServos: M1_AUX,
  capabilities: M1_CAPABILITIES,
};

describe('chọn follower', () => {
  it('lưu và đọc lại; giá trị lạ hay chưa có: SO-101', () => {
    const m = new Map<string, string>();
    const kv = {
      getItem: (k: string) => m.get(k) ?? null,
      setItem: (k: string, v: string) => void m.set(k, v),
    };
    expect(loadFollowerType(kv)).toBe('so101_follower');
    saveFollowerType('faibot_m1', kv);
    expect(loadFollowerType(kv)).toBe('faibot_m1');
    m.set('faibotic.robot/follower', 'xyz');
    expect(loadFollowerType(kv)).toBe('so101_follower');
    expect(loadFollowerType(null)).toBe('so101_follower');
  });
  it('bản dùng thử: chỉ SO-101; đã lưu faibot_m1 hay M1 bản gọn thì về SO-101', () => {
    expect(followerTypes(true)).toEqual(['so101_follower']);
    expect(followerTypes(false)).toEqual(FOLLOWER_TYPES);
    const m = new Map<string, string>([['faibotic.robot/follower', 'faibot_m1']]);
    const kv = { getItem: (k: string) => m.get(k) ?? null, setItem: () => undefined };
    expect(loadFollowerType(kv, followerTypes(true))).toBe('so101_follower');
    expect(loadFollowerType(kv, followerTypes(false))).toBe('faibot_m1');
    m.set('faibotic.robot/follower', M1_LITE_TYPE);
    expect(loadFollowerType(kv, followerTypes(true))).toBe('so101_follower');
  });
  it('leader luôn là SO-101', () => {
    expect(connectType('leader', 'faibot_m1')).toBe('so101_leader');
    expect(connectType('follower', 'faibot_m1')).toBe('faibot_m1');
  });
});

describe('bảng servo', () => {
  it('18 dòng (M1 v0.5, mỗi khớp một servo): yaw cổ tay sau gập, lift khoá không đo, bánh xe cuối', () => {
    const rows = servoRows(desc);
    expect(rows).toHaveLength(18);
    expect(rows.filter((r) => r.kind === 'pair')).toEqual([]);
    const i = rows.findIndex((r) => r.servo === 'left_wrist_flex');
    expect(rows[i + 1]).toMatchObject({ servo: 'left_wrist_yaw', kind: 'joint', motorId: 21 });
    expect(rows.find((r) => r.servo === 'lift')).toMatchObject({ locked: true, measured: false });
    expect(rows.slice(-3).map((r) => r.kind)).toEqual(['aux', 'aux', 'aux']);
    expect(servoNames(desc)).toContain('wheel_2');
    expect(isDeviceFormat(desc)).toBe(true);
    expect(
      isDeviceFormat({
        ...desc,
        capabilities: {
          torqueControl: true,
          autoCalibrate: false,
          backdrivable: true,
          buses: ['main'],
          hotIoTimeoutMs: 10,
        },
      }),
    ).toBe(false);
  });
});

describe('ba bảng ghép M1', () => {
  it('một phần, không bao giờ có lift; đối xứng đảo pan và wrist_roll tay phải', () => {
    for (const k of M1_TELEOP_MODES) {
      const m = M1_MAPS[k];
      expect(m.followerType).toBe('faibot_m1');
      expect(m.rules.some((r) => r.follower === 'lift')).toBe(false);
    }
    expect(M1_MAPS.left.rules.every((r) => r.follower.startsWith('left_'))).toBe(true);
    expect(M1_MAPS.right.rules.every((r) => r.follower.startsWith('right_'))).toBe(true);
    expect(M1_MAPS.mirror.rules).toHaveLength(12);
    const neg = M1_MAPS.mirror.rules.filter((r) => r.scale < 0).map((r) => r.follower);
    expect(neg).toEqual(['right_pan', 'right_wrist_roll']);
  });
});

describe('việc khoá với M1', () => {
  it('Ghi mở cho M1 (lane m1-record); Chạy khoá có lý do; SO-101 không khoá', () => {
    expect(lockedFeature('faibot_m1', 'record')).toBeNull();
    expect(lockedFeature('faibot_m1', 'run')).toMatch(/policy/);
    expect(lockedFeature('so101_follower', 'run')).toBeNull();
    expect(lockedFeature(undefined, 'record')).toBeNull();
  });
});

describe('tư thế cảnh M1', () => {
  it('độ → rad, kẹp giữ %, lift % → m', () => {
    const q = m1ScenePose({ 'left_pan.pos': 90, 'left_gripper.pos': 40, 'lift.pos': 50, x: 1 });
    expect(q['left_pan']).toBeCloseTo(Math.PI / 2, 12);
    expect(q['left_gripper']).toBe(40);
    expect(q['lift']).toBeCloseTo(0.25, 12);
    expect(Object.keys(q)).toHaveLength(3);
  });
});
