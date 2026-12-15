// SPDX-License-Identifier: Apache-2.0
// Thiết bị Faibot M1 v0.5 bản gọn (`faibot_m1_lite`): 16 khớp (12 khớp tay theo độ hoặc %, 3 trục đế ảo, lift theo
// mm) dựng từ file cấu hình servo. IO servo đi qua một `FeetechArmDevice` gồm mọi servo vật lý (tay, servo B, bánh,
// lift), một StsBus mỗi bus, nên dừng khẩn, tắt torque, chẩn đoán, ghi EEPROM dùng chung đường đã kiểm của SO-101.
//
// Quy tắc an toàn (mỗi quy tắc có test trong test/m1-lite-*.test.ts):
// - Đế khoá khi plugin không khai `base`: không bao giờ bật torque bánh, khoá `.vel` bị bỏ (`lastRejected`), không gói
//   nào tới bánh ngoài Torque_Enable 0 (tắt chung, quảng bá dừng khẩn). Khai `base` (chỉ khi cờ phần cứng bật hoặc mọi
//   transport là bus ảo) thì `configure` cấu hình bánh như LeKiwi và bật torque bánh với Goal_Velocity 0; `sendAction`
//   đổi `x.vel`, `y.vel`, `theta.vel` ra Goal_Velocity 3 bánh theo động học LeKiwi 0.6.1 (`omni.ts`, cùng bản với
//   runtime), kẹp `maxWheelRaw` bằng co tỉ lệ cả 3 bánh; `readState` trả vận tốc thân từ Present_Velocity 3 bánh.
// - Đế dừng: mọi đường tắt torque, lỗi chốt, ngắt, mất số đọc bánh đều ghi Goal_Velocity 0 cho bánh trước (dừng khẩn:
//   sau gói tắt torque). Bánh kẹt (bit OVERLOAD, hay có lệnh mà không quay quá `M1_LITE_WHEEL_STALL_MS`) phát hiện ở
//   `readState`: bánh về 0 và tắt torque, chốt `bus.stall` (`detail.latched = 1`) tới `clearFault`.
// - Lift khoá khi không khai `lift`: không gói nào tới lift ngoài tắt torque (tắt chung, dừng khẩn, ngắt). Khai
//   `lift`: `configure` không ghi gì lên lift; chỉ `homeLift` cấu hình và bật torque lift. Lệnh lift khi chưa về gốc:
//   `hal.lift_not_homed`, không gói nào được gửi. Mất dấu bộ đếm, dừng khẩn, tắt torque, mất nguồn, ngắt: về
//   "chưa về gốc".
// - Cặp ghép đôi: A và B cùng goal theo dấu; lệch góc, chênh tải, servo im lặng hay báo lỗi thì tắt torque cả cặp và
//   chốt `hal.pair_mismatch` tới `clearFault` (cùng luật plugin `faibot_m1` cũ, ngưỡng theo file cấu hình).
// - Servo tay im lặng hai lần đọc liền (mất nguồn), hoặc đọc thấy torque đã tắt mà thiết bị đang giữ lực (mất nguồn
//   rồi có lại): tắt torque mọi servo, chốt lỗi tới `clearFault`.
// - Dừng khẩn: đường khẩn của mọi bus song song (gói quảng bá trước), rồi mới cố gắng Goal_Velocity 0 cho bánh và
//   lift; không chờ cố gắng đó.
// - Chế độ trạm bàn (`layout.mode = 'tram_ban'`, docs mục 1.3, khung nhìn `m1LiteArmOnly`): thiết bị chỉ có 12 khớp tay,
//   `readState` trả 12 khoá, khoá `.vel` hay lift là khoá lạ (`hal.motor_missing`), không gói nào đọc, ghi hay đồng bộ
//   tới ID bánh/lift (dừng khẩn vẫn là gói quảng bá 254, đọc lại chỉ ID tay). Ngoại lệ duy nhất: `checkMode` lúc kết
//   nối PING các ID bánh/lift để phát hiện chọn sai chế độ.
import type {
  ArmDevice,
  BaseCapabilities,
  Diagnostic,
  EmergencyTorqueReport,
  JointSpec,
  LeRobotCalibration,
  Normalizer,
  NormMode,
  Reg,
  SerialTransport,
} from '@faibotic/contracts';
import { BASE_VELOCITY_KEYS, FEETECH_ERROR_BIT } from '@faibotic/contracts';
import { BusError } from '@faibotic/feetech';
import { v0_6_1 } from '@faibotic/lerobot-compat';
import type { CalibrationTarget } from '../../calibration.ts';
import { FeetechArmDevice, REAL_CLOCK, type DeviceClock } from '../../device.ts';
import { HalError } from '../../errors.ts';
import {
  bodyToWheelRaw,
  wheelRawToBody,
  wheelSaturationScale,
  type BodyVelocity,
} from '../../omni.ts';
import {
  M1_LITE_ARM_JOINTS,
  M1_LITE_ARM_JOINT_NAMES,
  M1_LITE_SIDES,
  M1_LITE_LIFT_NAME,
  m1LiteCalibrationServos,
  m1LitePairs,
  m1LitePhysicalServos,
  type M1LiteLayout,
  type ServoPair,
} from './layout.ts';
import type { M1LiteMode } from './mode.ts';
import {
  clampLiftTarget,
  LiftCounter,
  liftVelocityMmS,
  liftVelocityRaw,
  type LiftClamp,
  type LiftTrackLoss,
} from './lift.ts';
import {
  M1_LITE_HARDWARE_READY,
  M1_LITE_MODEL_NUMBERS,
  M1_LITE_RESOLUTION,
  M1_LITE_STEPS_PER_REV,
  M1_LITE_TORQUE_CHECK_EVERY,
  M1_LITE_WHEEL_STALL_MIN_CMD,
  M1_LITE_WHEEL_STALL_MS,
  M1_LITE_WHEEL_STALL_STILL,
  M1_LITE_LIFT_STALL_MIN_MMS,
  M1_LITE_LIFT_STALL_MS,
  M1_LITE_LIFT_STALL_RATIO,
  M1_LITE_LIFT_STALL_STILL_MMS,
  M1_LITE_LIFT_STALL_GRACE_MS,
  M1_LITE_WHEEL_TORQUE_LIMIT,
  m1LiteClampArm,
  m1LiteSoftLimits,
  type M1LiteLiftOptions,
} from './spec.ts';

/** Khoá độ cao lift trong state/action. */
export const M1_LITE_LIFT_KEY = `${M1_LITE_LIFT_NAME}.height_mm`;

/** Chế độ vận tốc của STS (`OperatingMode.VELOCITY` của LeRobot). */
const MODE_VELOCITY = 1;
const PHASE_ANGLE_FEEDBACK = 0x10;

/** Quy đổi của một servo tay. */
export function m1LiteNormOf(joint: string): NormMode {
  return joint.endsWith('_gripper') ? 'range_0_100' : 'degrees';
}

/** Tuỳ chọn thiết bị (plugin đặt). */
export interface M1LiteDeviceOptions {
  readonly hotIoTimeoutMs?: number;
  /** Kiểm calibration (`CalibrationProcedure.validate` của plugin). */
  readonly validate?: (c: LeRobotCalibration) => readonly Diagnostic[];
  /**
   * Có thì đế mở (chỉ cấu hình test hiện nay). `wheels` phải đúng 3 bánh của file cấu hình; cờ phần cứng tắt mà có
   * transport không phải bus ảo thì từ chối (fail closed).
   */
  readonly base?: BaseCapabilities;
  /** Có thì lift mở (chỉ cấu hình test hiện nay). */
  readonly lift?: M1LiteLiftOptions;
  /** Sai số cho phép khi bật torque mà tay ngoài giới hạn mềm (độ), mặc định 1. */
  readonly softLimitTolDeg?: number;
}

/** Một ID dò lúc kết nối. */
export interface M1LiteProbeId {
  /** Tên servo (`base_left_wheel`, `lift_axis`...). */
  readonly name: string;
  readonly bus: string;
  readonly id: number;
}

/**
 * Mã `detail.reason` của `hal.config_mismatch` khi chế độ chọn lệch phần cứng trên bus; `detail.mode` là chế độ đã
 * chọn, `detail.suggested_mode` là chế độ đúng (vắng khi chỉ thấy một phần), `detail.found`/`detail.missing` là tên
 * servo bánh/lift (phân cách bởi dấu phẩy).
 */
export const M1_LITE_MODE_MISMATCH = 'm1_lite_mode_mismatch';

/** Trạng thái lift. `locked`: plugin không khai `lift`. */
export type M1LiteLiftState = 'locked' | 'unhomed' | 'homing' | 'homed';

/** Lỗi đang chốt của thiết bị. */
export interface M1LiteFault {
  readonly code:
    'hal.pair_mismatch' | 'hal.motor_missing' | 'hal.torque_enable_failed' | 'bus.stall';
  /**
   * `position`, `load`, `silent`, `status` (cặp); `power_silent`, `power_cycle` (mất nguồn); `wheel_overload` (bánh
   * báo OVERLOAD), `wheel_stall` (bánh có lệnh mà không quay); `lift_overload`, `lift_stall` (lift đã về gốc báo
   * OVERLOAD, hay có lệnh mà không đi: kẹt hay chạm cữ giữa phiên).
   */
  readonly reason: string;
  /** Khớp ghép đôi đã dừng (lỗi cặp). */
  readonly joints: readonly string[];
  /** Servo liên quan. */
  readonly servos: readonly string[];
  readonly diffDeg: number;
  /** Đọc lại thấy đã tắt torque; `false` thì đã đi đường khẩn. */
  readonly confirmed: boolean;
  readonly message: string;
}

interface ArmJoint {
  readonly joint: string;
  readonly a: string;
  readonly b: string | null;
  readonly sign: 1 | -1;
  readonly bus: string;
}

const ZERO_BODY: BodyVelocity = { x: 0, y: 0, theta: 0 };

const isFatal = (e: unknown): boolean =>
  e instanceof BusError &&
  (e.code === 'bus.halted' || e.code === 'bus.disconnected' || e.code === 'bus.port_closed');

/** Tay M1 bản gọn đã kết nối. */
export class M1LiteArmDevice implements ArmDevice {
  readonly layout: M1LiteLayout;
  private readonly io: FeetechArmDevice;
  private readonly arm: readonly ArmJoint[];
  private readonly pairs: readonly ServoPair[];
  /** Servo đọc vị trí của tay (A, B) theo bus. */
  private readonly armByBus: ReadonlyMap<string, readonly string[]>;
  /** Bus của từng servo vật lý (tay, bánh, lift). */
  private readonly busOf: ReadonlyMap<string, string>;
  private readonly armServos: readonly string[];
  private readonly pairServos: readonly string[];
  private readonly wheels: readonly string[];
  /** Ba bánh theo thứ tự `base.wheels` (thứ tự của động học); `null` khi đế khoá. */
  private readonly wheelOrder: readonly string[] | null;
  /** Bánh theo bus (đọc Present_Velocity một SYNC_READ mỗi bus). */
  private readonly wheelsByBus: ReadonlyMap<string, readonly string[]>;
  private readonly calNames: readonly string[];
  private readonly calJoints: readonly JointSpec[];
  private readonly base: BaseCapabilities | undefined;
  private readonly liftOpts: M1LiteLiftOptions | undefined;
  private readonly hotIoTimeoutMs: number | undefined;
  private readonly softTol: number;
  private normCache: { cal: LeRobotCalibration; norm: Normalizer } | null = null;

  /** Lỗi đang chốt; khác `null` thì không nhận lệnh, không bật torque tới `clearFault()`. */
  fault: M1LiteFault | null = null;
  /** Lệch góc gần nhất của từng cặp (độ, khung khớp). */
  readonly pairDiffDeg: Record<string, number> = {};
  /** Chênh tải tương đối gần nhất của từng cặp. */
  readonly pairLoadRatio: Record<string, number> = {};
  private readonly pairBad: Record<string, number> = {};
  private rejected: string[] = [];
  private clamped: string[] = [];
  /** Góc khớp tay đọc được gần nhất (độ LeRobot, khoá `arm_<bên>_<khớp>`): nền cho kẹp ghép khi lệnh thiếu khớp. */
  private armSeen: Record<string, number> = {};
  /** Đích khớp tay đã gửi từ lần bật torque gần nhất (sau kẹp); ưu tiên hơn `armSeen` khi kẹp ghép. */
  private armGoal: Record<string, number> = {};
  /** Tay đang giữ lực (sau `setTorque(true)` thành công). */
  private armOn = false;
  /** Bánh đang bật torque (đế mở, `configure` xong). */
  private wheelsOn = false;
  /** Goal_Velocity đã gửi gần nhất của từng bánh (thứ tự `wheelOrder`). */
  private wheelGoal: number[] = [0, 0, 0];
  /** Vận tốc lift đã lệnh gần nhất (mm/s theo chiều độ cao, trước `direction`); 0 khi dừng hay chưa về gốc. */
  private liftCmdMmS = 0;
  /** Lần đọc độ cao lift trước (để xét lift kẹt) và mốc bắt đầu chuỗi lần đọc "có lệnh mà không đi". */
  private liftPrev: { at: number; mm: number } | null = null;
  private liftStillSince: number | null = null;
  /** Lệnh lift giữ cùng chiều (khác 0) từ lúc này; đổi chiều hay về 0 thì đặt lại. */
  private liftCmdSince: number | null = null;
  /** Lúc bánh bắt đầu "có lệnh mà không quay" (ms); `null` khi không. */
  private wheelStillSince: (number | null)[] = [null, null, null];
  private reads = 0;

  private liftStateValue: M1LiteLiftState;
  private readonly counter: LiftCounter | null;
  private liftZero = 0;
  private liftClamp: LiftClamp | null = null;
  /** Cố gắng Goal_Velocity 0 sau lần dừng khẩn gần nhất (test chờ được). */
  velocityStop: Promise<boolean> | null = null;

  constructor(
    layout: M1LiteLayout,
    transports: Readonly<Record<string, SerialTransport>>,
    clock: DeviceClock = REAL_CLOCK,
    o: M1LiteDeviceOptions = {},
  ) {
    this.layout = layout;
    if (o.lift && !layout.lift) {
      throw new TypeError('chế độ trạm bàn không có lift: không mở lift được');
    }
    const physical = m1LitePhysicalServos(layout);
    const specs: JointSpec[] = physical.map((s) => ({
      name: s.name,
      motorId: s.id,
      model: s.model,
      bus: s.bus,
      norm:
        s.role === 'wheel'
          ? 'range_m100_100'
          : s.joint !== null
            ? m1LiteNormOf(s.joint)
            : 'degrees',
    }));
    this.calNames = m1LiteCalibrationServos(layout).map((s) => s.name);
    this.calJoints = specs.filter((j) => this.calNames.includes(j.name));
    this.io = new FeetechArmDevice(specs, transports, clock, {
      calibrated: this.calNames,
      resolution: M1_LITE_RESOLUTION,
      modelNumbers: M1_LITE_MODEL_NUMBERS,
      ...(o.hotIoTimeoutMs !== undefined ? { hotIoTimeoutMs: o.hotIoTimeoutMs } : {}),
      ...(o.validate ? { validate: o.validate } : {}),
    });
    this.pairs = m1LitePairs(layout);
    this.arm = M1_LITE_ARM_JOINTS.map((j) => {
      const e = layout.arm[j]!;
      return {
        joint: j,
        a: j,
        b: e.b ? this.pairs.find((p) => p.joint === j)!.b.name : null,
        sign: e.b?.sign ?? 1,
        bus: e.a.bus,
      };
    });
    this.armServos = physical
      .filter((s) => s.role === 'arm' || s.role === 'pair_b')
      .map((s) => s.name);
    const byBus = new Map<string, string[]>();
    for (const s of physical) {
      if (s.role !== 'arm' && s.role !== 'pair_b') continue;
      byBus.set(s.bus, [...(byBus.get(s.bus) ?? []), s.name]);
    }
    this.armByBus = byBus;
    this.busOf = new Map(physical.map((s) => [s.name, s.bus]));
    this.pairServos = this.pairs.flatMap((p) => [p.a.name, p.b.name]);
    this.wheels = physical.filter((s) => s.role === 'wheel').map((s) => s.name);
    for (const p of this.pairs) this.pairBad[p.joint] = 0;
    if (o.base) {
      const names = o.base.wheels.map((w) => w.servo);
      if (
        names.length !== this.wheels.length ||
        new Set(names).size !== names.length ||
        names.some((n) => !this.wheels.includes(n))
      ) {
        throw new TypeError(`base.wheels phải là đúng 3 bánh ${this.wheels.join(', ')}`);
      }
      const real = Object.entries(transports).filter(([, t]) => t.kind !== 'fake');
      if (!M1_LITE_HARDWARE_READY && real.length > 0) {
        throw new HalError('hal.config_mismatch', 'đế chỉ mở trên bus ảo khi cờ phần cứng tắt', {
          reason: 'm1_lite_hardware_not_ready',
          bus: real.map(([b]) => b).join(','),
        });
      }
      const wb = new Map<string, string[]>();
      for (const n of names) {
        const bus = physical.find((s) => s.name === n)!.bus;
        wb.set(bus, [...(wb.get(bus) ?? []), n]);
      }
      this.wheelOrder = names;
      this.wheelsByBus = wb;
    } else {
      this.wheelOrder = null;
      this.wheelsByBus = new Map();
    }
    this.base = o.base;
    this.liftOpts = o.lift;
    this.hotIoTimeoutMs = o.hotIoTimeoutMs;
    this.softTol = o.softLimitTolDeg ?? 1;
    if (o.lift) {
      const fastest = Math.max(o.lift.maxSpeedMmS, o.lift.homingSpeedMmS);
      this.counter = new LiftCounter(
        o.lift.maxMissedReads ?? 2,
        (fastest * M1_LITE_STEPS_PER_REV) / o.lift.leadMmPerRev / 1000,
      );
      this.liftStateValue = 'unhomed';
    } else {
      this.counter = null;
      this.liftStateValue = 'locked';
    }
  }

  /** Đồng hồ của thiết bị. */
  get clock(): DeviceClock {
    return this.io.clock;
  }

  /** Chế độ robot của file cấu hình. */
  get mode(): M1LiteMode {
    return this.layout.mode;
  }

  /**
   * Dò chế độ lúc kết nối (docs mục 1.3 điều 2), trước mọi gói khác: PING các ID bánh và lift của file cấu hình
   * (`probe`, cả hai chế độ), không ghi gì; trạm bàn không gửi gói nào khác tới các ID đó. Lệch thì
   * `hal.config_mismatch` (`reason` `M1_LITE_MODE_MISMATCH`, `mode`, `found`, `missing` là tên servo phân cách bởi dấu
   * phẩy, cùng khoá với plugin Python): `di_dong` không thấy bánh/lift nào → `suggested_mode: 'tram_ban'`; `tram_ban`
   * thấy bất kỳ → `suggested_mode: 'di_dong'`; `di_dong` thấy một phần → không gợi ý (kiểm dây, nguồn). Không tự đổi
   * chế độ, vì đổi âm thầm làm sai dataset. ID trên bus thiết bị không có thì bỏ qua.
   */
  async checkMode(probe: readonly M1LiteProbeId[]): Promise<void> {
    const mode = this.layout.mode;
    const ids = probe.filter((p) => this.layout.buses.includes(p.bus));
    if (ids.length === 0) return;
    const found: string[] = [];
    const missing: string[] = [];
    for (const bus of this.layout.buses) {
      const on = ids.filter((p) => p.bus === bus);
      if (on.length === 0) continue;
      const got = new Set(
        await this.io.pingIds(
          bus,
          on.map((p) => p.id),
        ),
      );
      for (const p of on) (got.has(p.id) ? found : missing).push(p.name);
    }
    let suggested: M1LiteMode | null = null;
    let why: string;
    if (mode === 'di_dong' && missing.length > 0) {
      if (found.length === 0) {
        suggested = 'tram_ban';
        why = `chọn robot di động nhưng không thấy bánh và lift trên bus (${missing.join(', ')}): có thể đây là trạm bàn`;
      } else {
        why = `chọn robot di động, thấy ${found.join(', ')} nhưng thiếu ${missing.join(', ')}: kiểm dây và nguồn`;
      }
    } else if (mode === 'tram_ban' && found.length > 0) {
      suggested = 'di_dong';
      why = `chọn trạm bàn nhưng thấy servo đế/lift trên bus (${found.join(', ')}): có thể trạm đang lắp trên đế`;
    } else return;
    throw new HalError('hal.config_mismatch', why, {
      reason: M1_LITE_MODE_MISMATCH,
      mode,
      ...(suggested ? { suggested_mode: suggested } : {}),
      found: found.join(','),
      missing: missing.join(','),
    });
  }

  /** Trạng thái lift. */
  get liftState(): M1LiteLiftState {
    return this.liftStateValue;
  }

  /**
   * Lift đã về gốc và còn gốc (C4 `liftHomed`): `false` khi lift khoá, chưa về gốc, đang về gốc, hay đã mất gốc vì
   * mất dấu bộ đếm, lỗi chốt, dừng khẩn, tắt torque, mất nguồn, ngắt. Đồng bộ, không IO.
   */
  liftHomed(): boolean {
    return this.liftStateValue === 'homed';
  }

  /**
   * Độ cao lift (mm) theo lần đọc tốt gần nhất. Lift khoá (không khai `lift`): hằng 0, như plugin Python ghi 0.0 (cột
   * lift của dataset và state policy là 0). Lift mở mà chưa về gốc, đang về gốc hay mất gốc: `NaN` (độ cao không tin
   * được; runtime chặn ghi và policy bằng `hal.lift_not_homed`).
   */
  get liftHeightMm(): number {
    if (this.liftStateValue === 'locked') return 0;
    if (this.liftStateValue !== 'homed' || !this.counter || !this.liftOpts) return Number.NaN;
    const o = this.liftOpts;
    return (
      o.switchHeightMm +
      ((this.counter.count - this.liftZero) * o.direction * o.leadMmPerRev) / M1_LITE_STEPS_PER_REV
    );
  }

  /** Kẹp đích lift ở lệnh gần nhất (`hal.lift_limit` khi `clampedBy` khác `null`). */
  get lastLiftClamp(): LiftClamp | null {
    return this.liftClamp;
  }

  /** Bánh đang bật torque. */
  get wheelsEnabled(): boolean {
    return this.wheelsOn;
  }

  lastRejected(): readonly string[] {
    return this.rejected;
  }

  /** Khoá bị kẹp ở lệnh `sendAction` gần nhất. */
  lastClamped(): readonly string[] {
    return this.clamped;
  }

  // ---------- quy đổi ----------

  private norm(): Normalizer | null {
    const cal = this.io.currentCalibration;
    if (!cal) return null;
    if (this.normCache?.cal !== cal) {
      this.normCache = {
        cal,
        norm: v0_6_1.createNormalizer({
          calibration: cal,
          motors: Object.fromEntries(
            this.calJoints.map((j) => [j.name, { id: j.motorId, model: j.model, norm: j.norm }]),
          ),
          resolution: M1_LITE_RESOLUTION,
        }),
      };
    }
    return this.normCache.norm;
  }

  private requireNorm(action: string): Normalizer {
    const n = this.norm();
    if (!n) throw new HalError('hal.not_calibrated', `${action}: M1 bản gọn chưa có calibration`);
    return n;
  }

  /** Giá trị khớp (khung khớp) từ số thô của A và B. */
  private jointValues(
    norm: Normalizer,
    raw: Readonly<Record<string, number>>,
  ): { q: Record<string, number>; diff: Record<string, number> } {
    const q: Record<string, number> = {};
    const diff: Record<string, number> = {};
    for (const j of this.arm) {
      const va = norm.toUser(j.a, raw[j.a]!);
      if (j.b === null) {
        q[j.joint] = va;
        continue;
      }
      const vb = j.sign * norm.toUser(j.b, raw[j.b]!);
      q[j.joint] = 0.5 * (va + vb);
      diff[j.joint] = Math.abs(va - vb);
    }
    return { q, diff };
  }

  // ---------- lỗi chốt ----------

  private faultError(f: M1LiteFault, action: string): HalError | BusError {
    const detail = {
      joint: f.joints.join(','),
      motor: (f.joints.length > 0 ? f.joints : f.servos).join(','),
      diffDeg: f.diffDeg,
      reason: f.reason,
      confirmed: f.confirmed ? 1 : 0,
    };
    // Bánh kẹt: mã của byte trạng thái OVERLOAD; `latched` báo runtime đây là lỗi thiết bị tự chốt.
    if (f.code === 'bus.stall') {
      return new BusError(f.code, `${action}: ${f.message}`, { ...detail, latched: 1 });
    }
    return new HalError(f.code, `${action}: ${f.message}`, detail);
  }

  private requireNoFault(action: string): void {
    if (this.fault !== null) throw this.faultError(this.fault, action);
  }

  private setFault(
    code: M1LiteFault['code'],
    reason: string,
    joints: readonly string[],
    servos: readonly string[],
    confirmed: boolean,
    why: string,
  ): void {
    const prev = this.fault;
    this.fault = {
      code: prev?.code ?? code,
      reason: prev?.reason ?? reason,
      joints: [...new Set([...(prev?.joints ?? []), ...joints])],
      servos: [...new Set([...(prev?.servos ?? []), ...servos])],
      diffDeg: Math.max(prev?.diffDeg ?? 0, ...joints.map((j) => this.pairDiffDeg[j] ?? 0)),
      confirmed: (prev?.confirmed ?? true) && confirmed,
      message: prev ? `${prev.message}; ${why}` : why,
    };
  }

  /** Tắt torque cả cặp, đọc lại; không được thì đường khẩn mọi servo. Chốt `hal.pair_mismatch`. Không ném. */
  private async latchPairs(joints: readonly string[], reason: string, why: string): Promise<void> {
    // Lỗi chốt chặn mọi `sendAction` sau đó: bánh đang chạy sẽ giữ Goal_Velocity cuối nếu không dừng ở đây.
    await this.zeroWheels();
    const names = joints.flatMap((j) => {
      const p = this.pairs.find((x) => x.joint === j)!;
      return [p.a.name, p.b.name];
    });
    let confirmed: boolean;
    try {
      await this.io.writeRaw('Torque_Enable', Object.fromEntries(names.map((n) => [n, 0])));
      const t = await this.io.readRaw('Torque_Enable', names);
      confirmed = names.every((n) => t[n] === 0);
    } catch {
      confirmed = false;
    }
    if (!confirmed) {
      this.armOff();
      this.wheelsOn = false;
      this.liftUnhome();
      await this.io.emergencyTorqueOff();
    } else if (this.liftStateValue !== 'locked') {
      // Lỗi chốt chặn mọi `sendAction` sau đó: lift đang chạy vận tốc sẽ giữ Goal_Velocity cuối nếu không dừng ở đây.
      this.liftUnhome();
      await this.liftOff();
    }
    this.setFault('hal.pair_mismatch', reason, joints, names, confirmed, why);
  }

  /** Mất nguồn servo: tắt torque mọi servo (không được thì đường khẩn), lift về chưa về gốc, chốt lỗi. Không ném. */
  private async latchPower(
    code: 'hal.motor_missing' | 'hal.torque_enable_failed',
    reason: string,
    servos: readonly string[],
    why: string,
  ): Promise<void> {
    this.armOff();
    this.wheelsOn = false;
    this.liftUnhome();
    const confirmed = await this.forceAllOff();
    this.setFault(code, reason, [], servos, confirmed, why);
  }

  /** Tắt torque mọi servo rồi đọc lại; còn bật hay lỗi thì đường khẩn. `true` khi đọc lại xác nhận tắt. */
  private async forceAllOff(): Promise<boolean> {
    await this.zeroWheels();
    try {
      await this.io.setTorque(false);
      if (!(await this.io.readTorque())) return true;
    } catch {
      // rơi xuống đường khẩn
    }
    await this.io.emergencyTorqueOff();
    return false;
  }

  /**
   * Goal_Velocity 0 cho ba bánh khi đế mở (đế khoá: không gói nào); quên lệnh bánh đã gửi. Cố gắng, không ném;
   * `true` khi gói đã giao cho bus.
   */
  private async zeroWheels(): Promise<boolean> {
    if (!this.base) return true;
    this.wheelGoal = [0, 0, 0];
    this.wheelStillSince = [null, null, null];
    try {
      await this.io.writeRaw('Goal_Velocity', Object.fromEntries(this.wheels.map((n) => [n, 0])));
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Bánh kẹt: Goal_Velocity 0, tắt torque ba bánh, đọc lại; không được thì đường khẩn mọi servo. Lift đang chạy thì
   * dừng và về "chưa về gốc" (lỗi chốt chặn lệnh sau). Chốt `bus.stall`. Không ném.
   */
  private async latchWheels(servos: readonly string[], reason: string, why: string): Promise<void> {
    this.wheelsOn = false;
    let confirmed = await this.zeroWheels();
    if (confirmed) {
      try {
        await this.io.writeRaw('Torque_Enable', Object.fromEntries(this.wheels.map((n) => [n, 0])));
        const t = await this.io.readRaw('Torque_Enable', this.wheels);
        confirmed = this.wheels.every((n) => t[n] === 0);
      } catch {
        confirmed = false;
      }
    }
    if (!confirmed) {
      this.armOff();
      this.liftUnhome();
      await this.io.emergencyTorqueOff();
    } else if (this.liftStateValue !== 'locked') {
      this.liftUnhome();
      await this.liftOff();
    }
    this.setFault('bus.stall', reason, [], servos, confirmed, why);
  }

  /**
   * Lift kẹt hay chạm cữ giữa phiên (đã về gốc): Goal_Velocity 0 và GIỮ torque lift (tắt torque có thể làm lift rơi khi
   * cơ cấu không tự hãm, câu R-1); chỉ khi plugin khai `lift.selfLocking` mới tắt torque lift như kẹt lúc về gốc. Lift
   * về "chưa về gốc", bánh về 0 (lỗi chốt chặn mọi lệnh sau, bánh không được giữ Goal_Velocity cuối); đọc lại, không
   * được thì đường khẩn mọi servo. Chốt `bus.stall`
   * (`detail.reason`: `lift_overload`, `lift_stall`). Tay giữ lực, runtime giữ vị trí rồi tắt theo hạn giữ. Không ném.
   */
  private async latchLift(reason: 'lift_overload' | 'lift_stall', why: string): Promise<void> {
    const name = M1_LITE_LIFT_NAME;
    let confirmed = await this.zeroWheels();
    const selfLocking = this.liftOpts?.selfLocking === true;
    this.liftUnhome();
    if (selfLocking) {
      await this.liftOff();
      try {
        confirmed = confirmed && (await this.io.readRaw('Torque_Enable', [name]))[name] === 0;
      } catch {
        confirmed = false;
      }
    } else {
      // Không biết lift tự hãm (R-1): giữ torque, chỉ ngừng đẩy. Tắt torque có thể làm lift rơi.
      try {
        await this.io.writeOne('Goal_Velocity', name, 0);
        confirmed = confirmed && (await this.io.readRaw('Goal_Velocity', [name]))[name] === 0;
      } catch {
        confirmed = false;
      }
    }
    if (!confirmed) {
      this.armOff();
      this.wheelsOn = false;
      await this.io.emergencyTorqueOff();
    }
    this.setFault('bus.stall', reason, [], [name], confirmed, why);
  }

  /**
   * Xoá chốt lỗi và bộ đếm cặp; không IO, không bật lại torque. Không xác nhận cặp hết lệch hay servo có nguồn lại:
   * `setTorque(true)` đọc lại mọi servo tay trước khi bật.
   */
  clearFault(): void {
    this.fault = null;
    for (const k of Object.keys(this.pairBad)) this.pairBad[k] = 0;
  }

  // ---------- đọc ----------

  /**
   * Gom tên servo theo bus (giữ thứ tự bus của file cấu hình).
   */
  private groupByBus(names: readonly string[]): Map<string, string[]> {
    const out = new Map<string, string[]>();
    for (const b of this.layout.buses) {
      const on = names.filter((n) => this.busOf.get(n) === b);
      if (on.length > 0) out.set(b, on);
    }
    return out;
  }

  /**
   * Chạy `fn` song song trên từng bus (mỗi bus một cổng, một `StsBus` riêng; không bus nào có hai lệnh cùng lúc), chờ
   * đủ mọi bus rồi mới xét lỗi, để không bus nào còn lệnh dở khi đường chốt lỗi (ghi torque, dừng khẩn) chạy. Lỗi
   * link (`isFatal`) của bất kỳ bus nào thắng: ném ngay, `readState` đưa bánh và lift về 0. Còn lại: lỗi của bus đầu
   * tiên theo thứ tự cấu hình đi qua `onError` (chốt servo im lặng), như khi đọc lần lượt.
   */
  private async perBus<T>(
    groups: ReadonlyMap<string, readonly string[]>,
    fn: (bus: string, names: readonly string[]) => Promise<T>,
    onError: (e: unknown, bus: string, names: readonly string[]) => Promise<unknown>,
  ): Promise<Map<string, T>> {
    const entries = [...groups];
    const res = await Promise.allSettled(entries.map(([b, n]) => fn(b, n)));
    const fatal = res.find((r) => r.status === 'rejected' && isFatal(r.reason));
    if (fatal) throw (fatal as PromiseRejectedResult).reason;
    const out = new Map<string, T>();
    for (let i = 0; i < entries.length; i++) {
      const r = res[i]!;
      const [bus, names] = entries[i]!;
      if (r.status === 'rejected') throw await onError(r.reason, bus, names);
      out.set(bus, r.value);
    }
    return out;
  }

  /** Đọc thô một thanh ghi nóng trên một bus; hỏng thì đọc lại ngay một lần (lỗi link thì không). */
  private async readHot(reg: Reg, names: readonly string[]): Promise<Record<string, number>> {
    try {
      return await this.io.readRaw(reg, names, 0, this.hotIoTimeoutMs);
    } catch (first) {
      if (isFatal(first)) throw first;
      return this.io.readRaw(reg, names, 0, this.hotIoTimeoutMs);
    }
  }

  /**
   * Đọc vị trí servo tay, một SYNC_READ mỗi bus, các bus song song. Vòng nóng (`hot`): hỏng thì đọc lại ngay một
   * lần, vẫn hỏng thì xử như servo im lặng. `now` (bật torque): thử lại theo mặc định của bus. Servo im lặng thuộc
   * cặp: chốt cặp, `hal.pair_mismatch`; servo đơn: mất nguồn, chốt, `hal.motor_missing`.
   *
   * Vòng nóng khi lift đã về gốc: vị trí lift đi chung SYNC_READ đầu tiên của bus lift (bớt một lượt trên bus đông
   * nhất). Lần đó hỏng (lift hay servo tay im lặng: servo trả lời theo thứ tự, mất một gói là mất mọi gói sau) thì
   * lift tính là lỡ một gói, lần đọc lại chỉ gồm servo tay, nên lift im lặng không bao giờ thành lỗi servo tay; servo
   * tay im lặng vẫn được xét đúng như cũ bằng lần đọc lại đó.
   */
  private async readArm(
    mode: 'hot' | 'now',
  ): Promise<{ arm: Record<string, number>; lift: number | null }> {
    const liftOn = mode === 'hot' && this.liftStateValue === 'homed' && this.counter !== null;
    const liftBus = this.layout.lift?.bus ?? '';
    let lift: number | null = null;
    const read = async (bus: string, names: readonly string[]) => {
      if (mode === 'now') return this.io.readRaw('Present_Position', names);
      if (liftOn && bus === liftBus) {
        try {
          const r = await this.io.readRaw(
            'Present_Position',
            [...names, M1_LITE_LIFT_NAME],
            0,
            this.hotIoTimeoutMs,
          );
          lift = r[M1_LITE_LIFT_NAME]!;
          delete r[M1_LITE_LIFT_NAME];
          return r;
        } catch (first) {
          if (isFatal(first)) throw first;
          return this.io.readRaw('Present_Position', names, 0, this.hotIoTimeoutMs);
        }
      }
      return this.readHot('Present_Position', names);
    };
    const groups = new Map(this.armByBus);
    if (liftOn && !groups.has(liftBus)) groups.set(liftBus, []);
    const got = await this.perBus(groups, read, (e, bus, names) => this.silentError(e, bus, names));
    const arm: Record<string, number> = {};
    for (const r of got.values()) Object.assign(arm, r);
    return { arm, lift };
  }

  private async silentError(e: unknown, bus: string, names: readonly string[]): Promise<unknown> {
    if (isFatal(e) || !(e instanceof BusError) || typeof e.detail['missing'] !== 'string') return e;
    const ids = e.detail['missing'].split(',').map(Number);
    const phys = m1LitePhysicalServos(this.layout);
    const silent = names.filter((n) =>
      phys.some((s) => s.name === n && s.bus === bus && ids.includes(s.id)),
    );
    if (silent.length === 0) return e;
    const off = new Set(this.fault?.joints ?? []);
    const hitPairs = this.pairs
      .filter((p) => silent.includes(p.a.name) || silent.includes(p.b.name))
      .map((p) => p.joint)
      .filter((j) => !off.has(j));
    if (hitPairs.length > 0) {
      await this.latchPairs(hitPairs, 'silent', `servo không trả lời: ${silent.join(', ')}`);
    }
    const single = silent.filter((n) => !this.pairServos.includes(n));
    if (single.length > 0) {
      await this.latchPower(
        'hal.motor_missing',
        'power_silent',
        single,
        `servo không trả lời (mất nguồn?): ${single.join(', ')}`,
      );
    }
    return this.faultError(this.fault!, 'đọc');
  }

  /**
   * Đọc trạng thái 16 khoá theo thứ tự khớp: 12 khớp tay (độ, %), `x.vel`, `y.vel`, `theta.vel` (đế mở và bánh bật:
   * vận tốc thân từ Present_Velocity 3 bánh, động học ngược LeKiwi; khác: 0), `lift_axis.height_mm` (`liftHeightMm`: 0 khi lift khoá; `NaN` khi lift mở mà chưa về gốc hay đang về gốc: độ cao không tin được).
   * Giám sát cặp như plugin cũ (lệch góc hoặc chênh tải `faultCycles` lần liên tiếp); lần đọc vừa chốt lỗi thì ném.
   * Đang giữ lực thì cứ `M1_LITE_TORQUE_CHECK_EVERY` lần đọc thêm Torque_Enable: servo đã tắt (mất nguồn rồi có
   * lại) thì chốt `hal.torque_enable_failed` (lần đó bỏ đọc tải cặp). Các bus đọc song song (hạn nóng tính cho cả
   * lần đọc). Lift đã về gốc: vị trí lift đi chung SYNC_READ vị trí tay của bus lift (không thử lại), cập nhật
   * bộ đếm; mất dấu thì tắt lift, về "chưa về gốc", ném `hal.lift_not_homed`. Bánh bật: đọc Present_Velocity (một
   * SYNC_READ mỗi bus, hỏng thì đọc lại một lần); vẫn hỏng thì Goal_Velocity 0 cho bánh rồi ném (bánh im lặng: chốt
   * như servo mất nguồn); bánh kẹt thì chốt `bus.stall` và ném.
   */
  async readState(): Promise<Record<string, number>> {
    try {
      return await this.readStateInner();
    } catch (e) {
      await this.stopMotionOnFatal(e);
      throw e;
    }
  }

  /**
   * Lỗi link (một bus mất, cổng đóng, bus dừng khẩn) giữa lúc đọc hay ghi tay: bus còn sống có thể đang chở bánh và
   * lift đang chạy vận tốc. Cố gắng đưa Goal_Velocity bánh và lift về 0 qua bus còn sống trước khi ném lỗi. Không ném.
   */
  private async stopMotionOnFatal(e: unknown): Promise<void> {
    if (!isFatal(e)) return;
    await this.zeroWheels();
    if (this.liftStateValue !== 'locked') {
      this.liftCmdMmS = 0;
      try {
        await this.io.writeOne('Goal_Velocity', M1_LITE_LIFT_NAME, 0);
      } catch {
        // bus của lift đã mất: không còn đường gửi
      }
    }
  }

  private async readStateInner(): Promise<Record<string, number>> {
    const norm = this.requireNorm('readState');
    const before = this.fault;
    const { arm: raw, lift } = await this.readArm('hot');
    const liftAt = this.clock.now();
    const status = this.io.lastStatus();
    const latched = new Set(this.fault?.joints ?? []);
    const erring = this.pairs
      .filter((p) => (status[p.a.name] ?? 0) !== 0 || (status[p.b.name] ?? 0) !== 0)
      .map((p) => p.joint)
      .filter((j) => !latched.has(j));
    if (erring.length > 0) await this.latchPairs(erring, 'status', 'servo của cặp báo lỗi');
    const { q, diff } = this.jointValues(norm, raw);
    this.noteArmSeen(q);
    // Lần đọc có kiểm Torque_Enable thì bỏ lượt đọc tải của cặp: mỗi bus tối đa ba lượt mỗi lần đọc (vị trí + lift,
    // tải hoặc torque, bánh), cả lần đọc nằm trong hạn nóng. Bộ đếm lệch của cặp giữ nguyên ở lượt đó.
    const torqueDue = this.torqueCheckDue();
    await this.checkPairs(diff, torqueDue ? 'cycles_no_load' : 'cycles', before);
    if (this.fault !== before) throw this.faultError(this.fault!, 'readState');
    if (torqueDue) await this.checkTorqueStillOn();
    await this.trackLift(lift, liftAt);
    await this.checkLift(lift, liftAt);
    const body = this.wheelsOn ? await this.readBase() : ZERO_BODY;
    const out: Record<string, number> = {};
    for (const j of this.arm) out[`${j.joint}.pos`] = q[j.joint]!;
    if (this.mode === 'tram_ban') return out;
    const [kx, ky, kt] = BASE_VELOCITY_KEYS;
    out[kx] = body.x;
    out[ky] = body.y;
    out[kt] = body.theta;
    // Lift khoá: 0 (nghĩa cột lift khi khoá, docs/M1-LITE-lerobot.md mục 5); lift mở chưa về gốc: NaN.
    out[M1_LITE_LIFT_KEY] = this.liftHeightMm;
    return out;
  }

  /** Present_Velocity 3 bánh → vận tốc thân; xét bánh kẹt. Mất số đọc: bánh về 0 rồi ném. */
  private async readBase(): Promise<BodyVelocity> {
    const base = this.base!;
    const order = this.wheelOrder!;
    const raw: Record<string, number> = {};
    for (const [bus, names] of this.wheelsByBus) {
      let r: Record<string, number>;
      try {
        r = await this.io.readRaw('Present_Velocity', names, 0, this.hotIoTimeoutMs);
      } catch (first) {
        if (isFatal(first)) {
          await this.zeroWheels();
          throw first;
        }
        try {
          r = await this.io.readRaw('Present_Velocity', names, 0, this.hotIoTimeoutMs);
        } catch (e) {
          await this.zeroWheels();
          throw await this.silentError(e, bus, names);
        }
      }
      Object.assign(raw, r);
    }
    await this.checkWheels(raw);
    const v = order.map((n) => raw[n]!);
    return wheelRawToBody([v[0]!, v[1]!, v[2]!], base);
  }

  /** Bánh kẹt: bit OVERLOAD, hay có lệnh mà không quay liên tục `M1_LITE_WHEEL_STALL_MS`. Chốt rồi ném. */
  private async checkWheels(raw: Readonly<Record<string, number>>): Promise<void> {
    const order = this.wheelOrder!;
    const status = this.io.lastStatus();
    const now = this.clock.now();
    const overload = order.filter((n) => ((status[n] ?? 0) & FEETECH_ERROR_BIT.OVERLOAD) !== 0);
    const still: string[] = [];
    order.forEach((n, i) => {
      const cmd = Math.abs(this.wheelGoal[i]!) >= M1_LITE_WHEEL_STALL_MIN_CMD;
      if (cmd && Math.abs(raw[n]!) <= M1_LITE_WHEEL_STALL_STILL) {
        const since = (this.wheelStillSince[i] ??= now);
        if (now - since >= M1_LITE_WHEEL_STALL_MS) still.push(n);
      } else {
        this.wheelStillSince[i] = null;
      }
    });
    if (overload.length > 0) {
      await this.latchWheels(
        overload,
        'wheel_overload',
        `bánh báo quá tải: ${overload.join(', ')}`,
      );
    } else if (still.length > 0) {
      await this.latchWheels(
        still,
        'wheel_stall',
        `bánh có lệnh mà không quay quá ${M1_LITE_WHEEL_STALL_MS} ms: ${still.join(', ')}`,
      );
    } else {
      return;
    }
    throw this.faultError(this.fault!, 'readState');
  }

  /** Xét cặp: `cycles` (vòng nóng, có đọc tải) hay `now` (một lần lệch là chốt). */
  private async checkPairs(
    diff: Readonly<Record<string, number>>,
    mode: 'cycles' | 'cycles_no_load' | 'now',
    before: M1LiteFault | null,
  ): Promise<void> {
    if (this.pairs.length === 0) return;
    const m = this.layout.pairMonitor;
    const off = new Set(this.fault?.joints ?? []);
    const posBad = new Set<string>();
    for (const p of this.pairs) {
      this.pairDiffDeg[p.joint] = diff[p.joint]!;
      if (diff[p.joint]! > m.maxPosDiffDeg) posBad.add(p.joint);
    }
    if (mode === 'now') {
      const bad = [...posBad].filter((j) => !off.has(j));
      if (bad.length > 0) await this.latchPairs(bad, 'position', this.describe(bad, posBad));
      return;
    }
    const withLoad = mode === 'cycles';
    const loadBad = withLoad && this.fault === before ? await this.loadBad() : new Set<string>();
    const bad: string[] = [];
    for (const p of this.pairs) {
      if (off.has(p.joint)) continue;
      if (posBad.has(p.joint) || loadBad.has(p.joint)) this.pairBad[p.joint]! += 1;
      else if (withLoad) this.pairBad[p.joint] = 0;
      if (this.pairBad[p.joint]! >= m.faultCycles) bad.push(p.joint);
    }
    if (bad.length > 0) {
      const pos = bad.some((j) => posBad.has(j));
      await this.latchPairs(bad, pos ? 'position' : 'load', this.describe(bad, posBad));
    }
  }

  private describe(joints: readonly string[], posBad: ReadonlySet<string>): string {
    return joints
      .map((j) =>
        posBad.has(j)
          ? `${j} lệch ${this.pairDiffDeg[j]!.toFixed(1)}°`
          : `${j} chênh tải ${Math.round((this.pairLoadRatio[j] ?? 0) * 100)} %`,
      )
      .join('; ');
  }

  /** Chênh tải cặp như SDK M1: tải B đổi về khung khớp, `|La − Lb| / max(0,5(|La| + |Lb|), sàn)`. */
  private async loadBad(): Promise<Set<string>> {
    const m = this.layout.pairMonitor;
    const load: Record<string, number> = {};
    const got = await this.perBus(
      this.groupByBus(this.pairServos),
      (_bus, want) => this.readHot('Present_Load', want),
      (e, bus, want) => this.silentError(e, bus, want),
    );
    for (const r of got.values()) Object.assign(load, r);
    const bad = new Set<string>();
    for (const p of this.pairs) {
      const la = load[p.a.name]!;
      const lb = p.sign * load[p.b.name]!;
      const ref = Math.max(0.5 * (Math.abs(la) + Math.abs(lb)), m.loadFloorPermille);
      const ratio = Math.abs(la - lb) / ref;
      this.pairLoadRatio[p.joint] = ratio;
      if (ratio > m.maxLoadDiffRatio) bad.add(p.joint);
    }
    return bad;
  }

  /** Servo đang phải giữ lực (tay khi `armOn`, bánh khi `wheelsOn`, lift khi đã về gốc). */
  private expectedOn(): string[] {
    return [
      ...(this.armOn ? this.armServos : []),
      ...(this.wheelsOn ? this.wheels : []),
      ...(this.liftStateValue === 'homed' ? [M1_LITE_LIFT_NAME] : []),
    ];
  }

  /** Đếm lần đọc khi còn servo phải giữ lực; tới lượt `M1_LITE_TORQUE_CHECK_EVERY` thì kiểm Torque_Enable. */
  private torqueCheckDue(): boolean {
    if (this.expectedOn().length === 0) return false;
    this.reads++;
    return this.reads % M1_LITE_TORQUE_CHECK_EVERY === 0;
  }

  private async checkTorqueStillOn(): Promise<void> {
    const want = this.expectedOn();
    if (want.length === 0) return;
    const t: Record<string, number> = {};
    // các bus song song; servo im lặng: lần đọc vị trí sau bắt (bus đó bỏ qua lượt này)
    const res = await Promise.allSettled(
      [...this.groupByBus(want).values()].map((names) =>
        this.io.readRaw('Torque_Enable', names, 0, this.hotIoTimeoutMs),
      ),
    );
    for (const r of res) {
      if (r.status === 'fulfilled') Object.assign(t, r.value);
      else if (isFatal(r.reason)) throw r.reason;
    }
    if (Object.keys(t).length === 0) return;
    const dropped = want.filter((n) => n in t && t[n] !== 1);
    if (dropped.length === 0) return;
    await this.latchPower(
      'hal.torque_enable_failed',
      'power_cycle',
      dropped,
      `servo đã tự tắt torque (mất nguồn rồi có lại?): ${dropped.join(', ')}`,
    );
    throw this.faultError(this.fault!, 'readState');
  }

  /** Cập nhật bộ đếm lift bằng vị trí đã đọc chung SYNC_READ tay (`null`: lỡ gói). */
  private async trackLift(raw: number | null, at: number): Promise<void> {
    if (this.liftStateValue !== 'homed' || !this.counter) return;
    const r = raw === null ? this.counter.miss() : this.counter.update(raw, at);
    if (!r.ok) {
      await this.liftLost(r.reason);
      throw new HalError(
        'hal.lift_not_homed',
        `lift mất dấu bộ đếm (${r.reason}): đã tắt torque lift, cần về gốc lại`,
        { reason: r.reason, motor: M1_LITE_LIFT_NAME },
      );
    }
  }

  /**
   * Lift đã về gốc mà kẹt cơ khí, chạm cữ hay bị chặn khi đang chạy: gói đọc vị trí báo OVERLOAD (`lift_overload`), hoặc
   * có lệnh mà độ cao không đi liên tục `M1_LITE_LIFT_STALL_MS` (`lift_stall`, xem `spec.ts`). Chốt `bus.stall` rồi ném.
   * Chỉ xét khi lần đọc này có gói của lift (`raw` khác `null`); `at`: lúc đọc xong.
   */
  private async checkLift(raw: number | null, at: number): Promise<void> {
    if (raw === null || this.liftStateValue !== 'homed') return;
    const bit = (this.io.lastStatus()[M1_LITE_LIFT_NAME] ?? 0) & FEETECH_ERROR_BIT.OVERLOAD;
    if (bit !== 0) {
      await this.latchLift(
        'lift_overload',
        'lift báo quá tải (kẹt hay chạm cữ): đã dừng và tắt torque lift',
      );
      throw this.faultError(this.fault!, 'readState');
    }
    const mm = this.liftHeightMm;
    const prev = this.liftPrev;
    this.liftPrev = { at, mm };
    const cmd = this.liftCmdMmS;
    const since = this.liftCmdSince;
    if (
      !prev ||
      at <= prev.at ||
      Math.abs(cmd) < M1_LITE_LIFT_STALL_MIN_MMS ||
      since === null ||
      prev.at - since < M1_LITE_LIFT_STALL_GRACE_MS
    ) {
      this.liftStillSince = null;
      return;
    }
    const v = (((mm - prev.mm) * 1000) / (at - prev.at)) * Math.sign(cmd);
    // "Không đi" = gần như đứng yên (|v| < STILL) mà chưa đạt RATIO của lệnh. Lift còn đang chạy ngược chiều lệnh (đang
    // hãm để đảo chiều) không tính là kẹt.
    if (
      v >= M1_LITE_LIFT_STALL_RATIO * Math.abs(cmd) ||
      Math.abs(v) >= M1_LITE_LIFT_STALL_STILL_MMS
    ) {
      this.liftStillSince = null;
      return;
    }
    // Cả khoảng từ lần đọc trước tới giờ lift có lệnh mà không đi.
    this.liftStillSince ??= prev.at;
    if (at - this.liftStillSince < M1_LITE_LIFT_STALL_MS) return;
    await this.latchLift(
      'lift_stall',
      `lift có lệnh ${cmd.toFixed(1)} mm/s mà không đi quá ${M1_LITE_LIFT_STALL_MS} ms (kẹt hay chạm cữ): đã dừng và tắt torque lift`,
    );
    throw this.faultError(this.fault!, 'readState');
  }

  private async liftLost(_reason: LiftTrackLoss): Promise<void> {
    this.liftUnhome();
    await this.liftOff();
  }

  /** Lift về "chưa về gốc" (không IO). */
  private liftUnhome(): void {
    this.liftCmdMmS = 0;
    this.liftPrev = null;
    this.liftStillSince = null;
    this.liftCmdSince = null;
    if (this.liftStateValue === 'locked') return;
    this.liftStateValue = 'unhomed';
    this.counter?.stop();
  }

  /** Goal_Velocity 0 rồi Torque_Enable 0 cho lift; cố gắng, không ném. */
  private async liftOff(): Promise<void> {
    this.liftCmdMmS = 0;
    this.liftCmdSince = null;
    try {
      await this.io.writeOne('Goal_Velocity', M1_LITE_LIFT_NAME, 0);
    } catch {
      // vẫn tắt torque
    }
    try {
      await this.io.writeOne('Torque_Enable', M1_LITE_LIFT_NAME, 0);
    } catch {
      // bus chốt hay mất kết nối: đường khẩn đã/ sẽ tắt
    }
  }

  // ---------- lệnh ----------

  /** Biên lệnh của khớp tay: giới hạn mềm tạm giao khoảng biểu diễn được của A (và B theo dấu). */
  private armBounds(
    norm: Normalizer,
    cal: LeRobotCalibration,
    j: ArmJoint,
  ): { min: number; max: number } {
    const soft = m1LiteSoftLimits(j.joint);
    let lo = soft.min;
    let hi = soft.max;
    const span = (name: string, sign: number) => {
      const c = cal[name]!;
      const ends = [sign * norm.toUser(name, c.range_min), sign * norm.toUser(name, c.range_max)];
      lo = Math.max(lo, Math.min(...ends));
      hi = Math.min(hi, Math.max(...ends));
    };
    span(j.a, 1);
    if (j.b !== null) span(j.b, j.sign);
    return { min: lo, max: hi };
  }

  /**
   * Tay thôi giữ lực (tắt torque, lỗi chốt, dừng khẩn, ngắt): quên đích đã gửi. Lúc tắt, người có thể cầm tay đi chỗ
   * khác; đích cũ làm nền kẹp ghép sẽ sai tư thế thật.
   */
  private armOff(): void {
    this.armOn = false;
    this.armGoal = {};
  }

  /**
   * Khớp tay mà kẹp ghép (trần khuỷu theo vai, trần cổ tay theo vai và khuỷu) phải hạ quá `softTol` so với góc đọc
   * `q`: đúng bằng bước kéo về mà lệnh đầu tiên sau khi bật torque sẽ gửi ở Acceleration 254. Rỗng khi tay nằm trong
   * vùng ghép (tới dung sai). Vai, khuỷu hay cổ tay không có góc hữu hạn: tính là vi phạm (fail closed).
   */
  private coupledViolations(
    q: Readonly<Record<string, number>>,
  ): { joint: string; valueDeg: number; limitDeg: number }[] {
    const out: { joint: string; valueDeg: number; limitDeg: number }[] = [];
    for (const side of M1_LITE_SIDES) {
      const mine: Record<string, number> = {};
      for (const n of M1_LITE_ARM_JOINT_NAMES) {
        const k = `arm_${side}_${n}`;
        const v = q[k];
        if (v !== undefined && Number.isFinite(v)) mine[k] = v;
        else if (n === 'shoulder_lift' || n === 'elbow_flex' || n === 'wrist_flex') {
          // fail closed: không biết góc thì không chứng minh được tay trong vùng ghép
          out.push({ joint: k, valueDeg: Number.NaN, limitDeg: Number.NaN });
        }
      }
      const c = m1LiteClampArm(side, mine);
      for (const n of ['elbow_flex', 'wrist_flex']) {
        const k = `arm_${side}_${n}`;
        const v = mine[k];
        const l = c[k];
        if (v !== undefined && l !== undefined && v - l > this.softTol) {
          out.push({ joint: k, valueDeg: v, limitDeg: l });
        }
      }
    }
    return out;
  }

  /**
   * Lý do từ chối bật torque theo góc đọc `q`, `null` khi bật được. Fail closed: khớp không có góc hữu hạn tính là
   * vi phạm. (1) Ngoài giới hạn mềm quá `softTol`: `hal.out_of_soft_limits`. (2) Khuỷu hay cổ tay vượt trần ghép quá
   * `softTol` (như tư thế rest vai 30°, khuỷu 100° > 87°: lệnh đầu tiên sẽ kéo khớp về trần trong một bước ở
   * Acceleration 254): cũng mã đó, `detail.reason = 'm1_lite_coupled_limit'`, `detail.hint` tiếng Việt cho Studio
   * (README, "Kéo về từ ngoài trần ghép").
   */
  private torqueRefusal(q: Readonly<Record<string, number>>): HalError | null {
    const out = this.arm
      .filter((j) => {
        const l = m1LiteSoftLimits(j.joint);
        const v = q[j.joint];
        return !(
          v !== undefined &&
          Number.isFinite(v) &&
          v >= l.min - this.softTol &&
          v <= l.max + this.softTol
        );
      })
      .map((j) => j.joint);
    if (out.length > 0) {
      return new HalError('hal.out_of_soft_limits', `tay ngoài giới hạn mềm: ${out.join(', ')}`, {
        motor: out.join(','),
      });
    }
    const over = this.coupledViolations(q);
    if (over.length === 0) return null;
    const f = (v: number) => v.toFixed(1);
    const first = over[0]!;
    const short = first.joint.endsWith('elbow_flex')
      ? 'khuỷu'
      : first.joint.endsWith('wrist_flex')
        ? 'cổ tay'
        : 'vai';
    const hint = !Number.isFinite(first.valueDeg)
      ? `Không đọc được góc ${short} (${first.joint}) nên không kiểm được trần ghép. Kiểm tra dây và nguồn của servo này rồi bật lại.`
      : short === 'khuỷu'
        ? `Khuỷu đang gập quá mức cho phép ở góc vai hiện tại (${f(first.valueDeg)}°, tối đa ${f(first.limitDeg)}°). Để torque tắt, đỡ tay duỗi khuỷu xuống dưới ${f(first.limitDeg)}° hoặc hạ vai, rồi bật lại.`
        : `Cổ tay đang gập quá mức cho phép ở góc vai và khuỷu hiện tại (${f(first.valueDeg)}°, tối đa ${f(first.limitDeg)}°). Để torque tắt, đỡ tay duỗi cổ tay xuống dưới ${f(first.limitDeg)}° rồi bật lại.`;
    return new HalError(
      'hal.out_of_soft_limits',
      `tay vượt trần ghép: ${over.map((o) => `${o.joint} ${f(o.valueDeg)}° > ${f(o.limitDeg)}°`).join(', ')}`,
      {
        motor: over.map((o) => o.joint).join(','),
        reason: 'm1_lite_coupled_limit',
        valueDeg: first.valueDeg,
        limitDeg: first.limitDeg,
        hint,
      },
    );
  }

  private noteArmSeen(q: Readonly<Record<string, number>>): void {
    for (const [k, v] of Object.entries(q)) if (Number.isFinite(v)) this.armSeen[k] = v;
  }

  /**
   * Đích khớp tay sau kẹp (độ LeRobot, kẹp %), mọi lệnh tay ở cả hai chế độ đi qua đây. Ba lớp, fail closed, không
   * ném: (1) từng khớp vào `armBounds` (giới hạn mềm giao biên calibration); (2) kẹp ghép `m1LiteClampArm` của từng
   * tay (khuỷu theo vai, cổ tay theo vai và khuỷu, trùng `limits.mjs` robot), khớp thiếu trong lệnh lấy đích đã gửi
   * rồi góc đọc gần nhất; (3) lại `armBounds` (trần ghép thấp hơn biên calibration thì giữ biên servo biểu diễn được).
   * Khớp không có trong lệnh mà kẹp ghép phải hạ (vai đổi làm khuỷu đang giữ vượt trần) cũng được ghi. Không biết vai
   * (hay khuỷu, cho cổ tay) thì không kẹp ghép được: khớp phụ thuộc bị bỏ (`lastRejected`), không gửi.
   */
  private clampArmTargets(
    norm: Normalizer,
    cal: LeRobotCalibration,
    targets: Readonly<Record<string, number>>,
    rejected: string[],
  ): Record<string, number> {
    const bounds = new Map(this.arm.map((j) => [j.joint, this.armBounds(norm, cal, j)]));
    const fit = (k: string, v: number) => {
      const b = bounds.get(k)!;
      return Math.min(b.max, Math.max(b.min, v));
    };
    const out: Record<string, number> = {};
    for (const side of M1_LITE_SIDES) {
      const keys = M1_LITE_ARM_JOINT_NAMES.map((n) => `arm_${side}_${n}`).filter((k) =>
        bounds.has(k),
      );
      const asked = keys.filter((k) => targets[k] !== undefined);
      if (asked.length === 0) continue;
      const first: Record<string, number> = {};
      for (const k of asked) first[k] = fit(k, targets[k]!);
      const current: Record<string, number> = {};
      for (const k of keys) {
        const v = this.armGoal[k] ?? this.armSeen[k];
        if (v !== undefined) current[k] = v;
      }
      const [ks, ke, kw] = ['shoulder_lift', 'elbow_flex', 'wrist_flex'].map(
        (n) => `arm_${side}_${n}`,
      ) as [string, string, string];
      const known = (k: string) => first[k] !== undefined || current[k] !== undefined;
      const drop = (k: string) => {
        if (first[k] === undefined) return;
        delete first[k];
        rejected.push(`${k}.pos`);
      };
      if (!known(ks)) {
        drop(ke);
        drop(kw);
      } else if (!known(ke)) drop(kw);
      let c: Record<string, number>;
      try {
        c = m1LiteClampArm(side, first, current);
      } catch {
        // không xảy ra với khoá hợp lệ; phòng xa: không gửi khớp nào của tay này
        for (const k of Object.keys(first)) drop(k);
        continue;
      }
      for (const [k, v] of Object.entries(c)) {
        if (!bounds.has(k)) continue;
        const f = fit(k, v);
        if (first[k] !== undefined || (current[k] !== undefined && f !== current[k])) out[k] = f;
      }
    }
    return out;
  }

  /**
   * Biên lệnh theo khoá: 12 khớp tay (giới hạn mềm tạm giao khoảng servo biểu diễn được theo calibration), lift
   * theo mm khi lift mở. Trục đế không có (đế khoá; trần ở `capabilities.base`). Chưa có calibration: rỗng.
   */
  commandBounds(): Readonly<Record<string, { readonly min: number; readonly max: number }>> {
    const norm = this.norm();
    const cal = this.io.currentCalibration;
    if (!norm || !cal) return {};
    const out: Record<string, { min: number; max: number }> = {};
    for (const j of this.arm) out[`${j.joint}.pos`] = this.armBounds(norm, cal, j);
    if (this.liftOpts) {
      out[M1_LITE_LIFT_KEY] = { min: this.liftOpts.caps.minMm, max: this.liftOpts.caps.maxMm };
    }
    return out;
  }

  /**
   * Lệnh theo khoá đầy đủ. Kiểm hết trước khi gửi gói nào: khoá lạ `hal.motor_missing`; lift mở mà chưa về gốc (hay
   * đang về gốc) `hal.lift_not_homed`. Bỏ (báo ở `lastRejected`): giá trị không hữu hạn, khoá `.vel` khi đế khoá hay
   * bánh chưa bật, lift khi lift khoá, lift khi số đọc lift đã cũ (gửi vận tốc 0). Khớp tay kẹp theo `commandBounds`
   * (chốt cuối), cặp ghép đôi ra A và B theo dấu, một SYNC_WRITE Goal_Position mỗi bus. Đế (có ít nhất một khoá
   * `.vel`; khoá vắng là 0, một khoá không hữu hạn thì cả ba bị bỏ và bánh nhận 0): động học LeKiwi ra bước/s của 3
   * bánh, bão hoà `maxWheelRaw` thì co tỉ lệ cả 3 (báo ở `lastClamped`), một SYNC_WRITE Goal_Velocity mỗi bus. Lift:
   * kẹp đích theo mm và độ vượt (`lastLiftClamp`), vòng P ra Goal_Velocity.
   */
  async sendAction(a: Readonly<Record<string, number>>): Promise<void> {
    try {
      await this.sendActionInner(a);
    } catch (e) {
      await this.stopMotionOnFatal(e);
      throw e;
    }
  }

  private async sendActionInner(a: Readonly<Record<string, number>>): Promise<void> {
    const norm = this.requireNorm('sendAction');
    const cal = this.io.currentCalibration!;
    this.requireNoFault('sendAction');
    const rejected: string[] = [];
    const targets: Record<string, number> = {};
    const vel: Record<string, number> = {};
    let lift: number | null = null;
    for (const [key, v] of Object.entries(a)) {
      if (key.endsWith('.pos')) {
        const j = key.slice(0, -4);
        if (!M1_LITE_ARM_JOINTS.includes(j))
          throw new HalError('hal.motor_missing', `không có khớp ${j}`, { motor: j });
        if (!Number.isFinite(v)) rejected.push(key);
        else targets[j] = v;
      } else if (this.mode === 'tram_ban') {
        throw new HalError('hal.motor_missing', `chế độ trạm bàn không có khoá ${key}`, {
          motor: key,
        });
      } else if ((BASE_VELOCITY_KEYS as readonly string[]).includes(key)) {
        if (!this.base || !this.wheelsOn) rejected.push(key);
        else vel[key] = v;
      } else if (key === M1_LITE_LIFT_KEY) {
        if (!this.liftOpts) rejected.push(key);
        else if (this.liftStateValue !== 'homed') {
          throw new HalError('hal.lift_not_homed', 'lệnh lift khi lift chưa về gốc', {
            motor: M1_LITE_LIFT_NAME,
            state: this.liftStateValue,
          });
        } else if (!Number.isFinite(v)) rejected.push(key);
        else lift = v;
      } else {
        throw new HalError('hal.motor_missing', `khoá lạ ${key}`, { motor: key });
      }
    }
    const goals: Record<string, number> = {};
    const clamped: string[] = [];
    const arm = this.clampArmTargets(norm, cal, targets, rejected);
    for (const j of this.arm) {
      const c = arm[j.joint];
      if (c === undefined) continue;
      const v = targets[j.joint];
      if (c !== v) clamped.push(`${j.joint}.pos`);
      goals[j.a] = norm.toRaw(j.a, c);
      if (j.b !== null) goals[j.b] = norm.toRaw(j.b, j.sign * c);
    }
    let wheelRaw: number[] | null = null;
    const velKeys = Object.keys(vel);
    if (velKeys.length > 0 && this.base) {
      const base = this.base;
      let body: BodyVelocity = ZERO_BODY;
      if (velKeys.some((k) => !Number.isFinite(vel[k]))) rejected.push(...velKeys);
      else {
        const [kx, ky, kt] = BASE_VELOCITY_KEYS;
        body = { x: vel[kx] ?? 0, y: vel[ky] ?? 0, theta: vel[kt] ?? 0 };
        if (wheelSaturationScale(body, base, base.maxWheelRaw) < 1) clamped.push(...velKeys);
      }
      const m = Math.floor(base.maxWheelRaw);
      wheelRaw = bodyToWheelRaw(body, base, base.maxWheelRaw).map((r) =>
        Math.min(m, Math.max(-m, r)),
      );
    }
    let liftRaw: number | null = null;
    let liftMmS = 0;
    if (lift !== null && this.liftOpts && this.counter) {
      const o = this.liftOpts;
      const fresh = this.clock.now() - this.counter.lastReadAt <= this.counter.maxGapMs / 2;
      if (!fresh) {
        rejected.push(M1_LITE_LIFT_KEY);
        liftRaw = 0;
      } else {
        const h = this.liftHeightMm;
        const cl = clampLiftTarget(o.caps, lift, h);
        this.liftClamp = cl;
        if (cl.clampedBy !== null) clamped.push(M1_LITE_LIFT_KEY);
        liftMmS = liftVelocityMmS(cl.sentMm, h, o.kpPerS, o.maxSpeedMmS);
        liftRaw = liftVelocityRaw(liftMmS, o.leadMmPerRev, o.direction);
      }
    }
    this.rejected = rejected;
    this.clamped = clamped;
    if (Object.keys(goals).length > 0) await this.io.writeRaw('Goal_Position', goals);
    // Chỉ ghi nhận đích sau khi gửi xong: ghi lỗi thì nền kẹp ghép không giữ đích chưa tới servo.
    Object.assign(this.armGoal, arm);
    if (wheelRaw !== null) {
      const order = this.wheelOrder!;
      await this.io.writeRaw(
        'Goal_Velocity',
        Object.fromEntries(order.map((n, i) => [n, wheelRaw[i]!])),
      );
      wheelRaw.forEach((r, i) => {
        if (Math.sign(r) !== Math.sign(this.wheelGoal[i]!)) this.wheelStillSince[i] = null;
      });
      this.wheelGoal = wheelRaw;
    }
    if (liftRaw !== null) {
      await this.io.writeRaw('Goal_Velocity', { [M1_LITE_LIFT_NAME]: liftRaw });
      if (liftMmS === 0 || Math.sign(liftMmS) !== Math.sign(this.liftCmdMmS)) {
        this.liftCmdSince = liftMmS === 0 ? null : this.clock.now();
      }
      this.liftCmdMmS = liftMmS;
    }
  }

  /**
   * Bật: chưa calibration `hal.not_calibrated`; lỗi chốt: mã của lỗi đó; đọc lại mọi servo tay (cặp lệch hay im lặng:
   * chốt, ném); tay ngoài giới hạn mềm quá `softLimitTolDeg`: `hal.out_of_soft_limits`; khuỷu hay cổ tay vượt trần
   * ghép quá `softLimitTolDeg`: cũng `hal.out_of_soft_limits`, `detail.reason = 'm1_lite_coupled_limit'`, `detail.hint`
   * là câu tiếng Việt cho Studio (không servo nào bật, lệnh đầu tiên không kéo khớp quá dung sai); bánh không bật khi đế khoá
   * (ghi Torque_Enable 0). Servo tay: Goal = Present, Torque_Enable 1, Lock 1 (mỗi bước một SYNC_WRITE mỗi bus), đọc
   * lại cả hai (thiếu: `hal.torque_enable_failed`; Lock lệch: `hal.config_mismatch`). Hỏng giữa chừng: tắt mọi servo
   * rồi ném. Lift không đổi (chỉ `homeLift` bật lift).
   * Tắt: Goal_Velocity 0 cho bánh (đế mở), rồi Torque_Enable 0, Lock 0 mọi servo (tay, B, bánh, lift); lift về "chưa
   * về gốc".
   */
  async setTorque(on: boolean): Promise<void> {
    try {
      await this.setTorqueInner(on);
    } catch (e) {
      await this.stopMotionOnFatal(e);
      throw e;
    }
  }

  private async setTorqueInner(on: boolean): Promise<void> {
    this.armGoal = {};
    if (!on) {
      this.armOff();
      this.wheelsOn = false;
      this.liftUnhome();
      await this.zeroWheels();
      await this.io.setTorque(false);
      return;
    }
    const norm = this.requireNorm('setTorque');
    this.requireNoFault('setTorque');
    const { arm: raw } = await this.readArm('now');
    const { q, diff } = this.jointValues(norm, raw);
    this.noteArmSeen(q);
    await this.checkPairs(diff, 'now', this.fault);
    this.requireNoFault('setTorque');
    const refused = this.torqueRefusal(q);
    if (refused) {
      // Tay đang giữ lực (gọi bật lần nữa) mà nay ngoài giới hạn: fail closed, tắt mọi servo rồi ném, không để
      // `armOn` còn `true` với tư thế đã bị từ chối.
      if (this.armOn) {
        this.armOff();
        this.wheelsOn = false;
        this.liftUnhome();
        await this.forceAllOff();
      }
      throw refused;
    }
    const names = this.armServos;
    const all = (v: number) => Object.fromEntries(names.map((n) => [n, v]));
    try {
      if (!this.wheelsOn) {
        await this.io.writeRaw('Torque_Enable', Object.fromEntries(this.wheels.map((n) => [n, 0])));
      }
      const present = await this.io.readRaw('Present_Position', names);
      await this.io.writeRaw('Goal_Position', present);
      await this.io.writeRaw('Torque_Enable', all(1));
      await this.io.writeRaw('Lock', all(1));
      const t = await this.io.readRaw('Torque_Enable', names);
      const off = names.filter((n) => t[n] !== 1);
      if (off.length > 0) {
        throw new HalError('hal.torque_enable_failed', `bật torque không đủ: ${off.join(', ')}`, {
          motor: off.join(','),
        });
      }
      const lock = await this.io.readRaw('Lock', names);
      const unlocked = names.filter((n) => lock[n] !== 1);
      if (unlocked.length > 0) {
        throw new HalError('hal.config_mismatch', `Lock không khớp: ${unlocked.join(', ')}`, {
          motor: unlocked.join(','),
          reg: 'Lock',
        });
      }
      this.armOn = true;
      this.reads = 0;
    } catch (e) {
      this.armOff();
      this.wheelsOn = false;
      this.liftUnhome();
      await this.forceAllOff();
      throw e;
    }
  }

  /**
   * Cấu hình như `LeKiwi.configure` của LeRobot 0.6.1, phần tay theo `SOFollower.configure`, rồi bật torque tay
   * (soft start, `setTorque(true)`), kể cả khi bước cấu hình lỗi (như C4); lỗi đầu tiên được ném lại.
   * - Servo tay (A, B): Torque_Enable 0, Lock 0; Return_Delay_Time 0, Maximum_Acceleration 254, Acceleration 254,
   *   xoá bit 4 của Phase (STS3215); Operating_Mode 0, P 16, I 0, D 32; kẹp thêm Max_Torque_Limit 500,
   *   Protection_Current 250, Overload_Torque 25.
   * - Bánh, đế khoá: chỉ Torque_Enable 0. Đế mở (`base`): Torque_Enable 0, Lock 0, Operating_Mode = vận tốc
   *   (EEPROM, đúng lúc torque tắt và Lock 0), Acceleration = `base.accelerationReg`, Torque_Limit, đọc lại cả ba
   *   (lệch: `hal.config_mismatch`); xong thì Goal_Velocity 0, Torque_Enable 1, Lock 1, đọc lại.
   * - Lift: không ghi gì (chỉ `homeLift` đụng lift).
   */
  async configure(): Promise<void> {
    const armNames = this.armServos;
    for (const n of [...armNames, ...this.wheels]) {
      await this.io.writeOne('Torque_Enable', n, 0);
      if (this.base || armNames.includes(n)) await this.io.writeOne('Lock', n, 0);
    }
    this.wheelsOn = false;
    this.wheelGoal = [0, 0, 0];
    this.wheelStillSince = [null, null, null];
    let failure: Error | null = null;
    const asError = (e: unknown) => (e instanceof Error ? e : new Error('configure lỗi'));
    const phys = m1LitePhysicalServos(this.layout);
    const modelOf = (n: string) => phys.find((s) => s.name === n)!.model;
    try {
      const generic = this.base ? [...armNames, ...this.wheels] : armNames;
      for (const n of generic) {
        await this.io.writeOne('Return_Delay_Time', n, 0);
        await this.io.writeOne('Maximum_Acceleration', n, 254);
        await this.io.writeOne('Acceleration', n, 254);
        if (modelOf(n) === 'sts3215') {
          const phase = (await this.io.readRaw('Phase', [n]))[n]!;
          if (phase & PHASE_ANGLE_FEEDBACK) {
            await this.io.writeOne('Phase', n, phase & ~PHASE_ANGLE_FEEDBACK);
          }
        }
      }
      for (const n of armNames) {
        const regs: [Reg, number][] = [
          ['Operating_Mode', 0],
          ['P_Coefficient', 16],
          ['I_Coefficient', 0],
          ['D_Coefficient', 32],
        ];
        if (n.endsWith('_gripper')) {
          regs.push(
            ['Max_Torque_Limit', 500],
            ['Protection_Current', 250],
            ['Overload_Torque', 25],
          );
        }
        for (const [reg, v] of regs) await this.io.writeOne(reg, n, v);
      }
      if (this.base) await this.configureWheels(this.base);
    } catch (e) {
      failure = asError(e);
    }
    try {
      await this.setTorque(true);
    } catch (e) {
      failure ??= asError(e);
    }
    if (failure === null && this.base) {
      try {
        await this.enableWheels();
      } catch (e) {
        failure = asError(e);
      }
    }
    if (failure) throw failure;
  }

  private async configureWheels(base: BaseCapabilities): Promise<void> {
    const want: [Reg, number][] = [
      ['Operating_Mode', MODE_VELOCITY],
      ['Acceleration', base.accelerationReg],
      ['Torque_Limit', M1_LITE_WHEEL_TORQUE_LIMIT],
    ];
    for (const n of this.wheels) {
      for (const [reg, v] of want) {
        try {
          await this.io.writeOne(reg, n, v);
        } catch (e) {
          if (e instanceof HalError && e.code === 'hal.calibration_mismatch') {
            throw new HalError('hal.config_mismatch', `${n}.${reg}: đọc lại lệch`, {
              motor: n,
              reg,
            });
          }
          throw e;
        }
      }
    }
    for (const [reg, v] of want) {
      const got = await this.io.readRaw(reg, this.wheels);
      const wrong = this.wheels.filter((n) => got[n] !== v);
      if (wrong.length > 0) {
        throw new HalError('hal.config_mismatch', `${reg} không khớp: ${wrong.join(', ')}`, {
          motor: wrong.join(','),
          reg,
        });
      }
    }
  }

  /** Bánh: Goal_Velocity 0, Torque_Enable 1, Lock 1, đọc lại; hỏng thì tắt bánh rồi ném. */
  private async enableWheels(): Promise<void> {
    const all = (v: number) => Object.fromEntries(this.wheels.map((n) => [n, v]));
    try {
      await this.io.writeRaw('Goal_Velocity', all(0));
      await this.io.writeRaw('Torque_Enable', all(1));
      await this.io.writeRaw('Lock', all(1));
      const t = await this.io.readRaw('Torque_Enable', this.wheels);
      const l = await this.io.readRaw('Lock', this.wheels);
      const bad = this.wheels.filter((n) => t[n] !== 1 || l[n] !== 1);
      if (bad.length > 0) {
        throw new HalError('hal.torque_enable_failed', `bánh không bật: ${bad.join(', ')}`, {
          motor: bad.join(','),
        });
      }
      this.wheelsOn = true;
    } catch (e) {
      this.wheelsOn = false;
      try {
        await this.io.writeRaw('Torque_Enable', all(0));
      } catch {
        // lỗi gốc quan trọng hơn
      }
      throw e;
    }
  }

  // ---------- lift ----------

  private requireLift(): M1LiteLiftOptions {
    if (!this.liftOpts) {
      throw new HalError('hal.lift_not_homed', 'lift khoá: plugin không khai lift', {
        motor: M1_LITE_LIFT_NAME,
        state: 'locked',
      });
    }
    return this.liftOpts;
  }

  /**
   * Về gốc lift bằng công tắc dưới (không dùng chặn cứng). Thứ tự: Torque_Enable 0, Lock 0, Operating_Mode = vận
   * tốc (EEPROM, đọc lại), Torque_Limit (đọc lại), Goal_Velocity 0, Torque_Enable 1, Lock 1; công tắc đang ấn thì
   * nhích lên tới khi nhả; rồi hạ với `homingSpeedMmS` tới khi công tắc ấn; Goal_Velocity 0, lấy đó làm
   * `switchHeightMm`. Bộ đếm nhiều vòng chạy suốt (lỡ gói theo `maxMissedReads`).
   * Lỗi: quá `caps.homingTimeoutMs`, kẹt (bộ đếm không đổi quá `stallSteps` trong `stallMs`), mất dấu bộ đếm, bị dừng
   * khẩn: `hal.lift_homing_timeout` (`detail.reason`), Goal_Velocity 0 và tắt torque lift, "chưa về gốc". Lỗi bus chết
   * (chốt, mất cổng): ném lại lỗi đó, lift "chưa về gốc".
   */
  async homeLift(): Promise<void> {
    const o = this.requireLift();
    this.requireNoFault('homeLift');
    if (this.liftStateValue === 'homing') {
      throw new HalError('hal.lift_not_homed', 'lift đang về gốc', { state: 'homing' });
    }
    this.liftUnhome();
    this.liftStateValue = 'homing';
    const counter = this.counter!;
    const t0 = this.clock.now();
    const name = M1_LITE_LIFT_NAME;
    try {
      await this.io.writeOne('Torque_Enable', name, 0);
      await this.io.writeOne('Lock', name, 0);
      try {
        await this.io.writeOne('Operating_Mode', name, MODE_VELOCITY);
      } catch (e) {
        if (e instanceof HalError && e.code === 'hal.calibration_mismatch') {
          throw new HalError('hal.config_mismatch', 'lift Operating_Mode đọc lại lệch', {
            motor: name,
            reg: 'Operating_Mode',
          });
        }
        throw e;
      }
      await this.io.writeOne('Torque_Limit', name, o.torqueLimit);
      const tl = (await this.io.readRaw('Torque_Limit', [name]))[name];
      if (tl !== o.torqueLimit) {
        throw new HalError('hal.config_mismatch', `lift Torque_Limit đọc lại ${tl}`, {
          motor: name,
          reg: 'Torque_Limit',
        });
      }
      await this.io.writeOne('Goal_Velocity', name, 0);
      await this.io.writeOne('Torque_Enable', name, 1);
      await this.io.writeOne('Lock', name, 1);
      const r0 = (await this.io.readRaw('Present_Position', [name]))[name]!;
      counter.reset(r0, this.clock.now());
      if (await o.homeSwitch()) await this.homingRun(o, counter, 1, false, t0);
      await this.homingRun(o, counter, -1, true, t0);
      await this.io.writeOne('Goal_Velocity', name, 0);
      if (this.liftStateValue !== 'homing') throw this.homingError('aborted');
      this.liftZero = counter.count;
      this.liftClamp = null;
      this.liftStateValue = 'homed';
    } catch (e) {
      this.liftUnhome();
      if (!isFatal(e)) await this.liftOff();
      throw e;
    }
  }

  private homingError(reason: string): HalError {
    return new HalError(
      'hal.lift_homing_timeout',
      `về gốc lift hỏng (${reason}): đã tắt torque lift`,
      {
        motor: M1_LITE_LIFT_NAME,
        reason,
      },
    );
  }

  /** Chạy lift theo `dir` (1 lên, −1 xuống) tới khi công tắc ở trạng thái `until`. */
  private async homingRun(
    o: M1LiteLiftOptions,
    counter: LiftCounter,
    dir: 1 | -1,
    until: boolean,
    t0: number,
  ): Promise<void> {
    const name = M1_LITE_LIFT_NAME;
    const poll = o.pollMs ?? 20;
    const stallMs = o.stallMs ?? 500;
    const stallSteps = o.stallSteps ?? 20;
    await this.io.writeOne(
      'Goal_Velocity',
      name,
      liftVelocityRaw(dir * o.homingSpeedMmS, o.leadMmPerRev, o.direction),
    );
    let progAt = this.clock.now();
    let progCount = counter.count;
    for (;;) {
      if (this.liftStateValue !== 'homing') throw this.homingError('aborted');
      await this.clock.sleep(poll);
      if (this.liftStateValue !== 'homing') throw this.homingError('aborted');
      let r: ReturnType<LiftCounter['update']>;
      try {
        const raw = await this.io.readRaw('Present_Position', [name], 0);
        r = counter.update(raw[name]!, this.clock.now());
      } catch (e) {
        if (isFatal(e)) throw e;
        r = counter.miss();
      }
      if (!r.ok) throw this.homingError(`tracking_${r.reason}`);
      if ((await o.homeSwitch()) === until) return;
      const now = this.clock.now();
      if (Math.abs(counter.count - progCount) > stallSteps) {
        progCount = counter.count;
        progAt = now;
      } else if (now - progAt > stallMs) {
        throw this.homingError('stall');
      }
      if (now - t0 > o.caps.homingTimeoutMs) throw this.homingError('timeout');
    }
  }

  // ---------- dừng khẩn, ngắt ----------

  /**
   * Dừng khẩn: đường khẩn của mọi bus song song (gói tắt torque quảng bá ra mọi ID trong file cấu hình, gồm servo B,
   * bánh, lift), không chờ mutex. Lift về "chưa về gốc". Sau khi báo cáo đã có mới khởi một lần cố gắng
   * Goal_Velocity 0 cho bánh (khi đế mở) và lift (khi lift mở) qua chốt; không chờ, không làm trễ báo cáo
   * (`velocityStop`; không có servo nào: `false`).
   */
  async emergencyTorqueOff(): Promise<EmergencyTorqueReport> {
    this.armOff();
    this.wheelsOn = false;
    this.liftUnhome();
    const report = await this.io.emergencyTorqueOff();
    // Đế khoá: bánh chưa từng nhận lệnh vận tốc, không gửi gì tới bánh ngoài gói quảng bá tắt torque.
    const vel = [...(this.base ? this.wheels : []), ...(this.liftOpts ? [M1_LITE_LIFT_NAME] : [])];
    this.velocityStop = this.io.emergencyStopVelocity(vel);
    return report;
  }

  resume(): void {
    this.io.resume();
  }

  /** Torque_Enable mọi servo (tay, B, bánh, lift). */
  readTorque(): Promise<boolean> {
    return this.io.readTorque();
  }

  /**
   * Goal_Velocity 0 cho bánh (đế mở, cố gắng), huỷ calibrate dở (nếu có), tắt torque mọi servo rồi đóng cổng; lift về
   * "chưa về gốc".
   */
  async disconnect(): Promise<void> {
    this.armOff();
    this.wheelsOn = false;
    this.liftUnhome();
    await this.zeroWheels();
    return this.io.disconnect();
  }

  // ---------- calibration (file LeRobot) ----------

  /** Ghi calibration LeRobot (servo tay, servo B `<khớp>_b`, bánh; không có lift) như `write_calibration`. */
  applyCalibration(c: LeRobotCalibration): Promise<void> {
    return this.io.applyCalibration(c);
  }

  readCalibration(): Promise<LeRobotCalibration> {
    return this.io.readCalibration();
  }

  useCalibration(c: LeRobotCalibration): Promise<void> {
    return this.io.useCalibration(c);
  }

  /** Calibration đang dùng. */
  get currentCalibration(): LeRobotCalibration | null {
    return this.io.currentCalibration;
  }

  /** Khung nhìn cho quy trình calibrate: chỉ servo có trong file (không có lift). */
  calibrationView(): CalibrationTarget {
    const io = this.io;
    const names = this.calNames;
    return {
      joints: this.calJoints,
      clock: io.clock,
      readCalibration: () => this.readCalibration(),
      setCalibrationGuard: (g) => io.setCalibrationGuard(g),
      writeOne: (reg, n, v) => io.writeOne(reg, n, v),
      forgetCalibration: () => io.forgetCalibration(),
      readRaw: (reg, ns, retries, timeoutMs) => io.readRaw(reg, ns ?? names, retries, timeoutMs),
      applyCalibration: (c) => this.applyCalibration(c),
      setTorque: () => this.setTorque(false),
    };
  }

  diagnose(): Promise<readonly Diagnostic[]> {
    return this.io.diagnose();
  }

  lastStatus(): Readonly<Record<string, number>> {
    return this.io.lastStatus();
  }

  readTemperatures(): Promise<Record<string, number>> {
    return this.io.readTemperatures();
  }

  /** Đọc thô một thanh ghi theo tên servo vật lý (test, chẩn đoán). */
  readServoRaw(reg: Reg, names: readonly string[]): Promise<Record<string, number>> {
    return this.io.readRaw(reg, names);
  }
}
