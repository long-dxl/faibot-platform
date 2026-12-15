// SPDX-License-Identifier: Apache-2.0
// T1.4: file calibration JSON và lệnh ghi `write_calibration`, đối chiếu fixture do LeRobot 0.6.1 sinh
// (tools/compat/fixtures/calibration_v0_6_1.json; sinh lại bằng tools/compat/gen-fixtures.sh).
import { describe, expect, it } from 'vitest';
import fixture from '../../../tools/compat/fixtures/calibration_v0_6_1.json';
import type { LeRobotCalibration } from '@faibotic/contracts';
import { v0_6_1 } from '../src/index.ts';

const ids = Object.fromEntries(Object.entries(fixture.motors).map(([n, m]) => [n, m.id]));

describe('T1.4 calibration JSON và write_calibration (LeRobot 0.6.1)', () => {
  it('fixture đúng định dạng và có đủ ca', () => {
    expect(fixture.format).toBe('faibotic-compat/calibration@1');
    expect(fixture.lerobot_version).toBe('0.6.1');
    expect(fixture.cases.length).toBeGreaterThanOrEqual(2);
  });

  it.each(fixture.cases.map((c, i) => [i, c] as const))(
    'ca %i: đọc file Python, ghi lại trùng từng byte, lệnh ghi servo trùng',
    (_i, c) => {
      const cal = v0_6_1.parseCalibrationJson(c.text);
      expect(cal).toStrictEqual(c.calibration);
      expect(Object.keys(cal)).toStrictEqual(Object.keys(c.calibration));
      expect(v0_6_1.formatCalibrationJson(cal)).toBe(c.text);
      expect(v0_6_1.writeCalibrationPlan(cal, ids)).toStrictEqual(c.writes);
    },
  );

  it('thứ tự trường khi ghi theo dataclass, không theo đối tượng vào', () => {
    const cal: LeRobotCalibration = {
      m: { range_max: 2, range_min: 1, homing_offset: -3, drive_mode: 0, id: 7 },
    };
    expect(v0_6_1.formatCalibrationJson(cal)).toBe(
      '{\n    "m": {\n        "id": 7,\n        "drive_mode": 0,\n        "homing_offset": -3,\n        "range_min": 1,\n        "range_max": 2\n    }\n}',
    );
  });

  it('từ chối file sai: JSON hỏng, thiếu trường, thừa trường, số thực', () => {
    const ok = { id: 1, drive_mode: 0, homing_offset: 0, range_min: 0, range_max: 4095 };
    const bad = [
      '{',
      '[]',
      JSON.stringify({ m: 1 }),
      JSON.stringify({ m: { ...ok, id: undefined } }),
      JSON.stringify({ m: { ...ok, extra: 1 } }),
      JSON.stringify({ m: { ...ok, range_min: 1.5 } }),
      JSON.stringify({ m: { ...ok, range_min: '1' } }),
    ];
    for (const text of bad) {
      expect(() => v0_6_1.parseCalibrationJson(text)).toThrow(v0_6_1.CalibrationFormatError);
    }
  });

  it('Homing_Offset ngoài ±2047 bị từ chối như encode_sign_magnitude', () => {
    expect(v0_6_1.encodeSignMagnitude(-2047, 11)).toBe(4095);
    expect(v0_6_1.encodeSignMagnitude(2047, 11)).toBe(2047);
    expect(() => v0_6_1.encodeSignMagnitude(2048, 11)).toThrow(/exceeds 2047/);
    const cal: LeRobotCalibration = {
      m: { id: 1, drive_mode: 0, homing_offset: -2048, range_min: 0, range_max: 1 },
    };
    expect(() => v0_6_1.writeCalibrationPlan(cal, { m: 1 })).toThrow(RangeError);
    expect(() => v0_6_1.writeCalibrationPlan(cal, {})).toThrow(/unknown motor/);
  });

  it('protocol 1 không ghi Homing_Offset', () => {
    const cal = v0_6_1.parseCalibrationJson(fixture.cases[0]?.text ?? '');
    const plan = v0_6_1.writeCalibrationPlan(cal, ids, 1);
    expect(plan.some((w) => w.data_name === 'Homing_Offset')).toBe(false);
  });

  it('đường dẫn file như LeRobot 0.6.1', () => {
    expect(v0_6_1.calibrationRelativePath('follower', 'arm1')).toBe('robots/so_follower/arm1.json');
    expect(v0_6_1.calibrationRelativePath('leader', 'arm1')).toBe(
      'teleoperators/so_leader/arm1.json',
    );
    expect(() => v0_6_1.calibrationRelativePath('leader', '../x')).toThrow(RangeError);
  });
});
