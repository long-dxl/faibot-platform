// SPDX-License-Identifier: Apache-2.0
// Ca thử quy đổi dùng chung cho test đơn vị và cho file trao đổi với pytest (tools/compat).
import type { LeRobotCalibration, MotorNormSpec } from '@faibotic/contracts';

/** Bốn motor mẫu phủ đủ ba chế độ và cả hai giá trị drive_mode. */
export const MOTORS: Readonly<Record<string, MotorNormSpec>> = {
  shoulder_pan: { id: 1, model: 'sts3215', norm: 'degrees' },
  wrist_roll: { id: 5, model: 'sts3215', norm: 'degrees' },
  elbow_flex: { id: 3, model: 'sts3215', norm: 'range_m100_100' },
  gripper: { id: 6, model: 'sts3215', norm: 'range_0_100' },
};

/** Calibration mẫu; tổng min+max lẻ ở vài motor để `mid` có phần lẻ .5. */
export const CALIBRATION: LeRobotCalibration = {
  shoulder_pan: { id: 1, drive_mode: 0, homing_offset: -1470, range_min: 757, range_max: 3292 },
  wrist_roll: { id: 5, drive_mode: 1, homing_offset: 1234, range_min: 120, range_max: 3990 },
  elbow_flex: { id: 3, drive_mode: 1, homing_offset: -15, range_min: 901, range_max: 3070 },
  gripper: { id: 6, drive_mode: 0, homing_offset: 1001, range_min: 1987, range_max: 3401 },
};

/** Một ca: phép tính, motor, đầu vào; `output` do bên sinh ghi. */
export interface NormalizeCase {
  readonly op: 'normalize' | 'unnormalize';
  readonly motor: string;
  readonly input: number;
  output: number;
}

/** Sinh số giả ngẫu nhiên tất định (LCG 32 bit), để hai lần chạy cho cùng ca. */
export function lcg(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

/** 100 giá trị thô rải đều 0..4095 (gồm cả ngoài [range_min, range_max]). */
export function rawGrid(n = 100): number[] {
  return Array.from({ length: n }, (_, k) => Math.round((k * 4095) / (n - 1)));
}

/** 100 giá trị đơn vị người dùng, gồm cả ngoài biên, theo chế độ của motor. */
export function userValues(norm: MotorNormSpec['norm'], seed: number, n = 100): number[] {
  const rnd = lcg(seed);
  const [lo, hi] =
    norm === 'degrees' ? [-200, 200] : norm === 'range_0_100' ? [-20, 120] : [-120, 120];
  return Array.from({ length: n }, () => lo + rnd() * (hi - lo));
}
