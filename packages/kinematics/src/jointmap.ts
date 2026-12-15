// SPDX-License-Identifier: Apache-2.0
// Ánh xạ khớp của mô hình SO-101 (radian) ↔ đơn vị LeRobot 0.6.1 của `so_follower` với `use_degrees=True`:
// năm khớp thân tính bằng độ, gripper tính bằng 0–100.
// Quy ước giống môi trường mô phỏng chính thức `lerobot/so101-tabletop-mujoco` (`env.py`, semantics
// "so101-joint-degrees-v1"): độ = rad2deg(q), không đảo dấu, không lệch gốc; gripper tuyến tính trên
// `ctrlrange` của actuator. Dấu và độ lệch gốc trên kit thật là (ước lượng, chưa đo) cho tới khi đo (T7.4, T7.5);
// mọi chỉnh sửa chỉ làm trong bảng `so101JointMap` dưới đây.
import { JOINTS } from './fk.ts';

/** Tên motor của LeRobot theo thứ tự khớp trong mô hình (so_follower.py v0.6.1, ID 1–6). */
export const SO101_MOTORS = [
  'shoulder_pan',
  'shoulder_lift',
  'elbow_flex',
  'wrist_flex',
  'wrist_roll',
  'gripper',
] as const;

/** Tên một motor SO-101. */
export type So101Motor = (typeof SO101_MOTORS)[number];

/** Tên đặc trưng LeRobot của một motor, ví dụ `shoulder_pan.pos`. */
export type So101Feature = `${So101Motor}.pos`;

/** Một dòng của bảng ánh xạ. */
export interface JointMapEntry {
  /** Chỉ số khớp trong mô hình (thứ tự `JOINTS`). */
  readonly index: number;
  /** ID servo trên bus. */
  readonly motorId: number;
  /** Đơn vị phía LeRobot. */
  readonly unit: 'degrees' | 'range_0_100';
  /** +1 hoặc −1: chiều khớp của mô hình so với chiều đọc của LeRobot. (ước lượng, chưa đo) */
  readonly sign: 1 | -1;
  /** Độ lệch gốc (độ), cộng sau khi đổi radian sang độ. (ước lượng, chưa đo) */
  readonly offsetDeg: number;
  /** Với `range_0_100`: góc (radian) ứng với 0 và 100. */
  readonly range?: { readonly lo: number; readonly hi: number };
}

/**
 * `ctrlrange` của actuator gripper trong `model-src/so101.xml` (dòng `<position ... name="gripper">`).
 * `env.py` của LeRobot dùng `actuator_ctrlrange`, không dùng `range` của khớp (khác nhau dưới 1e-5 rad).
 */
export const GRIPPER_CTRL_RANGE = { lo: -0.17453, hi: 1.74533 } as const;

/** Bảng hằng duy nhất cho ánh xạ khớp SO-101 ↔ LeRobot. */
export const so101JointMap: Readonly<Record<So101Motor, JointMapEntry>> = {
  shoulder_pan: { index: 0, motorId: 1, unit: 'degrees', sign: 1, offsetDeg: 0 },
  shoulder_lift: { index: 1, motorId: 2, unit: 'degrees', sign: 1, offsetDeg: 0 },
  elbow_flex: { index: 2, motorId: 3, unit: 'degrees', sign: 1, offsetDeg: 0 },
  wrist_flex: { index: 3, motorId: 4, unit: 'degrees', sign: 1, offsetDeg: 0 },
  wrist_roll: { index: 4, motorId: 5, unit: 'degrees', sign: 1, offsetDeg: 0 },
  gripper: {
    index: 5,
    motorId: 6,
    unit: 'range_0_100',
    sign: 1,
    offsetDeg: 0,
    range: GRIPPER_CTRL_RANGE,
  },
};

const RAD2DEG = 180 / Math.PI;

function entryAt(index: number): JointMapEntry {
  const motor = SO101_MOTORS[index];
  if (motor === undefined) throw new RangeError(`không có khớp ${index}`);
  return so101JointMap[motor];
}

/** Đổi góc một khớp (radian của mô hình) sang đơn vị LeRobot. Không kẹp biên (việc của lớp an toàn). */
export function jointToLeRobot(index: number, rad: number): number {
  const e = entryAt(index);
  if (e.unit === 'range_0_100' && e.range) {
    const pct = ((rad - e.range.lo) / (e.range.hi - e.range.lo)) * 100;
    return e.sign === 1 ? pct : 100 - pct;
  }
  return e.sign * rad * RAD2DEG + e.offsetDeg;
}

/** Đổi giá trị LeRobot của một khớp về radian của mô hình. Không kẹp biên. */
export function jointFromLeRobot(index: number, value: number): number {
  const e = entryAt(index);
  if (e.unit === 'range_0_100' && e.range) {
    const pct = e.sign === 1 ? value : 100 - value;
    return e.range.lo + (pct / 100) * (e.range.hi - e.range.lo);
  }
  return (e.sign * (value - e.offsetDeg)) / RAD2DEG;
}

/** Đổi cả vector 6 khớp (radian) sang đơn vị LeRobot, theo thứ tự `SO101_MOTORS`. */
export function toLeRobot(q: ArrayLike<number>): number[] {
  return SO101_MOTORS.map((_, i) => jointToLeRobot(i, q[i] ?? Number.NaN));
}

/** Đổi vector 6 giá trị LeRobot về radian của mô hình. */
export function fromLeRobot(v: ArrayLike<number>): number[] {
  return SO101_MOTORS.map((_, i) => jointFromLeRobot(i, v[i] ?? Number.NaN));
}

/** Vector 6 khớp (radian) → bản ghi `<motor>.pos` như `observation.state`/`action` của LeRobot. */
export function toLeRobotFeatures(q: ArrayLike<number>): Record<So101Feature, number> {
  const v = toLeRobot(q);
  const out = {} as Record<So101Feature, number>;
  SO101_MOTORS.forEach((m, i) => {
    out[`${m}.pos`] = v[i] ?? Number.NaN;
  });
  return out;
}

/** Bản ghi `<motor>.pos` của LeRobot → vector 6 khớp (radian). Thiếu khoá thì ném lỗi. */
export function fromLeRobotFeatures(f: Readonly<Record<string, number>>): number[] {
  return SO101_MOTORS.map((m, i) => {
    const v = f[`${m}.pos`];
    if (v === undefined) throw new RangeError(`thiếu ${m}.pos`);
    return jointFromLeRobot(i, v);
  });
}

/** Kiểm thứ tự khớp của mô hình trùng `SO101_MOTORS` (gọi trong test). */
export const modelJointNames = (): string[] => JOINTS.map((j) => j.name);
