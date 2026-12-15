// SPDX-License-Identifier: Apache-2.0
// "File" calibration của từng tay trên máy này (PLAN 3.6 điểm 2): bản JSON đúng định dạng LeRobot, lưu ở
// localStorage theo đường dẫn LeRobot của tay (`robots/so101_follower/<id>.json`). Trạng thái cuối sau mỗi
// lần calibrate, nạp file hay đồng ý dùng bản trên servo luôn là file trùng servo.
import type { ArmRole, LeRobotCalibration } from '@faibotic/contracts';
import { parseCalibration, serializeCalibration } from './file.ts';

/** Phần `Storage` cần dùng; test truyền bản trong bộ nhớ. */
export type KeyValue = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

const PREFIX = 'faibotic.calibration/';

/**
 * Thư mục LeRobot của loại tay: leader là `teleoperators/<loại>`, follower là `robots/<loại>`. Vắng loại: SO-101 theo
 * vai (như trước).
 */
export function calibrationDir(role: ArmRole, type?: string): string {
  if (role === 'leader') return `teleoperators/${type ?? 'so101_leader'}`;
  return `robots/${type ?? 'so101_follower'}`;
}

export function storeKey(role: ArmRole, id: string, type?: string): string {
  return `${PREFIX}${calibrationDir(role, type)}/${id}.json`;
}

/** Loại tay và danh sách mục của file khi khác SO-101 (ví dụ Faibot M1 bản gọn: servo theo cấu hình của plugin). */
export interface CalibrationSpec {
  /** Thư mục LeRobot `robots/<type>` của file. */
  readonly type: string;
  readonly motors: readonly string[];
  /**
   * Ghi chỉ thay các mục `motors`, giữ mục khác đã có trong file (trạm bàn của M1 bản gọn ghi phần tay vào chung
   * file với robot di động, không xoá mục bánh).
   */
  readonly keepOthers?: boolean;
}

function defaultStorage(): KeyValue | null {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

export class CalibrationStore {
  constructor(
    private readonly motors: readonly string[],
    private readonly kv: KeyValue | null = defaultStorage(),
  ) {}

  /** File của tay; `null` khi chưa có hoặc file hỏng (file hỏng bị bỏ, coi như chưa có). */
  get(role: ArmRole, id: string, spec?: CalibrationSpec): LeRobotCalibration | null {
    const text = this.kv?.getItem(storeKey(role, id, spec?.type));
    if (!text) return null;
    try {
      return parseCalibration(text, spec?.motors ?? this.motors);
    } catch {
      return null;
    }
  }

  set(role: ArmRole, id: string, cal: LeRobotCalibration, spec?: CalibrationSpec): void {
    const key = storeKey(role, id, spec?.type);
    let out: LeRobotCalibration = cal;
    if (spec?.keepOthers) {
      const old = this.kv?.getItem(key);
      let prev: unknown;
      try {
        prev = old ? JSON.parse(old) : null;
      } catch {
        prev = null; // file hỏng: ghi mới
      }
      if (typeof prev === 'object' && prev !== null && !Array.isArray(prev)) {
        // giữ thứ tự khoá của file cũ, thay mục trùng tên, thêm mục mới ở cuối
        out = { ...(prev as LeRobotCalibration), ...cal };
      }
    }
    this.kv?.setItem(key, serializeCalibration(out));
  }

  remove(role: ArmRole, id: string, spec?: CalibrationSpec): void {
    this.kv?.removeItem(storeKey(role, id, spec?.type));
  }
}

/**
 * File trùng servo như `is_calibrated` của LeRobot 0.6.1: so `homing_offset`, `range_min`, `range_max` của
 * mọi motor trong file (không so `id`, `drive_mode`).
 */
export function sameAsServo(file: LeRobotCalibration, servo: LeRobotCalibration): boolean {
  return Object.entries(file).every(([m, f]) => {
    const s = servo[m];
    return (
      s !== undefined &&
      s.homing_offset === f.homing_offset &&
      s.range_min === f.range_min &&
      s.range_max === f.range_max
    );
  });
}

/** Servo còn giá trị xuất xưởng (offset 0, giới hạn 0–4095 ở mọi motor) hoặc có khớp min ≥ max. */
export function servoUncalibrated(servo: LeRobotCalibration): boolean {
  const all = Object.values(servo);
  if (all.length === 0) return true;
  const factory = all.every(
    (c) => c.homing_offset === 0 && c.range_min === 0 && c.range_max === 4095,
  );
  return factory || all.some((c) => c.range_min >= c.range_max);
}

/** Việc cần hỏi người dùng sau khi kết nối một tay. */
export type ConnectCalibration =
  | { readonly kind: 'ok'; readonly use: LeRobotCalibration }
  | {
      readonly kind: 'mismatch';
      readonly file: LeRobotCalibration;
      readonly servo: LeRobotCalibration;
    }
  | { readonly kind: 'servo_only'; readonly servo: LeRobotCalibration }
  | { readonly kind: 'none' };

/** Bảng quyết định lúc kết nối (PLAN 3.6 điểm 2), tách khỏi giao diện để test. */
export function decideOnConnect(
  file: LeRobotCalibration | null,
  servo: LeRobotCalibration,
): ConnectCalibration {
  if (file)
    return sameAsServo(file, servo) ? { kind: 'ok', use: file } : { kind: 'mismatch', file, servo };
  return servoUncalibrated(servo) ? { kind: 'none' } : { kind: 'servo_only', servo };
}
