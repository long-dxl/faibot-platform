// SPDX-License-Identifier: Apache-2.0
// Biên của từng khớp theo đơn vị LeRobot, suy từ `[range_min, range_max]` của calibration.
import type { JointSpec, LeRobotCalibration, Normalizer } from '@faibotic/contracts';
import { JOINT_KEY_SUFFIXES } from '@faibotic/contracts';

/** Biên một khớp (đơn vị LeRobot), `min ≤ max`. */
export interface JointBounds {
  readonly min: number;
  readonly max: number;
}

/** Biên theo khoá đầy đủ của khớp (`JointSpec.key`, vắng là `<motor>.pos`). */
export type BoundsMap = Readonly<Record<string, JointBounds>>;

/** Khoá mặc định của một khớp vị trí khi plugin không khai `JointSpec.key`: `<motor>.pos`. */
export function posKey(motor: string): string {
  return motor.endsWith('.pos') ? motor : `${motor}.pos`;
}

/**
 * Tên khớp từ khoá đầy đủ: bỏ một hậu tố trong `JOINT_KEY_SUFFIXES` (`.pos`, `.vel`, `.height_mm`); tên trần giữ
 * nguyên. Đúng vì C4 buộc `JointSpec.key` luôn là `<name>` cộng một hậu tố đó.
 */
export function motorOf(key: string): string {
  for (const x of JOINT_KEY_SUFFIXES) if (key.endsWith(x)) return key.slice(0, -x.length);
  return key;
}

/** Khoá đầy đủ của một khớp: `JointSpec.key`, vắng là `<name>.pos`. */
export function keyOfJoint(j: Pick<JointSpec, 'name' | 'key'>): string {
  return j.key ?? posKey(j.name);
}

/**
 * Biên đơn vị LeRobot của mỗi motor (tên trần: khoá `<motor>.pos`; `JointSpec`: khoá đầy đủ), sao cho `toRaw(v)` của mọi `v` trong biên nằm trong
 * `[range_min, range_max]`. `toRaw` cắt về phía 0 như `int()` của Python, nên đầu thấp lấy
 * `range_min + 0.5` thô: số thực quy đổi ngược có thể ra `range_min − ε` rồi bị cắt thành `range_min − 1`.
 * Đầu cao cắt xuống nên không vượt. Đổi lại, đầu thấp hụt tối đa nửa bước thô (≈ 0,044° với STS3215).
 */
export function boundsFromCalibration(
  calibration: LeRobotCalibration,
  motors: readonly (string | Pick<JointSpec, 'name' | 'key'>)[],
  normalizer: Normalizer,
): BoundsMap {
  const out: Record<string, JointBounds> = {};
  for (const x of motors) {
    const m = typeof x === 'string' ? x : x.name;
    const key = typeof x === 'string' ? posKey(x) : keyOfJoint(x);
    const c = calibration[m];
    if (!c) throw new RangeError(`không có calibration cho motor ${m}`);
    const a = normalizer.toUser(m, c.range_min + 0.5);
    const b = normalizer.toUser(m, c.range_max);
    out[key] = { min: Math.min(a, b), max: Math.max(a, b) };
  }
  return out;
}
