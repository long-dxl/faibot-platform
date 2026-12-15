// SPDX-License-Identifier: Apache-2.0
// Calibration định dạng riêng của thiết bị (C3 `DeviceCalibrationDoc`, PLAN 3.15 mục C.3), ví dụ
// `faibot-m1-calibration/1`. Kho riêng, tách khỏi file LeRobot (`store.ts`): khoá không nằm dưới `robots/` hay
// `teleoperators/` của LeRobot, nên không bao giờ bị đọc nhầm thành file LeRobot và ngược lại. Quy đổi làm phía
// host, không ghi EEPROM; mất file thì phải calibrate lại.
import type { ArmRole, DeviceCalibrationDoc } from '@faibotic/contracts';
import type { KeyValue } from './store.ts';

/** Định dạng calibration của Faibot M1. */
export const M1_CALIBRATION_FORMAT = 'faibot-m1-calibration/1';

const PREFIX = 'faibotic.device-calibration/';

/** Khoá trong kho: theo định dạng, loại tay, vai và tên tay. */
export function deviceStoreKey(
  format: string,
  robotType: string,
  role: ArmRole,
  id: string,
): string {
  return `${PREFIX}${format}/${robotType}/${role}/${id}.json`;
}

/** Lỗi đọc file: lý do bằng tiếng Việt để hiện ngay dưới ô chọn file. */
export class DeviceCalibrationFileError extends Error {}

/** Điều kiện của file: định dạng, loại tay, các servo phải có. */
export interface DeviceExpect {
  readonly format: string;
  readonly robotType: string;
  /** Tên servo phải có trong `servos` (servo được đo khi calibrate). */
  readonly servos: readonly string[];
}

/** Chuỗi JSON của file: thụt 2 dấu cách, thứ tự trường cố định, servo theo thứ tự tên. */
export function serializeDeviceCalibration(doc: DeviceCalibrationDoc): string {
  const servos: Record<string, Record<string, number>> = {};
  for (const name of Object.keys(doc.servos).sort()) {
    const s = doc.servos[name]!;
    servos[name] = Object.fromEntries(
      Object.keys(s)
        .sort()
        .map((k) => [k, s[k]!]),
    );
  }
  return `${JSON.stringify({ format: doc.format, robotType: doc.robotType, servos }, null, 2)}\n`;
}

/**
 * Đọc file calibration định dạng riêng; kiểm định dạng, loại tay, đủ servo, mọi số hữu hạn. Số đúng hay sai so với
 * robot thì runtime kiểm khi dùng (`useDeviceCalibration`), không kiểm ở đây.
 */
export function parseDeviceCalibration(text: string, want: DeviceExpect): DeviceCalibrationDoc {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new DeviceCalibrationFileError('File không phải JSON.');
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new DeviceCalibrationFileError('File không có dạng { format, robotType, servos }.');
  }
  const o = raw as Record<string, unknown>;
  if (o['format'] !== want.format) {
    throw new DeviceCalibrationFileError(
      `File không phải định dạng ${want.format} (file ghi ${typeof o['format'] === 'string' ? o['format'] : 'không rõ'}).`,
    );
  }
  if (o['robotType'] !== want.robotType) {
    throw new DeviceCalibrationFileError(`File của loại tay khác, không phải ${want.robotType}.`);
  }
  const s = o['servos'];
  if (typeof s !== 'object' || s === null || Array.isArray(s)) {
    throw new DeviceCalibrationFileError('File thiếu bảng servos.');
  }
  const src = s as Record<string, unknown>;
  const servos: Record<string, Record<string, number>> = {};
  for (const [name, v] of Object.entries(src)) {
    // `JSON.parse` giữ "__proto__" là khoá riêng, nhưng gán `servos['__proto__']` đổi prototype: servo mất mà không báo.
    if (name === '__proto__') {
      throw new DeviceCalibrationFileError('Tên servo __proto__ không hợp lệ.');
    }
    if (typeof v !== 'object' || v === null || Array.isArray(v)) {
      throw new DeviceCalibrationFileError(`Servo ${name}: sai dạng.`);
    }
    const nums: Record<string, number> = {};
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
      if (k === '__proto__') {
        throw new DeviceCalibrationFileError(`Servo ${name}: tên trường __proto__ không hợp lệ.`);
      }
      if (typeof x !== 'number' || !Number.isFinite(x)) {
        throw new DeviceCalibrationFileError(`Servo ${name}: ${k} không phải số.`);
      }
      nums[k] = x;
    }
    servos[name] = nums;
  }
  for (const name of want.servos) {
    if (!Object.hasOwn(servos, name)) throw new DeviceCalibrationFileError(`Thiếu servo ${name}.`);
  }
  return { format: want.format, robotType: want.robotType, servos };
}

function defaultStorage(): KeyValue | null {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

/** Kho calibration định dạng riêng trên máy này. */
export class DeviceCalibrationStore {
  constructor(private readonly kv: KeyValue | null = defaultStorage()) {}

  /** File của tay; `null` khi chưa có hoặc file hỏng (file hỏng bị bỏ, coi như chưa có). */
  get(want: DeviceExpect, role: ArmRole, id: string): DeviceCalibrationDoc | null {
    const text = this.kv?.getItem(deviceStoreKey(want.format, want.robotType, role, id));
    if (!text) return null;
    try {
      return parseDeviceCalibration(text, want);
    } catch {
      return null;
    }
  }

  /**
   * Kho có file cho tay này nhưng file không đọc được theo `want` (ví dụ file Faibot M1 v0.4 có servo B, thiếu yaw cổ
   * tay): `get` bỏ file đó, nơi gọi dùng hàm này để báo "file cũ, calibrate lại" thay vì im lặng.
   */
  hasUnreadable(want: DeviceExpect, role: ArmRole, id: string): boolean {
    const text = this.kv?.getItem(deviceStoreKey(want.format, want.robotType, role, id));
    return !!text && this.get(want, role, id) === null;
  }

  set(role: ArmRole, id: string, doc: DeviceCalibrationDoc): void {
    this.kv?.setItem(
      deviceStoreKey(doc.format, doc.robotType, role, id),
      serializeDeviceCalibration(doc),
    );
  }

  remove(format: string, robotType: string, role: ArmRole, id: string): void {
    this.kv?.removeItem(deviceStoreKey(format, robotType, role, id));
  }
}

/** Tên file tải về: `<id>.<loại tay>.json`, khác tên file LeRobot `<id>.json` để không chép nhầm chỗ. */
export function deviceCalibrationFileName(id: string, robotType: string): string {
  return `${id}.${robotType}.json`;
}
