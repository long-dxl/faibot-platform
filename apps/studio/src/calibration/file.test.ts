// SPDX-License-Identifier: Apache-2.0
// File calibration xuất ra trùng từng byte với `Robot._save_calibration` của LeRobot 0.6.1.
// golden.ts sinh bằng gen_golden.py với ~/lerobot-env (lerobot 0.6.1, draccus.dump indent=4), đủ 6 motor SO-101.
import { describe, expect, it } from 'vitest';
import {
  CalibrationFileError,
  lerobotCalibrationPath,
  parseCalibration,
  serializeCalibration,
} from './file.ts';
import { MOTORS } from '../runtime/motors.ts';
import { LEROBOT_0_6_1_GOLDEN } from './golden.ts';

const golden = LEROBOT_0_6_1_GOLDEN;

describe('file calibration LeRobot 0.6.1', () => {
  it('serialize trùng từng byte với draccus.dump của LeRobot', () => {
    const cal = {
      // Đảo thứ tự trường: hàm phải tự xếp lại như dataclass.
      shoulder_pan: { range_max: 3361, id: 1, drive_mode: 0, homing_offset: -52, range_min: 742 },
      shoulder_lift: { id: 2, drive_mode: 0, homing_offset: 1187, range_min: 822, range_max: 3201 },
      elbow_flex: { homing_offset: -1043, id: 3, drive_mode: 0, range_min: 866, range_max: 3095 },
      wrist_flex: { id: 4, drive_mode: 0, homing_offset: 1374, range_min: 889, range_max: 3219 },
      wrist_roll: { id: 5, range_min: 0, range_max: 4095, drive_mode: 0, homing_offset: -1508 },
      gripper: { id: 6, drive_mode: 0, homing_offset: -312, range_min: 2018, range_max: 3466 },
    };
    expect(serializeCalibration(cal)).toBe(golden);
  });

  it('đọc lại file LeRobot ra đúng dữ liệu', () => {
    const cal = parseCalibration(golden, MOTORS);
    expect(Object.keys(cal)).toEqual([...MOTORS]);
    expect(cal['gripper']).toEqual({
      id: 6,
      drive_mode: 0,
      homing_offset: -312,
      range_min: 2018,
      range_max: 3466,
    });
    expect(serializeCalibration(cal)).toBe(golden);
  });

  it('từ chối file thiếu khớp, sai kiểu, không phải JSON', () => {
    expect(() => parseCalibration(golden, [...MOTORS, 'elbow'])).toThrow(CalibrationFileError);
    expect(() => parseCalibration('{"gripper":{"id":"6"}}', ['gripper'])).toThrow(/id/);
    expect(() => parseCalibration('không phải json', ['gripper'])).toThrow(/JSON/);
    expect(() => parseCalibration('[]', [])).toThrow(CalibrationFileError);
  });

  it('đường dẫn mặc định như LeRobot', () => {
    expect(lerobotCalibrationPath('follower', 'follower_a')).toBe(
      '~/.cache/huggingface/lerobot/calibration/robots/so101_follower/follower_a.json',
    );
    expect(lerobotCalibrationPath('leader', 'leader_a')).toContain('teleoperators/so101_leader/');
  });
});
