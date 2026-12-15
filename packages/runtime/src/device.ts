// SPDX-License-Identifier: Apache-2.0
// Phần runtime cho tay có nhiều servo hơn khớp, khớp khoá, giới hạn mềm và calibration định dạng riêng (PLAN 3.15,
// C4 thêm ở `contracts/m1`), khớp vận tốc, đế và lift của bản gọn (`contracts/m1lite`): kiểm plugin lúc kết nối,
// tên servo cho báo cáo dừng khẩn, biên lệnh theo thiết bị.
import type {
  ArmCapabilities,
  ArmDevice,
  ArmPlugin,
  ContractError,
  JointSpec,
  ServoRef,
} from '@faibotic/contracts';
import { BASE_VELOCITY_KEYS, JOINT_KEY_SUFFIXES, VIRTUAL_MOTOR_ID } from '@faibotic/contracts';
import { failure } from './errors.ts';
import { keyOfJoint, type BoundsMap, type JointBounds } from './safety/bounds.ts';

/**
 * Lỗi thiết bị tự chốt hoặc đã tự tắt torque (C7): trong vòng nóng thì vào `fault` ngay ở tick gặp lỗi, không
 * gửi lệnh giữ vị trí (cặp đã tắt torque không được giữ lại); ngoài vòng cũng vào `fault` để `reset` gỡ chốt.
 * Ngoài các mã này, lỗi mang `detail.latched = 1` (thiết bị đã tự chốt, ví dụ bánh kẹt `bus.stall` của bản gọn) cũng
 * là lỗi thiết bị tự chốt.
 */
export const DEVICE_FAULT_CODES = [
  'hal.pair_mismatch',
  'hal.out_of_soft_limits',
  'hal.torque_enable_failed',
] as const;

export function isDeviceFault(e: ContractError): boolean {
  return (DEVICE_FAULT_CODES as readonly string[]).includes(e.code) || e.detail?.['latched'] === 1;
}

/** Trường của C4 runtime biết xử lý; plugin khai trường khác (hợp đồng mới hơn runtime) thì bị từ chối. */
const PLUGIN_KEYS = new Set([
  'pluginApiVersion',
  'type',
  'joints',
  'capabilities',
  'connect',
  'calibration',
  'auxServos',
]);
const CAPABILITY_KEYS = new Set([
  'torqueControl',
  'autoCalibrate',
  'backdrivable',
  'buses',
  'hotIoTimeoutMs',
  'calibrationFormat',
  'base',
  'lift',
  'stallWarnOnly',
]);
const JOINT_KEYS = new Set([
  'name',
  'motorId',
  'model',
  'norm',
  'bus',
  'servos',
  'limits',
  'locked',
  'command',
  'key',
]);
const SERVO_KEYS = new Set(['name', 'motorId', 'model', 'bus', 'mirrored']);
const BASE_KEYS = new Set([
  'wheelRadiusM',
  'baseRadiusM',
  'wheels',
  'maxWheelRaw',
  'limits',
  'accelerationReg',
  'watchdogMs',
]);
const WHEEL_KEYS = new Set(['servo', 'angleDeg']);
const STEP_KEYS = new Set([
  'upToHeightMm',
  'linearMps',
  'angularDps',
  'linearAccelMps2',
  'angularAccelDps2',
]);
const LIFT_KEYS = new Set(['minMm', 'maxMm', 'maxLeadMm', 'stepMmPerTick', 'homingTimeoutMs']);

/**
 * Trần cứng của runtime cho số plugin khai ở `base`/`lift`. Không phải trần an toàn của robot (robot cấp số đó);
 * đây là lưới chặn số sai đơn vị hay gõ nhầm. Vượt thì từ chối plugin, không kẹp lặng lẽ.
 */
export const MOTION_CAPS = {
  /** Đế trong lab: LeKiwi mức cao nhất 0,3 m/s; 1 m/s là tốc độ đi bộ chậm, gấp ba mức đó. */
  linearMps: 1,
  /** LeKiwi mức cao nhất 90 độ/s; gấp đôi. */
  angularDps: 180,
  /** Chống lật thân cao: g · (nửa vết bánh / chiều cao trọng tâm) ≈ 9,8 · 0,15 / 0,6 ≈ 2,5 m/s², chia hệ số 1,5 ≈ 1,6; lấy 2. */
  linearAccelMps2: 2,
  /** Hai vòng quay mỗi giây bình phương là quá mức cho thân cao; lấy 360 độ/s². */
  angularAccelDps2: 360,
  /** Bánh omni lớn nhất hay gặp trên đế nhỏ khoảng 0,1 m; 0,2 m chặn nhầm mm thành m. */
  wheelRadiusM: 0.2,
  /** LeKiwi 0,125 m; 1 m chặn nhầm đơn vị. */
  baseRadiusM: 1,
  /** `max_raw` LeKiwi 3000 bước/s; 4095 bước/s là một vòng/giây của STS, trên mức servo chạy được. */
  maxWheelRaw: 4095,
  /** Thanh ghi `Acceleration` một byte, LeRobot ghi tới 254; 0 là không giới hạn nên không nhận. */
  accelerationReg: 254,
  /** LeKiwi dùng 500 ms; core chặt hơn (mặc định 250), không cho lỏng hơn LeKiwi. */
  watchdogMs: 500,
  /** Hành trình lift thân người lớn nhất hợp lý; chặn nhầm m thành mm ở phía lớn. */
  liftMm: 2000,
  /** Độ vượt tối đa so với độ cao đọc (quy ước của bản gọn, như AlohaMini2). */
  liftLeadMm: 50,
  /** 10 mm/tick = 300 mm/s ở 30 Hz, gấp đôi tốc độ nâng đề xuất 150 mm/s. */
  liftStepMmPerTick: 10,
  /** Hành trình 1 m với 20 mm/s là 50 s; quá 60 s coi như sai số. */
  liftHomingTimeoutMs: 60_000,
  /** Bảng trần theo độ cao: đủ dài cho mọi bảng thực tế, chặn bảng phình bất thường. */
  baseLimitSteps: 16,
} as const;

/** Khoá đặc trưng đầy đủ của khớp: `JointSpec.key`, vắng là `<name>.pos`. */
export function jointKeyOf(j: Pick<JointSpec, 'name' | 'key'>): string {
  return keyOfJoint(j);
}

/** Khớp vận tốc (trục thân đế). */
export function isVelocityJoint(j: Pick<JointSpec, 'command'>): boolean {
  return j.command === 'velocity';
}

/** Khớp lift theo mm. */
export function isLiftJoint(j: Pick<JointSpec, 'name' | 'key'>): boolean {
  return jointKeyOf(j).endsWith('.height_mm');
}

/**
 * Khớp runtime không bao giờ ra lệnh: `locked`, trục đế khi plugin không khai `base` (đế khoá), khớp lift khi
 * không khai `lift` (lift khoá).
 */
export function isJointLocked(caps: Pick<ArmCapabilities, 'base' | 'lift'>, j: JointSpec): boolean {
  if (j.locked === true) return true;
  if (isVelocityJoint(j) && caps.base === undefined) return true;
  if (isLiftJoint(j) && caps.lift === undefined) return true;
  return false;
}

/** Servo của một khớp: `servos` nếu có, không thì chính khớp (một servo, như SO-101). */
export function servosOfJoint(j: JointSpec): readonly ServoRef[] {
  // Trục vận tốc là ảo: bánh nằm ở `auxServos`.
  if (isVelocityJoint(j)) return [];
  if (j.servos && j.servos.length > 0) return j.servos;
  return [{ name: j.name, motorId: j.motorId, model: j.model, ...(j.bus ? { bus: j.bus } : {}) }];
}

/** Tên mọi servo vật lý của tay theo thứ tự plugin: servo của từng khớp rồi `auxServos`; không trùng. */
export function servoNamesOf(plugin: Pick<ArmPlugin, 'joints' | 'auxServos'>): string[] {
  const out: string[] = [];
  for (const j of plugin.joints) for (const s of servosOfJoint(j)) out.push(s.name);
  for (const s of plugin.auxServos ?? []) out.push(s.name);
  return [...new Set(out)];
}

/** Tay có servo ngoài một-servo-một-khớp (cặp ghép đôi, servo phụ): báo cáo dừng khẩn phải liệt kê theo servo. */
export function hasExtraServos(plugin: Pick<ArmPlugin, 'joints' | 'auxServos'>): boolean {
  const names = servoNamesOf(plugin);
  // So cả tên: trục đế ảo làm số servo có thể trùng số khớp mà tên khác.
  return (
    names.length !== plugin.joints.length || names.some((n, i) => n !== plugin.joints[i]!.name)
  );
}

/**
 * Kiểm plugin và thiết bị vừa kết nối, trước khi runtime bật torque (LOG-GD0 "contracts/m1 gộp" (b)). Từ chối
 * (`runtime.invalid_argument`, `detail.field`) khi: plugin khai trường runtime không biết (hợp đồng mới hơn), dữ
 * liệu servo hay giới hạn sai (trùng ID, servo chính khác `motorId`, biên không hữu hạn), hoặc khai
 * `calibrationFormat` mà thiếu đường để calibrate và kẹp (`finishDevice`, `useDeviceCalibration`, `commandBounds`).
 * Bản gọn: `command`/`key` sai cặp hay khoá trùng, trục đế không đủ hoặc có servo, `base`/`lift` thiếu trường, số
 * không hữu hạn, không dương hay vượt `MOTION_CAPS`, bảng trần không tăng dần theo độ cao hoặc trần tăng khi lift cao.
 */
export function checkPluginSupport(plugin: ArmPlugin, device: ArmDevice): void {
  const bad = (field: string, message: string): never => {
    throw failure('runtime.invalid_argument', `plugin ${plugin.type}: ${message}`, {
      type: plugin.type,
      field,
    });
  };
  const unknown = (o: object, known: ReadonlySet<string>, where: string): void => {
    for (const k of Object.keys(o)) {
      if (!known.has(k)) bad(`${where}.${k}`, `trường ${where}.${k} runtime chưa hỗ trợ`);
    }
  };
  unknown(plugin, PLUGIN_KEYS, 'plugin');
  unknown(plugin.capabilities, CAPABILITY_KEYS, 'capabilities');
  const ids = new Map<string, string>();
  const names = new Set<string>();
  const servo = (s: ServoRef, where: string): void => {
    if (typeof s !== 'object' || s === null) bad(where, `${where} không phải ServoRef`);
    unknown(s, SERVO_KEYS, where);
    if (typeof s.name !== 'string' || s.name === '') bad(where, `${where} thiếu tên`);
    // ID servo Feetech 0–252 (253–254 dành cho quảng bá); chặn luôn `VIRTUAL_MOTOR_ID` ở khớp có servo.
    if (!intIn(s.motorId, 0, 252)) bad(where, `${where} motorId không hợp lệ`);
    if (names.has(s.name)) bad(where, `servo ${s.name} khai hai lần`);
    names.add(s.name);
    const key = `${s.bus ?? ''}#${s.motorId}`;
    const other = ids.get(key);
    if (other !== undefined) bad(where, `servo ${s.name} trùng ID ${s.motorId} với ${other}`);
    ids.set(key, s.name);
  };
  for (const j of plugin.joints) {
    const where = `joints.${j.name}`;
    unknown(j, JOINT_KEYS, where);
    checkJointKind(j, where, bad);
    if (j.locked !== undefined && typeof j.locked !== 'boolean') bad(where, `${where}.locked`);
    if (isVelocityJoint(j)) continue;
    if (j.servos !== undefined) {
      const list: unknown = j.servos;
      if (!Array.isArray(list) || list.length === 0) bad(where, `${where}.servos rỗng`);
      const first = j.servos[0]!;
      if (first.motorId !== j.motorId || (first.bus ?? '') !== (j.bus ?? '')) {
        bad(where, `${where}.servos[0] phải là servo chính (motorId ${j.motorId})`);
      }
    }
    servosOfJoint(j).forEach((s, i) => servo(s, `${where}.servos.${i}`));
    if (j.limits !== undefined) {
      const { min, max } = j.limits;
      if (!(Number.isFinite(min) && Number.isFinite(max) && min <= max)) {
        bad(where, `${where}.limits không hợp lệ`);
      }
    }
  }
  if (plugin.auxServos !== undefined) {
    const aux: unknown = plugin.auxServos;
    if (!Array.isArray(aux)) bad('auxServos', 'auxServos không phải mảng');
    plugin.auxServos.forEach((s, i) => servo(s, `auxServos.${i}`));
  }
  checkKeys(plugin, bad);
  checkLift(plugin, bad);
  checkBase(plugin, bad);
  if (plugin.capabilities.lift !== undefined) {
    // Không biết lift đã về gốc hay chưa thì không gửi được lệnh lift nào an toàn, không chặn ghi được.
    if (typeof device.homeLift !== 'function' || typeof device.liftHomed !== 'function') {
      bad('capabilities.lift', 'khai capabilities.lift mà thiết bị không có homeLift, liftHomed');
    }
  }
  const fmt = plugin.capabilities.calibrationFormat;
  if (fmt !== undefined) {
    if (typeof fmt !== 'string' || fmt === '') bad('calibrationFormat', 'calibrationFormat rỗng');
    if (typeof plugin.calibration.finishDevice !== 'function') {
      bad(
        'calibrationFormat',
        'khai calibrationFormat mà quy trình calibrate không có finishDevice',
      );
    }
    if (typeof device.useDeviceCalibration !== 'function') {
      bad('calibrationFormat', 'khai calibrationFormat mà thiết bị không có useDeviceCalibration');
    }
    if (typeof device.commandBounds !== 'function') {
      // Không có biên của thiết bị thì runtime phải suy biên từ calibration LeRobot, vốn không có ở đây.
      bad('calibrationFormat', 'khai calibrationFormat mà thiết bị không có commandBounds');
    }
  }
}

type Bad = (field: string, message: string) => never;

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;

/** Số hữu hạn trong `(0, max]`. */
const positiveUpTo = (v: unknown, max: number): boolean =>
  typeof v === 'number' && Number.isFinite(v) && v > 0 && v <= max;

/** Số nguyên trong `[min, max]`. */
const intIn = (v: unknown, min: number, max: number): boolean =>
  typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max;

function unknownKeys(
  o: Record<string, unknown>,
  known: ReadonlySet<string>,
  where: string,
  bad: Bad,
): void {
  for (const k of Object.keys(o)) {
    if (!known.has(k)) bad(`${where}.${k}`, `trường ${where}.${k} runtime chưa hỗ trợ`);
  }
}

/** `command`, `key` của một khớp: hậu tố hợp loại lệnh; trục vận tốc là khớp ảo. */
function checkJointKind(j: JointSpec, where: string, bad: Bad): void {
  const cmd: unknown = j.command;
  if (cmd !== undefined && cmd !== 'position' && cmd !== 'velocity') {
    bad(where, `${where}.command không hợp lệ`);
  }
  const key: unknown = j.key;
  if (key !== undefined) {
    if (typeof key !== 'string') bad(where, `${where}.key không phải chuỗi`);
    const suffix = JOINT_KEY_SUFFIXES.find((x) => key === `${j.name}${x}`);
    if (suffix === undefined)
      bad(where, `${where}.key phải là tên khớp cộng .pos, .vel hoặc .height_mm`);
  }
  const full = jointKeyOf(j);
  if (isVelocityJoint(j)) {
    if (!(BASE_VELOCITY_KEYS as readonly string[]).includes(full)) {
      bad(where, `${where}: khớp vận tốc chỉ được là ${BASE_VELOCITY_KEYS.join(', ')}`);
    }
    if (j.motorId !== VIRTUAL_MOTOR_ID)
      bad(where, `${where}: khớp vận tốc là trục ảo, motorId phải là ${VIRTUAL_MOTOR_ID}`);
    if (j.servos !== undefined || j.bus !== undefined || j.limits !== undefined) {
      bad(where, `${where}: khớp vận tốc không có servos, bus, limits`);
    }
  } else if (full.endsWith('.vel')) {
    bad(where, `${where}: khoá .vel cần command 'velocity'`);
  }
}

/** Khoá đầy đủ không trùng nhau. */
function checkKeys(plugin: ArmPlugin, bad: Bad): void {
  const seen = new Map<string, string>();
  for (const j of plugin.joints) {
    const k = jointKeyOf(j);
    const other = seen.get(k);
    if (other !== undefined) bad(`joints.${j.name}`, `khoá ${k} trùng với khớp ${other}`);
    seen.set(k, j.name);
  }
}

function checkLift(plugin: ArmPlugin, bad: Bad): void {
  const lifts = plugin.joints.filter(isLiftJoint);
  if (lifts.length > 1) bad('joints', 'chỉ được một khớp .height_mm');
  const lift: unknown = plugin.capabilities.lift;
  if (lift === undefined) return;
  const w = 'capabilities.lift';
  if (!isObj(lift)) return bad(w, `${w} không phải object`);
  unknownKeys(lift, LIFT_KEYS, w, bad);
  const { minMm, maxMm, maxLeadMm, stepMmPerTick, homingTimeoutMs } = lift;
  if (!(typeof minMm === 'number' && Number.isFinite(minMm) && minMm >= 0))
    bad(w, `${w}.minMm không hợp lệ`);
  if (!positiveUpTo(maxMm, MOTION_CAPS.liftMm) || (maxMm as number) <= minMm) {
    bad(w, `${w}.maxMm phải lớn hơn minMm và ≤ ${MOTION_CAPS.liftMm}`);
  }
  if (!positiveUpTo(maxLeadMm, MOTION_CAPS.liftLeadMm))
    bad(w, `${w}.maxLeadMm ngoài (0, ${MOTION_CAPS.liftLeadMm}]`);
  if (!positiveUpTo(stepMmPerTick, MOTION_CAPS.liftStepMmPerTick)) {
    bad(w, `${w}.stepMmPerTick ngoài (0, ${MOTION_CAPS.liftStepMmPerTick}]`);
  }
  if (!positiveUpTo(homingTimeoutMs, MOTION_CAPS.liftHomingTimeoutMs)) {
    bad(w, `${w}.homingTimeoutMs ngoài (0, ${MOTION_CAPS.liftHomingTimeoutMs}]`);
  }
  const j = lifts[0];
  if (j === undefined) return bad(w, `khai ${w} mà không có khớp .height_mm`);
  if (j.command === 'velocity' || j.locked === true) {
    bad(w, `khớp lift ${j.name} phải là khớp vị trí không khoá`);
  }
}

function checkBase(plugin: ArmPlugin, bad: Bad): void {
  const vel = plugin.joints.filter(isVelocityJoint).map(jointKeyOf);
  if (vel.length > 0 && vel.length !== BASE_VELOCITY_KEYS.length) {
    bad('joints', `khớp vận tốc phải đủ ${BASE_VELOCITY_KEYS.join(', ')}`);
  }
  const base: unknown = plugin.capabilities.base;
  if (base === undefined) return;
  const w = 'capabilities.base';
  if (!isObj(base)) return bad(w, `${w} không phải object`);
  unknownKeys(base, BASE_KEYS, w, bad);
  if (vel.length === 0) bad(w, `khai ${w} mà không có khớp ${BASE_VELOCITY_KEYS.join(', ')}`);
  if (!positiveUpTo(base['wheelRadiusM'], MOTION_CAPS.wheelRadiusM))
    bad(w, `${w}.wheelRadiusM không hợp lệ`);
  if (!positiveUpTo(base['baseRadiusM'], MOTION_CAPS.baseRadiusM))
    bad(w, `${w}.baseRadiusM không hợp lệ`);
  if (!intIn(base['maxWheelRaw'], 1, MOTION_CAPS.maxWheelRaw))
    bad(w, `${w}.maxWheelRaw không hợp lệ`);
  if (!intIn(base['accelerationReg'], 1, MOTION_CAPS.accelerationReg)) {
    bad(w, `${w}.accelerationReg phải là số nguyên 1–${MOTION_CAPS.accelerationReg}`);
  }
  if (
    base['watchdogMs'] !== undefined &&
    !positiveUpTo(base['watchdogMs'], MOTION_CAPS.watchdogMs)
  ) {
    bad(w, `${w}.watchdogMs ngoài (0, ${MOTION_CAPS.watchdogMs}]`);
  }
  // Bánh: đúng 3, servo có trong auxServos, không lặp.
  const wheels = base['wheels'];
  if (!Array.isArray(wheels) || wheels.length !== 3)
    return bad(w, `${w}.wheels phải có đúng 3 bánh`);
  const aux = new Set((plugin.auxServos ?? []).map((s) => s.name));
  const used = new Set<string>();
  wheels.forEach((wh: unknown, i) => {
    const ww = `${w}.wheels.${i}`;
    if (!isObj(wh)) return bad(ww, `${ww} không phải object`);
    unknownKeys(wh, WHEEL_KEYS, ww, bad);
    const servo = wh['servo'];
    if (typeof servo !== 'string' || !aux.has(servo))
      bad(ww, `${ww}.servo phải là một servo trong auxServos`);
    if (used.has(servo)) bad(ww, `${ww}.servo ${String(servo)} khai hai lần`);
    used.add(servo);
    const a = wh['angleDeg'];
    if (!(typeof a === 'number' && Number.isFinite(a) && Math.abs(a) <= 360))
      bad(ww, `${ww}.angleDeg không hợp lệ`);
  });
  // Bảng trần: tăng dần theo độ cao, trần không tăng khi lift lên cao.
  const steps = base['limits'];
  if (!Array.isArray(steps) || steps.length === 0 || steps.length > MOTION_CAPS.baseLimitSteps) {
    return bad(w, `${w}.limits phải có 1–${MOTION_CAPS.baseLimitSteps} mức`);
  }
  const fields = ['linearMps', 'angularDps', 'linearAccelMps2', 'angularAccelDps2'] as const;
  let prev: Record<string, unknown> | null = null;
  steps.forEach((st: unknown, i) => {
    const ws = `${w}.limits.${i}`;
    if (!isObj(st)) return bad(ws, `${ws} không phải object`);
    unknownKeys(st, STEP_KEYS, ws, bad);
    const h = st['upToHeightMm'];
    if (!(typeof h === 'number' && Number.isFinite(h) && h >= 0 && h <= MOTION_CAPS.liftMm)) {
      bad(ws, `${ws}.upToHeightMm không hợp lệ`);
    }
    if (prev && h <= (prev['upToHeightMm'] as number)) bad(ws, `${ws}.upToHeightMm phải tăng dần`);
    for (const f of fields) {
      if (!positiveUpTo(st[f], MOTION_CAPS[f])) bad(ws, `${ws}.${f} ngoài (0, ${MOTION_CAPS[f]}]`);
      if (prev && (st[f] as number) > (prev[f] as number))
        bad(ws, `${ws}.${f} không được tăng khi lift cao hơn`);
    }
    prev = st;
  });
  const lift = plugin.capabilities.lift;
  const last = steps[steps.length - 1] as Record<string, number>;
  if (lift && last['upToHeightMm']! < lift.maxMm) {
    bad(w, `${w}.limits phải phủ tới lift.maxMm (${lift.maxMm} mm)`);
  }
}

/** Giao hai khoảng; rỗng thì `null`. */
function intersect(a: JointBounds, b: JointBounds | undefined): JointBounds | null {
  if (!b) return a;
  const min = Math.max(a.min, b.min);
  const max = Math.min(a.max, b.max);
  return min <= max ? { min, max } : null;
}

const validBounds = (b: unknown): b is JointBounds => {
  if (typeof b !== 'object' || b === null) return false;
  const { min, max } = b as { min?: unknown; max?: unknown };
  return (
    typeof min === 'number' &&
    typeof max === 'number' &&
    Number.isFinite(min) &&
    Number.isFinite(max) &&
    min <= max
  );
};

/** Biên lệnh của phiên và khoá bị từ chối. */
export interface CommandBounds {
  readonly bounds: BoundsMap;
  /** Khoá không bao giờ được gửi trong phiên: khớp `locked`, khớp thiếu biên, biên sai hoặc giao rỗng. */
  readonly rejected: readonly string[];
}

/**
 * Biên lệnh theo `commandBounds()` của thiết bị (C4), giao với `JointSpec.limits`. Khớp `locked`, khớp thiếu khoá,
 * biên không hữu hạn hay `min > max`, giao rỗng: từ chối riêng khớp đó (LOG-GD0 (a)). Bảng rỗng hoặc đọc bảng
 * lỗi: ném `hal.not_calibrated` (không gửi lệnh nào, không mở phiên).
 */
export function deviceCommandBounds(
  plugin: ArmPlugin,
  table: () => Readonly<Record<string, unknown>>,
  keys: readonly string[],
): CommandBounds {
  let t: Readonly<Record<string, unknown>>;
  try {
    t = table();
  } catch {
    throw failure('hal.not_calibrated', `${plugin.type}: không đọc được biên lệnh của thiết bị`);
  }
  if (typeof t !== 'object' || t === null || Object.keys(t).length === 0) {
    throw failure(
      'hal.not_calibrated',
      `${plugin.type}: thiết bị chưa có biên lệnh (chưa calibrate)`,
    );
  }
  const spec = new Map(plugin.joints.map((j) => [jointKeyOf(j), j]));
  const bounds: Record<string, JointBounds> = {};
  const rejected: string[] = [];
  for (const k of keys) {
    const j = spec.get(k);
    const b = t[k];
    // Khớp vận tốc không đi qua biên vị trí (trần ở `capabilities.base`, lọc riêng).
    const ok = j && !isJointLocked(plugin.capabilities, j) && !isVelocityJoint(j);
    const r = ok && validBounds(b) ? intersect(b, j.limits) : null;
    if (r) bounds[k] = r;
    else rejected.push(k);
  }
  return { bounds, rejected };
}

/**
 * Biên LeRobot (đã suy từ calibration, có thể `null` khi tắt kẹp) cộng ràng buộc của plugin: giao với
 * `JointSpec.limits`, bỏ khớp `locked`. Plugin không khai `limits`/`locked` thì trả nguyên như cũ.
 */
export function constrainBounds(
  plugin: ArmPlugin,
  base: BoundsMap | null,
  keys: readonly string[],
): CommandBounds & { readonly enforce: boolean } {
  const spec = new Map(plugin.joints.map((j) => [jointKeyOf(j), j]));
  const strict = plugin.joints.some(
    (j) =>
      j.limits !== undefined || j.locked === true || j.key !== undefined || j.command !== undefined,
  );
  if (!strict) return { bounds: base ?? {}, rejected: [], enforce: false };
  const bounds: Record<string, JointBounds> = {};
  const rejected: string[] = [];
  for (const k of keys) {
    const j = spec.get(k);
    if (!j || isJointLocked(plugin.capabilities, j) || isVelocityJoint(j)) {
      rejected.push(k);
      continue;
    }
    // Tắt kẹp theo calibration (`clampToRange = false`) chỉ bỏ biên LeRobot; `limits` vẫn luôn áp.
    const b = base ? base[k] : (j.limits ?? { min: -Infinity, max: Infinity });
    const r = b ? intersect(b, j.limits) : null;
    if (r) bounds[k] = r;
    else rejected.push(k);
  }
  return { bounds, rejected, enforce: true };
}
