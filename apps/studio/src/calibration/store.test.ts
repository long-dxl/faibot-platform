// SPDX-License-Identifier: Apache-2.0
// PLAN 3.6 điểm 2: bảng ba trường hợp lúc kết nối (trùng, lệch, không file) theo `is_calibrated` của LeRobot.
import type { LeRobotCalibration } from '@faibotic/contracts';
import { describe, expect, it } from 'vitest';
import { MOTORS } from '../runtime/motors.ts';
import {
  CalibrationStore,
  decideOnConnect,
  sameAsServo,
  servoUncalibrated,
  storeKey,
} from './store.ts';

const cal = (homing: number, drive = 0): LeRobotCalibration =>
  Object.fromEntries(
    MOTORS.map((m, i) => [
      m,
      { id: i + 1, drive_mode: drive, homing_offset: homing + i, range_min: 800, range_max: 3200 },
    ]),
  );
const factory: LeRobotCalibration = Object.fromEntries(
  MOTORS.map((m, i) => [
    m,
    { id: i + 1, drive_mode: 0, homing_offset: 0, range_min: 0, range_max: 4095 },
  ]),
);

function memory() {
  const m = new Map<string, string>();
  return {
    getItem: (k: string) => m.get(k) ?? null,
    setItem: (k: string, v: string) => void m.set(k, v),
    removeItem: (k: string) => void m.delete(k),
    m,
  };
}

describe('calibration lúc kết nối', () => {
  it('trùng: dùng file; so như is_calibrated, không so id và drive_mode', () => {
    expect(sameAsServo(cal(10), cal(10, 1))).toBe(true);
    expect(decideOnConnect(cal(10), cal(10))).toEqual({ kind: 'ok', use: cal(10) });
  });

  it('lệch: hỏi ghi file xuống hay calibrate lại', () => {
    expect(decideOnConnect(cal(10), cal(11)).kind).toBe('mismatch');
  });

  it('không file, servo hợp lệ: hỏi dùng bản trên servo', () => {
    expect(decideOnConnect(null, cal(5))).toEqual({ kind: 'servo_only', servo: cal(5) });
  });

  it('không file, servo xuất xưởng: chưa calibrate, không hỏi', () => {
    expect(servoUncalibrated(factory)).toBe(true);
    expect(decideOnConnect(null, factory)).toEqual({ kind: 'none' });
  });

  it('kho lưu đúng định dạng LeRobot theo đường dẫn của tay; file hỏng coi như chưa có', () => {
    const kv = memory();
    const s = new CalibrationStore(MOTORS, kv);
    expect(s.get('follower', 'follower_a')).toBeNull();
    s.set('follower', 'follower_a', cal(3));
    expect(storeKey('follower', 'follower_a')).toBe(
      'faibotic.calibration/robots/so101_follower/follower_a.json',
    );
    expect(s.get('follower', 'follower_a')).toEqual(cal(3));
    expect(s.get('leader', 'follower_a')).toBeNull();
    kv.m.set(storeKey('leader', 'leader_a'), '{hỏng');
    expect(s.get('leader', 'leader_a')).toBeNull();
  });
});
