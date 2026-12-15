// SPDX-License-Identifier: Apache-2.0
// File calibration JSON và các lệnh ghi xuống servo, làm đúng như LeRobot 0.6.1:
// - đọc/ghi file: `Robot._load_calibration`/`_save_calibration` (`draccus` kiểu json, `indent=4`);
// - ghi servo: `FeetechMotorsBus.write_calibration` → `write()` → `_encode_sign` → `_write`.
import type { LeRobotCalibration, MotorCalibration } from '@faibotic/contracts';
import {
  FEETECH_CALIBRATION_REGISTERS,
  FEETECH_ENCODING_SIGN_BIT,
  FEETECH_PROTOCOL_VERSION,
} from './tables.ts';

/** Thứ tự trường của dataclass `MotorCalibration`; `draccus.dump` ghi theo thứ tự này. */
export const MOTOR_CALIBRATION_FIELDS = [
  'id',
  'drive_mode',
  'homing_offset',
  'range_min',
  'range_max',
] as const satisfies readonly (keyof MotorCalibration)[];

/** Lỗi đọc file calibration: sai JSON, thiếu/thừa trường, giá trị không phải số nguyên. */
export class CalibrationFormatError extends Error {
  override readonly name = 'CalibrationFormatError';
}

function isRecord(x: unknown): x is Record<string, unknown> {
  return typeof x === 'object' && x !== null && !Array.isArray(x);
}

/**
 * Đọc file calibration JSON của LeRobot (ví dụ `follower.json` giao kèm kit). Chặt hơn `draccus`:
 * mọi motor phải có đủ năm trường, không thừa trường, giá trị là số nguyên. Giữ thứ tự motor như file.
 */
export function parseCalibrationJson(text: string): LeRobotCalibration {
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch (e) {
    throw new CalibrationFormatError(`calibration is not valid JSON: ${(e as Error).message}`);
  }
  if (!isRecord(doc)) throw new CalibrationFormatError('calibration must be a JSON object');
  const out: Record<string, MotorCalibration> = {};
  for (const [motor, raw] of Object.entries(doc)) {
    // `JSON.parse` giữ "__proto__" là khoá riêng, nhưng gán `out["__proto__"]` đổi prototype thay vì thêm motor:
    // motor mất khỏi kết quả mà không báo. Không robot nào có motor tên này; từ chối rõ ràng.
    if (motor === '__proto__') {
      throw new CalibrationFormatError(`motor name '${motor}' is not allowed`);
    }
    if (!isRecord(raw)) throw new CalibrationFormatError(`motor '${motor}': expected an object`);
    const extra = Object.keys(raw).filter(
      (k) => !(MOTOR_CALIBRATION_FIELDS as readonly string[]).includes(k),
    );
    if (extra.length > 0) {
      throw new CalibrationFormatError(`motor '${motor}': unknown field(s) ${extra.join(', ')}`);
    }
    const fields: Partial<Record<keyof MotorCalibration, number>> = {};
    for (const f of MOTOR_CALIBRATION_FIELDS) {
      const v = raw[f];
      if (typeof v !== 'number' || !Number.isSafeInteger(v)) {
        throw new CalibrationFormatError(`motor '${motor}': '${f}' must be an integer`);
      }
      fields[f] = v;
    }
    out[motor] = fields as MotorCalibration;
  }
  return out;
}

/**
 * Ghi calibration thành chuỗi trùng từng byte với `draccus.dump(..., indent=4)` kiểu json của
 * LeRobot 0.6.1 (không có dòng trống cuối file). Thứ tự motor giữ như đối tượng truyền vào.
 */
export function formatCalibrationJson(calibration: LeRobotCalibration): string {
  const ordered: Record<string, Record<string, number>> = {};
  for (const [motor, cal] of Object.entries(calibration)) {
    const row: Record<string, number> = {};
    for (const f of MOTOR_CALIBRATION_FIELDS) row[f] = cal[f];
    ordered[motor] = row;
  }
  return JSON.stringify(ordered, null, 4);
}

/** Vai của tay trong LeRobot 0.6.1; quyết định thư mục chứa file calibration. */
export type CalibrationRole = 'follower' | 'leader';

/**
 * Đường dẫn tương đối dưới `HF_LEROBOT_CALIBRATION` mà LeRobot 0.6.1 đọc cho SO-101:
 * `robots/so_follower/<id>.json` hoặc `teleoperators/so_leader/<id>.json`.
 */
export function calibrationRelativePath(role: CalibrationRole, id: string): string {
  if (id === '' || /[/\\]/.test(id) || id === '.' || id === '..') {
    throw new RangeError(`invalid calibration id '${id}'`);
  }
  return role === 'follower'
    ? `robots/so_follower/${id}.json`
    : `teleoperators/so_leader/${id}.json`;
}

/** Một lần ghi thanh ghi đúng như `FeetechMotorsBus._write` nhận được. */
export interface RegisterWrite {
  readonly motor: string;
  /** Id servo trên bus. */
  readonly id: number;
  /** Tên thanh ghi theo `tables.py`. */
  readonly data_name: 'Homing_Offset' | 'Min_Position_Limit' | 'Max_Position_Limit';
  readonly address: number;
  readonly length: number;
  /** Giá trị sau `_encode_sign` (Homing_Offset mã hoá sign-magnitude, bit dấu 11). */
  readonly value: number;
  /** Byte trên dây theo `_split_into_byte_chunks` (little-endian). */
  readonly bytes: readonly number[];
}

/** `encode_sign_magnitude` của LeRobot 0.6.1 (`motors/encoding_utils.py`). */
export function encodeSignMagnitude(value: number, signBit: number): number {
  if (!Number.isSafeInteger(value))
    throw new RangeError(`value ${String(value)} is not an integer`);
  const maxMagnitude = (1 << signBit) - 1;
  const magnitude = Math.abs(value);
  if (magnitude > maxMagnitude) {
    throw new RangeError(
      `Magnitude ${magnitude} exceeds ${maxMagnitude} (max for sign_bit_index=${signBit})`,
    );
  }
  return ((value < 0 ? 1 : 0) << signBit) | magnitude;
}

/**
 * Danh sách lệnh ghi mà `FeetechMotorsBus.write_calibration(calibration)` gửi, theo đúng thứ tự:
 * mỗi motor theo thứ tự trong `calibration`, lần lượt Homing_Offset (chỉ khi protocol 0),
 * Min_Position_Limit, Max_Position_Limit. `ids` ánh xạ tên motor → id servo trên bus
 * (Python lấy id từ `bus.motors`, không lấy từ trường `id` của calibration).
 */
export function writeCalibrationPlan(
  calibration: LeRobotCalibration,
  ids: Readonly<Record<string, number>>,
  protocolVersion: number = FEETECH_PROTOCOL_VERSION,
): RegisterWrite[] {
  const out: RegisterWrite[] = [];
  for (const [motor, cal] of Object.entries(calibration)) {
    const id = ids[motor];
    if (id === undefined) throw new RangeError(`unknown motor '${motor}'`);
    const values: [RegisterWrite['data_name'], number][] = [];
    if (protocolVersion === 0) values.push(['Homing_Offset', cal.homing_offset]);
    values.push(['Min_Position_Limit', cal.range_min], ['Max_Position_Limit', cal.range_max]);
    for (const [name, v] of values) {
      const [address, length] = FEETECH_CALIBRATION_REGISTERS[name];
      const sign = FEETECH_ENCODING_SIGN_BIT[name];
      const value = sign === undefined ? Math.trunc(v) : encodeSignMagnitude(Math.trunc(v), sign);
      out.push({
        motor,
        id,
        data_name: name,
        address,
        length,
        value,
        bytes: [value & 0xff, (value >> 8) & 0xff],
      });
    }
  }
  return out;
}
