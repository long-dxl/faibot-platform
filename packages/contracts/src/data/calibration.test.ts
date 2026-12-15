// SPDX-License-Identifier: Apache-2.0
// T0.5 (phần data, C3): lớp giả cài đủ `Normalizer` thì biên dịch được; thiếu thì tsc báo lỗi.
// Các dòng @ts-expect-error được `pnpm typecheck` kiểm.
import { describe, expect, expectTypeOf, it } from 'vitest';
import {
  LEROBOT_COMPAT_VERSION,
  NORM_MODES,
  type LeRobotCalibration,
  type MotorCalibration,
  type MotorNormSpec,
  type NormMode,
  type Normalizer,
} from './calibration.ts';

class FakeNormalizer implements Normalizer {
  toUser(_motor: string, raw: number): number {
    return raw;
  }
  toRaw(_motor: string, value: number): number {
    return value;
  }
}

// @ts-expect-error thiếu toRaw()
class MissingToRaw implements Normalizer {
  toUser(_motor: string, raw: number): number {
    return raw;
  }
}

describe('contracts C3 calibration', () => {
  it('lớp giả cài đủ Normalizer', () => {
    const n: Normalizer = new FakeNormalizer();
    expect(n.toRaw('gripper', n.toUser('gripper', 2048))).toBe(2048);
    expect(new MissingToRaw().toUser('x', 1)).toBe(1);
  });

  it('NormMode trùng MotorNormMode của LeRobot 0.6.1', () => {
    expect(LEROBOT_COMPAT_VERSION).toBe('0.6.1');
    expect([...NORM_MODES].sort()).toEqual(['degrees', 'range_0_100', 'range_m100_100']);
    expectTypeOf<NormMode>().toEqualTypeOf<'degrees' | 'range_m100_100' | 'range_0_100'>();
    // @ts-expect-error chế độ không có trong LeRobot
    const bad: NormMode = 'radians';
    expect(bad).toBe('radians');
  });

  it('LeRobotCalibration nhận đúng JSON LeRobot ghi (snake_case)', () => {
    const json = {
      shoulder_pan: { id: 1, drive_mode: 0, homing_offset: -1470, range_min: 758, range_max: 3292 },
    };
    const cal: LeRobotCalibration = json;
    expectTypeOf(cal['shoulder_pan']).toEqualTypeOf<MotorCalibration | undefined>();
    // @ts-expect-error thiếu range_max
    const partial: MotorCalibration = { id: 1, drive_mode: 0, homing_offset: 0, range_min: 0 };
    expect(partial.id).toBe(1);
    const spec: MotorNormSpec = { id: 1, model: 'sts3215', norm: 'degrees' };
    expect(spec.norm).toBe('degrees');
  });
});
