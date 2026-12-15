// SPDX-License-Identifier: Apache-2.0
// Quy đổi v0.6.1: tính chất cơ bản và đối chiếu với fixture do LeRobot Python sinh
// (tools/compat/fixtures/normalize_v0_6_1.json, sinh lại bằng tools/compat).
import { describe, expect, it } from 'vitest';
import fixture from '../../../tools/compat/fixtures/normalize_v0_6_1.json';
import type { LeRobotCalibration, MotorNormSpec } from '@faibotic/contracts';
import { v0_6_1 } from '../src/index.ts';
import { CALIBRATION, MOTORS } from './cases.ts';

const n = v0_6_1.createNormalizer({ calibration: CALIBRATION, motors: MOTORS });

describe('v0_6_1 normalizer', () => {
  it('nhánh độ: (raw - mid) * 360 / 4095, không kẹp biên', () => {
    // shoulder_pan: mid = (757 + 3292) / 2 = 2024.5
    expect(n.toUser('shoulder_pan', 2024.5)).toBe(0);
    expect(n.toUser('shoulder_pan', 0)).toBe((-2024.5 * 360) / 4095);
    expect(n.toUser('shoulder_pan', 4095)).toBeGreaterThan(n.toUser('shoulder_pan', 3292));
  });

  it('nhánh độ: không đảo dấu theo drive_mode', () => {
    // wrist_roll có drive_mode = 1 nhưng chiều vẫn như drive_mode = 0
    expect(n.toUser('wrist_roll', 3000)).toBeGreaterThan(n.toUser('wrist_roll', 1000));
  });

  it('nhánh RANGE: kẹp biên và đảo dấu theo drive_mode', () => {
    expect(n.toUser('elbow_flex', 0)).toBe(100); // dưới range_min, drive_mode 1 → -(-100)
    expect(n.toUser('elbow_flex', 9999)).toBe(-100);
    expect(n.toUser('gripper', 0)).toBe(0);
    expect(n.toUser('gripper', 9999)).toBe(100);
    expect(n.toRaw('gripper', 250)).toBe(3401);
  });

  it('toRaw cắt về phía 0 như int() của Python', () => {
    // (-1 * 4095 / 360) + 2024.5 = 2013.125 → 2013
    expect(n.toRaw('shoulder_pan', -1)).toBe(2013);
    expect(() => n.toRaw('shoulder_pan', Number.NaN)).toThrow(RangeError);
  });

  it('toUser ném RangeError khi đầu vào không hữu hạn, mọi chế độ', () => {
    for (const motor of ['shoulder_pan', 'elbow_flex', 'gripper']) {
      for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
        expect(() => n.toUser(motor, bad)).toThrow(RangeError);
      }
    }
    // toRaw nhánh độ: int() của Python ném lỗi; nhánh RANGE kẹp ±Infinity về biên như Python.
    expect(() => n.toRaw('shoulder_pan', Number.POSITIVE_INFINITY)).toThrow(RangeError);
    expect(n.toRaw('gripper', Number.POSITIVE_INFINITY)).toBe(3401);
  });

  it('lỗi khi range_min == range_max hoặc motor lạ', () => {
    const cal: LeRobotCalibration = {
      m: { id: 1, drive_mode: 0, homing_offset: 0, range_min: 5, range_max: 5 },
    };
    const motors: Record<string, MotorNormSpec> = {
      m: { id: 1, model: 'sts3215', norm: 'degrees' },
    };
    const bad = v0_6_1.createNormalizer({ calibration: cal, motors });
    expect(() => bad.toUser('m', 1)).toThrow(/min and max are equal/);
    expect(() => n.toUser('nope', 1)).toThrow(RangeError);
  });

  it('khớp từng bit fixture do LeRobot 0.6.1 sinh', () => {
    expect(fixture.lerobot_version).toBe('0.6.1');
    const fromPy = v0_6_1.createNormalizer({
      calibration: fixture.calibration,
      motors: fixture.motors as Record<string, MotorNormSpec>,
    });
    let mismatches = 0;
    for (const c of fixture.cases) {
      const got =
        c.op === 'normalize' ? fromPy.toUser(c.motor, c.input) : fromPy.toRaw(c.motor, c.input);
      if (got !== c.output) mismatches += 1;
    }
    expect(fixture.cases.length).toBeGreaterThanOrEqual(800);
    expect(mismatches).toBe(0);
  });
});
