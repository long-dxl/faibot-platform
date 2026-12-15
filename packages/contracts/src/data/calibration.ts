// SPDX-License-Identifier: Apache-2.0
// C3. Calibration và quy đổi đơn vị theo LeRobot 0.6.1 (`lerobot/motors/motors_bus.py`).
// Tên trường giữ nguyên snake_case của LeRobot để JSON đọc/ghi qua lại không phải đổi tên.

/** Bản LeRobot mà các kiểu trong file này bám theo; đổi bản thì thêm adapter mới, không sửa kiểu cũ. */
export const LEROBOT_COMPAT_VERSION = '0.6.1';

/** Các chế độ quy đổi, giá trị trùng `MotorNormMode` của LeRobot. */
export const NORM_MODES = ['degrees', 'range_m100_100', 'range_0_100'] as const;

/** Chế độ quy đổi của một motor: độ, [-100, 100] hoặc [0, 100]. */
export type NormMode = (typeof NORM_MODES)[number];

/** Calibration của một motor, đúng dataclass `MotorCalibration` (mọi trường là số nguyên). */
export interface MotorCalibration {
  readonly id: number;
  readonly drive_mode: number;
  readonly homing_offset: number;
  readonly range_min: number;
  readonly range_max: number;
}

/** Calibration của một tay như file JSON LeRobot lưu; khoá là tên motor, ví dụ `shoulder_pan`. */
export type LeRobotCalibration = Readonly<Record<string, MotorCalibration>>;

/** Thông tin quy đổi của một motor; `model` là tên trong bảng độ phân giải của LeRobot, ví dụ `sts3215`. */
export interface MotorNormSpec {
  readonly id: number;
  readonly model: string;
  readonly norm: NormMode;
}

/**
 * Bộ quy đổi giữa giá trị thô của servo và đơn vị LeRobot, làm đúng như `_normalize`/`_unnormalize`.
 * Ném `RangeError` (đồng bộ) khi: motor không có trong calibration hoặc bảng motor; model không có
 * trong bảng độ phân giải; `range_min === range_max` (Python ném `ValueError`); `toUser` nhận giá trị
 * thô không hữu hạn (servo không trả NaN, ±Infinity); `toRaw` ra kết quả không hữu hạn (Python `int()`
 * ném lỗi; nhánh RANGE kẹp ±Infinity về biên nên không ném). Kết quả trả về luôn hữu hạn. Ngoài biên không phải lỗi: nhánh RANGE kẹp biên, nhánh độ giữ nguyên.
 */
export interface Normalizer {
  /** Thô → đơn vị LeRobot (độ, hoặc phần trăm theo `NormMode`); giống `_normalize`, kể cả chỗ không kẹp biên ở nhánh độ. */
  toUser(motor: string, raw: number): number;
  /** Đơn vị LeRobot → thô (số nguyên, cắt về phía 0 như `int()` của Python); giống `_unnormalize`. */
  toRaw(motor: string, value: number): number;
}

/**
 * Calibration theo định dạng riêng của thiết bị, không phải file LeRobot (ví dụ `'faibot-m1-calibration/1'`).
 * Quy đổi làm phía host, không ghi EEPROM. JSON thuần, qua được RPC và `structuredClone`.
 */
export interface DeviceCalibrationDoc {
  /** Tên và phiên bản định dạng, trùng `ArmCapabilities.calibrationFormat` của plugin. */
  readonly format: string;
  /** Loại tay, trùng `ArmPlugin.type`. */
  readonly robotType: string;
  /**
   * Theo tên servo SDK, mỗi servo một bảng số; khoá do định dạng quy định. `faibot-m1-calibration/1`: servo quay
   * `{zero, sign}`, kẹp `{closed, open}`, lift `{zero, countsPerM, offsetM}`.
   */
  readonly servos: Readonly<Record<string, Readonly<Record<string, number>>>>;
}
