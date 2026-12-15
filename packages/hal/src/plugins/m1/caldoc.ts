// SPDX-License-Identifier: Apache-2.0
// File calibration `faibot-m1-calibration/1` (C3 `DeviceCalibrationDoc`): cùng dạng `default_calibration()` của SDK
// M1 nên một file dùng được cho cả hai stack. Quy đổi phía host, không ghi EEPROM. Kiểm định dạng, loại tay, đủ
// servo, số hữu hạn và trong miền trước khi thiết bị dùng (hợp đồng `ArmDevice.useDeviceCalibration`).
import type { DeviceCalibrationDoc, Diagnostic } from '@faibotic/contracts';
import {
  defaultM1Calibration,
  M1_CALIBRATION_FORMAT,
  M1_GRIPPER_MIN_SPAN,
  M1_GRIPPER_SERVOS,
  M1_PA_PAIRS,
  m1Pairs,
  m1RevoluteServos,
  M1_ROBOT_TYPE,
  M1_ZERO_MAX_DEV_DEG,
  LIFT_RANGE_M,
  STEPS_PER_REV,
  type M1Calibration,
  type M1ServoCal,
} from './spec.ts';

/** Zero hợp lệ: số nguyên cách 2048 không quá `M1_ZERO_MAX_DEV_DEG` (tính theo bước, làm tròn xuống). */
export const M1_ZERO_MAX_DEV_STEPS = Math.floor((M1_ZERO_MAX_DEV_DEG * STEPS_PER_REV) / 360);

/** Tên servo có trong file theo cách lắp: P-L 15 (12 servo quay, 2 kẹp, lift); P-A thêm 4 servo B. Bánh xe không có. */
export function m1CalibratedServos(paired = false): readonly string[] {
  return [...m1RevoluteServos(paired), ...M1_GRIPPER_SERVOS, 'lift'];
}
/** Tên servo có trong file của bản mặc định P-L (15). */
export const M1_CALIBRATED_SERVOS: readonly string[] = m1CalibratedServos(false);

const KEYS: Readonly<Record<M1ServoCal['kind'], readonly string[]>> = {
  revolute: ['sign', 'zero'],
  gripper: ['closed', 'open'],
  lift: ['countsPerM', 'offsetM', 'zero'],
};

function kindOf(name: string): M1ServoCal['kind'] {
  if (name === 'lift') return 'lift';
  return M1_GRIPPER_SERVOS.includes(name) ? 'gripper' : 'revolute';
}

/** Dấu của `default_calibration(mirror=True)` của SDK: servo chính +1, servo B (lắp đối xứng, P-A) −1. */
const sdkSign = (name: string): number => (Object.values(M1_PA_PAIRS).includes(name) ? -1 : 1);

const isInt = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v);
const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

/**
 * Kiểm một file calibration M1 theo cách lắp (`paired`: bản P-A có servo B); trả danh sách lỗi
 * (`hal.calibration_invalid`), rỗng là hợp lệ. Không IO. Lỗi khi: sai `format` hay `robotType`; `servos` không phải
 * bảng; thiếu servo hay có servo lạ (bánh xe, tên sai, servo B ở bản P-L, file v0.4 thiếu yaw cổ tay); khoá
 * của một servo khác bộ khoá của loại servo đó; servo quay: `zero` không nguyên hay lệch 2048 quá 15°, `sign`
 * khác dấu mặc định của SDK (servo chính +1, servo B −1; hai servo của một cặp cùng dấu là chống nhau);
 * kẹp: `closed`, `open` không nguyên trong 0–4095 hay cách nhau dưới `M1_GRIPPER_MIN_SPAN`; lift: `zero` không
 * nguyên trong ±32767, `countsPerM` không dương, `offsetM` ngoài hành trình.
 */
export function validateM1CalibrationDoc(doc: unknown, paired = false): Diagnostic[] {
  const names = m1CalibratedServos(paired);
  const bad = (motor: string | null, values?: Record<string, number>): Diagnostic => ({
    motor,
    level: 'error',
    code: 'hal.calibration_invalid',
    ...(values ? { values } : {}),
  });
  if (typeof doc !== 'object' || doc === null) return [bad(null)];
  const d = doc as Partial<DeviceCalibrationDoc>;
  const out: Diagnostic[] = [];
  if (d.format !== M1_CALIBRATION_FORMAT) out.push(bad(null));
  if (d.robotType !== M1_ROBOT_TYPE) out.push(bad(null));
  const servos = d.servos as unknown;
  if (typeof servos !== 'object' || servos === null || Array.isArray(servos)) {
    out.push(bad(null));
    return out;
  }
  const table = servos as Record<string, unknown>;
  for (const name of Object.keys(table)) {
    if (!names.includes(name)) out.push(bad(name));
  }
  for (const name of names) {
    const e = table[name];
    if (typeof e !== 'object' || e === null || Array.isArray(e)) {
      out.push(bad(name));
      continue;
    }
    const v = e as Record<string, unknown>;
    const kind = kindOf(name);
    if (Object.keys(v).sort().join(',') !== KEYS[kind].join(',')) {
      out.push(bad(name));
      continue;
    }
    let ok: boolean;
    switch (kind) {
      case 'revolute':
        ok =
          isInt(v['zero']) &&
          Math.abs(v['zero'] - 2048) <= M1_ZERO_MAX_DEV_STEPS &&
          v['sign'] === sdkSign(name);
        break;
      case 'gripper':
        ok =
          isInt(v['closed']) &&
          isInt(v['open']) &&
          v['closed'] >= 0 &&
          v['closed'] <= 4095 &&
          v['open'] >= 0 &&
          v['open'] <= 4095 &&
          Math.abs(v['open'] - v['closed']) >= M1_GRIPPER_MIN_SPAN;
        break;
      case 'lift':
        ok =
          isInt(v['zero']) &&
          Math.abs(v['zero']) <= 32767 &&
          isNum(v['countsPerM']) &&
          v['countsPerM'] > 0 &&
          isNum(v['offsetM']) &&
          v['offsetM'] >= LIFT_RANGE_M[0] &&
          v['offsetM'] <= LIFT_RANGE_M[1];
        break;
    }
    if (!ok) out.push(bad(name));
  }
  // hai servo của một cặp phải quay ngược chiều nhau
  for (const [a, b] of Object.entries(m1Pairs(paired))) {
    const sa = (table[a] as Record<string, unknown> | undefined)?.['sign'];
    const sb = (table[b] as Record<string, unknown> | undefined)?.['sign'];
    if ((sa === 1 || sa === -1) && (sb === 1 || sb === -1) && sa === sb)
      out.push(bad(b, { pair: 1 }));
  }
  return out;
}

/** File (đã kiểm bằng `validateM1CalibrationDoc`) -> quy đổi dùng trong thiết bị. */
export function m1CalibrationFromDoc(doc: DeviceCalibrationDoc, paired = false): M1Calibration {
  const out: Record<string, M1ServoCal> = {};
  for (const name of m1CalibratedServos(paired)) {
    const v = doc.servos[name]!;
    switch (kindOf(name)) {
      case 'revolute':
        out[name] = { kind: 'revolute', zero: v['zero']!, sign: v['sign'] === -1 ? -1 : 1 };
        break;
      case 'gripper':
        out[name] = { kind: 'gripper', closed: v['closed']!, open: v['open']! };
        break;
      case 'lift':
        out[name] = {
          kind: 'lift',
          zero: v['zero']!,
          countsPerM: v['countsPerM']!,
          offsetM: v['offsetM']!,
        };
        break;
    }
  }
  return out;
}

/** Quy đổi -> file `faibot-m1-calibration/1` (JSON thuần, khoá theo thứ tự servo). */
export function m1CalibrationToDoc(cal: M1Calibration, paired = false): DeviceCalibrationDoc {
  const servos: Record<string, Record<string, number>> = {};
  for (const name of m1CalibratedServos(paired)) {
    const c = cal[name];
    if (!c) continue;
    switch (c.kind) {
      case 'revolute':
        servos[name] = { zero: c.zero, sign: c.sign };
        break;
      case 'gripper':
        servos[name] = { closed: c.closed, open: c.open };
        break;
      case 'lift':
        servos[name] = { zero: c.zero, countsPerM: c.countsPerM, offsetM: c.offsetM };
        break;
    }
  }
  return { format: M1_CALIBRATION_FORMAT, robotType: M1_ROBOT_TYPE, servos };
}

/** File của `default_calibration(mirror=True)` của SDK (zero 2048, servo B ngược chiều, kẹp 2048–2900, lift mặc định). */
export function defaultM1CalibrationDoc(paired = false): DeviceCalibrationDoc {
  return m1CalibrationToDoc(defaultM1Calibration(paired), paired);
}
