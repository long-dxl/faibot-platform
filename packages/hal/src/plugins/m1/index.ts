// SPDX-License-Identifier: Apache-2.0
// Plugin Faibot M1 v0.5 (P-L): robot hai tay AM-ARM200 6+1 trên cột nâng, 15 khớp, 18 servo Feetech trên ba bus
// (`left` = BUS_L, `right` = BUS_R, `base` = BUS_B: ba bánh xe và lift), mỗi khớp một servo; bản ghép đôi P-A (lịch
// sử) bật bằng `paired`. Ba bánh xe của đế là servo phụ (`auxServos`), không bao giờ được bật torque; lift khoá mặc
// định. Calibration theo file riêng `faibot-m1-calibration/1` (C3), không ghi EEPROM. Chưa có tay thật: chỉ chạy với
// bus ảo. Giới hạn mềm theo `joints.gen.ts` (robot v0.5, b690e93), CHƯA dùng được trên phần cứng thật
// (`M1_LIMITS_HARDWARE_READY`).
import {
  PLUGIN_API_VERSION,
  type ArmPlugin,
  type JointSpec,
  type ServoRef,
} from '@faibotic/contracts';
import { REAL_CLOCK, type DeviceClock } from '../../device.ts';
import { HalError } from '../../errors.ts';
import { M1Calibrate } from './calibrate.ts';
import { M1ArmDevice, m1SiToUser, type M1DeviceOptions } from './device.ts';
import { M1_LIMITS_HARDWARE_READY, softLimits } from './limits.ts';
import {
  M1_BENCH_BUS,
  M1_CALIBRATION_FORMAT,
  M1_JOINTS,
  m1BusNames,
  m1Pairs,
  M1_ROBOT_TYPE,
  m1Servos,
  M1_WHEELS,
  type M1BusMode,
} from './spec.ts';

export { M1Calibrate, M1_ZERO_POSE } from './calibrate.ts';
export * from './caldoc.ts';
export {
  M1ArmDevice,
  m1SiToUser,
  m1UserToSi,
  type M1DeviceOptions,
  type M1PairFault,
  type M1PairFaultReason,
} from './device.ts';
export { M1_COUPLINGS, M1_JOINT_LIMITS, M1_POSES } from './joints.gen.ts';
export * from './limits.ts';
export * from './spec.ts';

/** Hạn mỗi lần đọc của vòng nóng (ms), ngưỡng tạm, chưa đo trên bus thật: `readState` gồm một SYNC_READ vị trí mỗi bus (P-A thêm một SYNC_READ tải servo cặp), mỗi gói một hạn. */
export const M1_HOT_IO_TIMEOUT_MS = 12;

/** Tuỳ chọn tạo plugin M1. */
export interface M1Options extends Omit<M1DeviceOptions, 'hotIoTimeoutMs'> {
  readonly clock?: DeviceClock;
}

/** Cách lắp và cách nối bus (cùng tuỳ chọn của thiết bị). */
interface M1Layout {
  readonly paired?: boolean;
  readonly busMode?: M1BusMode;
}

function servoRef(name: string, l: M1Layout = {}, mirrored = false): ServoRef {
  const s = m1Servos(l.paired === true).find((x) => x.name === name)!;
  const bus = l.busMode === 'bench' ? M1_BENCH_BUS : s.bus;
  return { name, motorId: s.id, model: s.model, bus, ...(mirrored ? { mirrored: true } : {}) };
}

/** 15 khớp của M1 theo thứ tự `spec.all_joint_names()`, kèm servo, bus, giới hạn mềm (độ, %), khoá. */
export function m1JointSpecs(liftVerified = false, l: M1Layout = {}): JointSpec[] {
  const pairs = m1Pairs(l.paired === true);
  return M1_JOINTS.map((name) => {
    const main = servoRef(name, l);
    const [lo, hi] = softLimits(name);
    const b = pairs[name];
    return {
      name,
      motorId: main.motorId,
      model: main.model,
      norm: name.endsWith('_gripper') || name === 'lift' ? 'range_0_100' : 'degrees',
      bus: main.bus!,
      servos: b ? [main, servoRef(b, l, true)] : [main],
      limits: { min: m1SiToUser(name, lo), max: m1SiToUser(name, hi) },
      ...(name === 'lift' && !liftVerified ? { locked: true } : {}),
    };
  });
}

/** Ba bánh xe (ID 13–15, bus `base`): servo phụ, không thuộc khớp nào. */
export function m1AuxServos(l: M1Layout = {}): readonly ServoRef[] {
  return M1_WHEELS.map((w) => servoRef(w.name, l));
}
/** Ba bánh xe của cách nối mặc định (ba bus). */
export const M1_AUX_SERVOS: readonly ServoRef[] = m1AuxServos();

/** Tạo plugin M1 (follower). */
export function createM1Plugin(o: M1Options = {}): ArmPlugin {
  const clock = o.clock ?? REAL_CLOCK;
  const buses = m1BusNames(o.busMode);
  return {
    pluginApiVersion: PLUGIN_API_VERSION,
    type: M1_ROBOT_TYPE,
    joints: m1JointSpecs(o.liftVerified === true, o),
    auxServos: m1AuxServos(o),
    capabilities: {
      torqueControl: true,
      autoCalibrate: false,
      // servo khớp và lift (thanh răng, chốt hãm) không đẩy tay được khi giữ lực
      backdrivable: false,
      buses,
      hotIoTimeoutMs: M1_HOT_IO_TIMEOUT_MS,
      calibrationFormat: M1_CALIBRATION_FORMAT,
    },
    connect: (ctx) => {
      const missing = buses.filter((b) => !ctx.transports[b]);
      if (missing.length > 0) {
        return Promise.reject(
          new HalError('hal.motor_missing', `thiếu transport bus ${missing.join(', ')}`, {
            bus: missing.join(','),
          }),
        );
      }
      // số giới hạn (v0.5) chưa kiểm trên phần cứng thật: chỉ cho bus ảo (transport `fake`), chặn cổng thật trước mọi gói
      const real = Object.entries(ctx.transports).filter(([, t]) => t.kind !== 'fake');
      if (!M1_LIMITS_HARDWARE_READY && real.length > 0) {
        return Promise.reject(
          new HalError(
            'hal.config_mismatch',
            'giới hạn M1 chưa kiểm trên phần cứng thật: chỉ chạy trên bus ảo',
            { reason: 'limits_not_hardware_verified', bus: real.map(([b]) => b).join(',') },
          ),
        );
      }
      try {
        return Promise.resolve(
          new M1ArmDevice(ctx.transports, clock, { ...o, hotIoTimeoutMs: M1_HOT_IO_TIMEOUT_MS }),
        );
      } catch (e) {
        return Promise.reject(e instanceof Error ? e : new Error(String(e)));
      }
    },
    calibration: new M1Calibrate(o.paired === true),
  };
}
