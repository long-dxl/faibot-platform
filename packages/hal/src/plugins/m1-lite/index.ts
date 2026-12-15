// SPDX-License-Identifier: Apache-2.0
// Plugin Faibot M1 v0.5 bản gọn (`faibot_m1_lite`): 16 khớp theo docs/M1-LITE-lerobot.md mục 1.2, dựng từ file cấu
// hình servo (mặc định `single`, servo đơn). Chế độ trạm bàn (mục 1.3, `mode: 'tram_ban'`): loại
// `faibot_m1_lite_tram_ban`, 12 khớp tay, file `tram_ban` không có bánh và lift. Calibration theo file LeRobot chuẩn (servo B tên `<khớp>_b`, bánh kiểu
// LeKiwi, không có lift). Đế khoá (không khai `base`), lift khoá (không khai `lift`) cho tới khi robot cấp số; cổng
// phần cứng thật `M1_LITE_HARDWARE_READY` đang tắt: chỉ chạy trên bus ảo.
import paired from './layouts/paired.json' with { type: 'json' };
import single from './layouts/single.json' with { type: 'json' };

import {
  PLUGIN_API_VERSION,
  VIRTUAL_MOTOR_ID,
  type ArmPlugin,
  type BaseCapabilities,
  type JointSpec,
  type ServoRef,
} from '@faibotic/contracts';
import { FeetechCalibration } from '../../calibration.ts';
import { REAL_CLOCK, type DeviceClock } from '../../device.ts';
import { HalError } from '../../errors.ts';
import { M1LiteArmDevice, m1LiteNormOf, M1_LITE_LIFT_KEY, type M1LiteProbeId } from './device.ts';
import {
  loadM1LiteLayout,
  M1_LITE_ARM_JOINTS,
  M1_LITE_LIFT_NAME,
  M1_LITE_PAIR_B_SUFFIX,
  M1_LITE_WHEELS,
  m1LiteArmOnly,
  m1LitePhysicalServos,
  type M1LiteLayout,
} from './layout.ts';
import { M1_LITE_DEFAULT_MODE, M1_LITE_TRAM_BAN_ROBOT_TYPE, type M1LiteMode } from './mode.ts';
import {
  M1_LITE_HARDWARE_READY,
  M1_LITE_HOT_IO_TIMEOUT_MS,
  M1_LITE_ROBOT_TYPE,
  m1LiteSoftLimits,
  type M1LiteLiftOptions,
} from './spec.ts';

export * from './layout.ts';
export * from './lift.ts';
export * from './mode.ts';
export * from './spec.ts';
export {
  M1LiteArmDevice,
  M1_LITE_LIFT_KEY,
  M1_LITE_MODE_MISMATCH,
  m1LiteNormOf,
  type M1LiteDeviceOptions,
  type M1LiteProbeId,
  type M1LiteFault,
  type M1LiteLiftState,
} from './device.ts';

/**
 * Hai file mẫu, **chưa xác minh trên phần cứng** (`hardwareVerified: false`). `single`: AM-ARM200 nguyên, vai/khuỷu
 * servo đơn, bus và ID theo AlohaMini; là cấu hình mặc định (chốt servo đơn ngày 23/11/2026). `paired`: thêm
 * servo B cho vai nâng và khuỷu; tuỳ chọn đã test, không phải cấu hình mặc định. Cả hai dùng cho cả hai chế độ. JSON thô.
 */
export const M1_LITE_LAYOUT_SAMPLES: Readonly<Record<'single' | 'paired', unknown>> = {
  single,
  paired,
};

/** Tên mẫu dùng khi không chỉ định file cấu hình. */
export const M1_LITE_DEFAULT_LAYOUT_NAME = 'single';

/**
 * Nạp file cấu hình servo; không chỉ định (`undefined`) thì nạp mẫu mặc định `single`. File có chỉ định mà sai thì
 * ném `M1LiteLayoutError`, không rơi về mặc định (fail closed). `tram_ban`: khung nhìn chỉ có tay (`m1LiteArmOnly`).
 */
export function resolveM1LiteLayout(
  raw?: unknown,
  mode: M1LiteMode = M1_LITE_DEFAULT_MODE,
): M1LiteLayout {
  const full = loadM1LiteLayout(
    raw === undefined ? M1_LITE_LAYOUT_SAMPLES[M1_LITE_DEFAULT_LAYOUT_NAME] : raw,
  );
  return mode === 'tram_ban' ? m1LiteArmOnly(full) : full;
}

/** ID bánh và lift của một file (bánh theo thứ tự rồi lift), để PING dò chế độ lúc kết nối. */
export function m1LiteMobileProbe(raw?: unknown): M1LiteProbeId[] {
  const l = resolveM1LiteLayout(raw, 'di_dong');
  return [
    ...M1_LITE_WHEELS.map((w) => ({ name: w, bus: l.wheels[w]!.bus, id: l.wheels[w]!.id })),
    ...(l.lift ? [{ name: M1_LITE_LIFT_NAME, bus: l.lift.bus, id: l.lift.id }] : []),
  ];
}

/** Tuỳ chọn tạo plugin. */
export interface M1LiteOptions {
  /**
   * Chế độ robot (docs mục 1.3); vắng: `di_dong` (16 chiều, loại `faibot_m1_lite`). `tram_ban`: loại
   * `faibot_m1_lite_tram_ban`, 12 khớp tay, không nhận `base` hay `lift` (ném).
   */
  readonly mode?: M1LiteMode;
  /** File cấu hình servo (JSON đã `parse`), cùng một file cho cả hai chế độ; vắng: mẫu `single`. Sai: `M1LiteLayoutError`. */
  readonly layout?: unknown;
  readonly clock?: DeviceClock;
  /**
   * Mở đế: chỉ cho cấu hình test (bánh chế độ vận tốc, lệnh `.vel` ra Goal_Velocity 3 bánh theo động học LeKiwi). Robot
   * chưa cấp hình học, trần và gia tốc phanh nên plugin mặc định không khai (đế khoá).
   */
  readonly base?: BaseCapabilities;
  /** Mở lift: chỉ cho cấu hình test (về gốc, bộ đếm, kẹp). Robot chưa cấp số (R-1) nên mặc định không khai. */
  readonly lift?: M1LiteLiftOptions;
}

/**
 * Calibration servo (`<khớp>`, `<khớp>_b`, bánh) theo quy trình LeRobot; bánh cố định kiểu LeKiwi. Trạm bàn: chỉ
 * servo tay, cùng quy trình (mục tay của file giống hệt chế độ di động).
 */
export function createM1LiteCalibration(
  mode: M1LiteMode = M1_LITE_DEFAULT_MODE,
): FeetechCalibration {
  return new FeetechCalibration({
    messagePrefix: 'calibrate.m1lite',
    fullTurn: M1_LITE_ARM_JOINTS.filter((j) => j.endsWith('_wrist_roll')),
    fixed: mode === 'tram_ban' ? [] : [...M1_LITE_WHEELS],
    target: (d) => {
      if (!(d instanceof M1LiteArmDevice)) throw new TypeError('thiết bị không phải M1 bản gọn');
      return d.calibrationView();
    },
  });
}

/** 16 khớp theo thứ tự mục 1.2; trạm bàn: 12 khớp tay đầu, cùng thứ tự. */
export function m1LiteJointSpecs(layout: M1LiteLayout, lift?: M1LiteLiftOptions): JointSpec[] {
  const arm: JointSpec[] = M1_LITE_ARM_JOINTS.map((j) => {
    const e = layout.arm[j]!;
    const a: ServoRef = { name: j, motorId: e.a.id, model: e.a.model, bus: e.a.bus };
    return {
      name: j,
      motorId: e.a.id,
      model: e.a.model,
      norm: m1LiteNormOf(j),
      bus: e.a.bus,
      ...(e.b
        ? {
            servos: [
              a,
              {
                name: `${j}${M1_LITE_PAIR_B_SUFFIX}`,
                motorId: e.b.id,
                model: e.b.model,
                bus: e.b.bus,
                ...(e.b.sign === -1 ? { mirrored: true } : {}),
              },
            ],
          }
        : {}),
      limits: { ...m1LiteSoftLimits(j) },
    };
  });
  const base: JointSpec[] = (['x', 'y', 'theta'] as const).map((n) => ({
    name: n,
    motorId: VIRTUAL_MOTOR_ID,
    model: 'virtual',
    norm: 'degrees',
    command: 'velocity',
    key: `${n}.vel`,
  }));
  const l = layout.lift;
  if (layout.mode === 'tram_ban' || l === null) return arm;
  const liftJoint: JointSpec = {
    name: M1_LITE_LIFT_NAME,
    motorId: l.id,
    model: l.model,
    norm: 'degrees',
    bus: l.bus,
    key: M1_LITE_LIFT_KEY,
    ...(lift ? { limits: { min: lift.caps.minMm, max: lift.caps.maxMm } } : { locked: true }),
  };
  return [...arm, ...base, liftJoint];
}

/** Ba bánh: servo phụ, không thuộc khớp nào; trạm bàn: không có. */
export function m1LiteAuxServos(layout: M1LiteLayout): ServoRef[] {
  return M1_LITE_WHEELS.flatMap((w) => {
    const s = layout.wheels[w];
    return s ? [{ name: w, motorId: s.id, model: s.model, bus: s.bus }] : [];
  });
}

const positive = (v: unknown): boolean => typeof v === 'number' && Number.isFinite(v) && v > 0;

/** Kiểm tuỳ chọn lift: số không hữu hạn hay không dương thì từ chối (fail closed). */
function checkLiftOptions(o: M1LiteLiftOptions): void {
  const bad = (f: string) => {
    throw new TypeError(`tuỳ chọn lift không hợp lệ: ${f}`);
  };
  for (const f of [
    'leadMmPerRev',
    'maxSpeedMmS',
    'kpPerS',
    'homingSpeedMmS',
    'torqueLimit',
  ] as const) {
    if (!positive(o[f])) bad(f);
  }
  if (o.direction !== 1 && o.direction !== -1) bad('direction');
  if (!Number.isFinite(o.switchHeightMm)) bad('switchHeightMm');
  if (o.torqueLimit > 1000 || !Number.isInteger(o.torqueLimit)) bad('torqueLimit');
  const m = o.maxMissedReads ?? 2;
  if (!Number.isInteger(m) || m < 0 || m > 5) bad('maxMissedReads');
  for (const f of ['pollMs', 'stallMs', 'stallSteps'] as const) {
    if (o[f] !== undefined && !positive(o[f])) bad(f);
  }
  if (typeof o.homeSwitch !== 'function') bad('homeSwitch');
}

/** Tạo plugin M1 bản gọn (follower). */
export function createM1LitePlugin(o: M1LiteOptions = {}): ArmPlugin {
  const mode = o.mode ?? M1_LITE_DEFAULT_MODE;
  if (mode !== 'di_dong' && mode !== 'tram_ban') {
    throw new TypeError(`chế độ Faibot M1 bản gọn lạ: ${JSON.stringify(mode)}`);
  }
  if (mode === 'tram_ban' && (o.base || o.lift)) {
    throw new TypeError('chế độ trạm bàn không có đế và lift: không nhận tuỳ chọn base, lift');
  }
  const layout = resolveM1LiteLayout(o.layout, mode);
  if (o.lift) checkLiftOptions(o.lift);
  const clock = o.clock ?? REAL_CLOCK;
  const calibration = createM1LiteCalibration(mode);
  // ID bánh/lift trong cùng file: chỉ để PING dò lệch chế độ (cả hai chế độ)
  const probe = m1LiteMobileProbe(o.layout);
  return {
    pluginApiVersion: PLUGIN_API_VERSION,
    type: mode === 'tram_ban' ? M1_LITE_TRAM_BAN_ROBOT_TYPE : M1_LITE_ROBOT_TYPE,
    joints: m1LiteJointSpecs(layout, o.lift),
    auxServos: m1LiteAuxServos(layout),
    capabilities: {
      torqueControl: true,
      autoCalibrate: false,
      // lift có tự hãm hay không chưa biết (R-1): không coi cả robot đẩy tay được
      backdrivable: false,
      buses: [...layout.buses],
      hotIoTimeoutMs: M1_LITE_HOT_IO_TIMEOUT_MS,
      ...(o.base ? { base: o.base } : {}),
      ...(o.lift ? { lift: o.lift.caps } : {}),
      // Kẹp hai tay (cả servo B nếu có) giữ vật chặt bật bảo vệ quá tải: chỉ cảnh báo, không fault.
      stallWarnOnly: m1LitePhysicalServos(layout)
        .filter((s) => s.joint !== null && s.joint.endsWith('_gripper'))
        .map((s) => s.name),
    },
    connect: (ctx) => {
      const missing = layout.buses.filter((b) => !ctx.transports[b]);
      if (missing.length > 0) {
        return Promise.reject(
          new HalError('hal.motor_missing', `thiếu transport bus ${missing.join(', ')}`, {
            bus: missing.join(','),
          }),
        );
      }
      // cổng phần cứng thật: chặn trước mọi gói khi cờ tắt (ML.14)
      const real = Object.entries(ctx.transports).filter(([, t]) => t.kind !== 'fake');
      if (!M1_LITE_HARDWARE_READY && real.length > 0) {
        return Promise.reject(
          new HalError(
            'hal.config_mismatch',
            'Faibot M1 bản gọn chưa qua cổng phần cứng thật: chỉ chạy trên bus ảo',
            { reason: 'm1_lite_hardware_not_ready', bus: real.map(([b]) => b).join(',') },
          ),
        );
      }
      let device: M1LiteArmDevice;
      try {
        device = new M1LiteArmDevice(layout, ctx.transports, clock, {
          hotIoTimeoutMs: M1_LITE_HOT_IO_TIMEOUT_MS,
          validate: (c) => calibration.validate(c),
          ...(o.base ? { base: o.base } : {}),
          ...(o.lift ? { lift: o.lift } : {}),
        });
      } catch (e) {
        return Promise.reject(e instanceof Error ? e : new Error(String(e)));
      }
      // dò chế độ trước mọi gói khác (chỉ PING); lệch thì từ chối, runtime đóng transport
      return device.checkMode(probe).then(() => device);
    },
    calibration,
  };
}
