// SPDX-License-Identifier: Apache-2.0
// Quy đổi thô ↔ đơn vị LeRobot, làm giống hệt `MotorsBus._normalize` và `_unnormalize`
// (lerobot v0.6.1 `src/lerobot/motors/motors_bus.py`), kể cả thứ tự phép tính số thực.
// Chủ ý giữ hai điểm "thiếu" của bản gốc: nhánh độ không kẹp biên, không đảo dấu theo drive_mode.
import type { LeRobotCalibration, MotorNormSpec, Normalizer } from '@faibotic/contracts';
import { FEETECH_APPLY_DRIVE_MODE, FEETECH_MODEL_RESOLUTION } from './tables.ts';

/** Tham số tạo bộ quy đổi. */
export interface NormalizerOptions {
  /** Calibration theo tên motor, như file JSON LeRobot. */
  readonly calibration: LeRobotCalibration;
  /** Thông tin motor theo tên: id, model, chế độ quy đổi. */
  readonly motors: Readonly<Record<string, MotorNormSpec>>;
  /** Bảng độ phân giải; mặc định bảng Feetech. */
  readonly resolution?: Readonly<Record<string, number>>;
  /** `apply_drive_mode` của bus; Feetech là `true`. */
  readonly applyDriveMode?: boolean;
}

/** Python `int(x)` với số thực: cắt về phía 0, lỗi khi không hữu hạn. */
function pyInt(x: number): number {
  if (!Number.isFinite(x)) throw new RangeError(`cannot convert ${String(x)} to integer`);
  return Math.trunc(x);
}

interface Resolved {
  readonly min: number;
  readonly max: number;
  readonly driveMode: boolean;
  readonly maxRes: number;
  readonly norm: MotorNormSpec['norm'];
}

/** Tạo bộ quy đổi cho một bus theo đúng LeRobot 0.6.1. */
export function createNormalizer(opts: NormalizerOptions): Normalizer {
  const resolution = opts.resolution ?? FEETECH_MODEL_RESOLUTION;
  const apply = opts.applyDriveMode ?? FEETECH_APPLY_DRIVE_MODE;

  const resolve = (motor: string): Resolved => {
    const cal = opts.calibration[motor];
    const spec = opts.motors[motor];
    if (cal === undefined || spec === undefined) throw new RangeError(`unknown motor '${motor}'`);
    const res = resolution[spec.model];
    if (res === undefined) throw new RangeError(`unknown model '${spec.model}'`);
    const min = cal.range_min;
    const max = cal.range_max;
    if (max === min) {
      throw new RangeError(`Invalid calibration for motor '${motor}': min and max are equal.`);
    }
    // Python: `drive_mode = self.apply_drive_mode and calibration.drive_mode`, dùng theo truthiness.
    return { min, max, driveMode: apply && cal.drive_mode !== 0, maxRes: res - 1, norm: spec.norm };
  };

  return {
    toUser(motor, raw) {
      const { min, max, driveMode, maxRes, norm } = resolve(motor);
      // Servo chỉ trả số nguyên; không để NaN/Infinity lọt qua Math.min/max vào dataset.
      if (!Number.isFinite(raw)) throw new RangeError(`raw value ${String(raw)} is not finite`);
      const bounded = Math.min(max, Math.max(min, raw));
      switch (norm) {
        case 'range_m100_100': {
          const v = ((bounded - min) / (max - min)) * 200 - 100;
          return driveMode ? -v : v;
        }
        case 'range_0_100': {
          const v = ((bounded - min) / (max - min)) * 100;
          return driveMode ? 100 - v : v;
        }
        case 'degrees': {
          const mid = (min + max) / 2;
          return ((raw - mid) * 360) / maxRes;
        }
      }
    },
    toRaw(motor, value) {
      const { min, max, driveMode, maxRes, norm } = resolve(motor);
      switch (norm) {
        case 'range_m100_100': {
          const v = driveMode ? -value : value;
          const bounded = Math.min(100, Math.max(-100, v));
          return pyInt(((bounded + 100) / 200) * (max - min) + min);
        }
        case 'range_0_100': {
          const v = driveMode ? 100 - value : value;
          const bounded = Math.min(100, Math.max(0, v));
          return pyInt((bounded / 100) * (max - min) + min);
        }
        case 'degrees': {
          const mid = (min + max) / 2;
          return pyInt((value * maxRes) / 360 + mid);
        }
      }
    },
  };
}
