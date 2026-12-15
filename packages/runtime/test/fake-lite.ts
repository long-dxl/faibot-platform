// SPDX-License-Identifier: Apache-2.0
// Plugin giả Faibot M1 bản gọn cho test runtime (lane m1lite-runtime), trước khi plugin HAL `faibot_m1_lite` vào nhánh
// chính: 16 khớp (12 tay `.pos`, 3 trục đế vận tốc `VIRTUAL_MOTOR_ID`, `lift_axis.height_mm`), 3 bánh `auxServos`, biến
// thể có và không có `base`/`lift`. Thiết bị nhớ mọi gói `sendAction`, tự kẹp như HAL (chốt cuối), bánh tích phân
// theo vận tốc lệnh, lift chỉ nhận lệnh sau khi về gốc.
import type {
  ArmDevice,
  ArmPlugin,
  BaseCapabilities,
  CalibrationProcedure,
  EmergencyTorqueReport,
  JointSpec,
  LeRobotCalibration,
  LiftCapabilities,
} from '@faibotic/contracts';
import { PLUGIN_API_VERSION, VIRTUAL_MOTOR_ID } from '@faibotic/contracts';
import type { VirtualClock } from '../src/index.ts';

export const LITE_TYPE = 'faibot_m1_lite';
export const LITE_ARM = [
  'shoulder_pan',
  'shoulder_lift',
  'elbow_flex',
  'wrist_flex',
  'wrist_roll',
  'gripper',
] as const;
export const LITE_ARM_KEYS: readonly string[] = (['left', 'right'] as const).flatMap((s) =>
  LITE_ARM.map((j) => `arm_${s}_${j}.pos`),
);
export const LITE_KEYS: readonly string[] = [
  ...LITE_ARM_KEYS,
  'x.vel',
  'y.vel',
  'theta.vel',
  'lift_axis.height_mm',
];

function armJoints(side: 'left' | 'right', bus: string): JointSpec[] {
  return LITE_ARM.map((m, i) => ({
    name: `arm_${side}_${m}`,
    motorId: 1 + i,
    model: 'sts3215',
    norm: m === 'gripper' ? ('range_0_100' as const) : ('degrees' as const),
    bus,
    limits: m === 'gripper' ? { min: 0, max: 100 } : { min: -90, max: 90 },
  }));
}

const velocity = (name: 'x' | 'y' | 'theta'): JointSpec => ({
  name,
  motorId: VIRTUAL_MOTOR_ID,
  model: 'virtual',
  norm: 'degrees',
  command: 'velocity',
  key: `${name}.vel`,
});

export const LITE_JOINTS: readonly JointSpec[] = [
  ...armJoints('left', 'left'),
  ...armJoints('right', 'right'),
  velocity('x'),
  velocity('y'),
  velocity('theta'),
  {
    name: 'lift_axis',
    motorId: 11,
    model: 'sts3215',
    norm: 'degrees',
    bus: 'left',
    key: 'lift_axis.height_mm',
  },
];

export const LITE_WHEELS = [
  { name: 'base_left_wheel', motorId: 8, model: 'sts3215', bus: 'left' },
  { name: 'base_back_wheel', motorId: 9, model: 'sts3215', bus: 'left' },
  { name: 'base_right_wheel', motorId: 10, model: 'sts3215', bus: 'left' },
];

/** Hai mức trần: thấp (≤ 200 mm) nhanh hơn, cao (≤ 600 mm) chậm hơn. */
export const LITE_BASE: BaseCapabilities = {
  wheelRadiusM: 0.05,
  baseRadiusM: 0.125,
  wheels: [
    { servo: 'base_left_wheel', angleDeg: 150 },
    { servo: 'base_back_wheel', angleDeg: -90 },
    { servo: 'base_right_wheel', angleDeg: 30 },
  ],
  maxWheelRaw: 3000,
  limits: [
    {
      upToHeightMm: 200,
      linearMps: 0.3,
      angularDps: 90,
      linearAccelMps2: 0.6,
      angularAccelDps2: 180,
    },
    {
      upToHeightMm: 600,
      linearMps: 0.15,
      angularDps: 45,
      linearAccelMps2: 0.3,
      angularAccelDps2: 90,
    },
  ],
  accelerationReg: 50,
  watchdogMs: 250,
};

export const LITE_LIFT: LiftCapabilities = {
  minMm: 0,
  maxMm: 600,
  maxLeadMm: 50,
  stepMmPerTick: 5,
  homingTimeoutMs: 5000,
};

/** Calibration LeRobot giả (12 servo tay, 3 bánh); số không dùng để quy đổi vì thiết bị có `commandBounds`. */
export function liteCalibration(): LeRobotCalibration {
  const out: Record<string, LeRobotCalibration[string]> = {};
  for (const k of LITE_ARM_KEYS) {
    out[k.slice(0, -4)] = { id: 1, drive_mode: 0, homing_offset: 0, range_min: 0, range_max: 4095 };
  }
  for (const w of LITE_WHEELS) {
    out[w.name] = { id: w.motorId, drive_mode: 0, homing_offset: 0, range_min: 0, range_max: 4095 };
  }
  return out;
}

const halErr = (code: string, message: string): Error =>
  Object.assign(new Error(message), { code });

export interface FakeLiteOptions {
  readonly clock: VirtualClock;
  readonly readLatencyMs?: number;
  readonly writeLatencyMs?: number;
  /** Thời gian về gốc (ms); `Infinity`: kẹt. */
  readonly homingMs?: number;
  /** Lift khoá (plugin không khai `lift`): đọc độ cao là hằng 0, như plugin thật và plugin Python. */
  readonly liftLocked?: boolean;
}

/** Thiết bị bản gọn giả. */
export class FakeLiteArm implements ArmDevice {
  readonly sent: { readonly t: number; readonly action: Readonly<Record<string, number>> }[] = [];
  /** Gói lift bị thiết bị từ chối vì chưa về gốc (không được xảy ra: runtime phải không gửi). */
  liftRejected = 0;
  homed = false;
  /** Độ cao thật (mm). */
  height = 120;
  torque = false;
  halted = false;
  /** Lần `readState` kế tiếp ném lỗi này (mất kết nối). */
  readFault: string | null = null;
  /** Bỏ trả độ cao trong `readState` (mất gói lift). */
  dropHeight = false;
  pose = { x: 0, y: 0, theta: 0 };
  private present: Record<string, number>;
  private goal: Record<string, number>;
  private vel = { x: 0, y: 0, theta: 0 };
  private liftGoal: number | null = null;
  private lastT: number;

  constructor(private readonly o: FakeLiteOptions) {
    const init = Object.fromEntries(
      LITE_ARM_KEYS.map((k, i) => [k, k.endsWith('gripper.pos') ? 20 : (i % 5) * 3]),
    );
    this.present = { ...init };
    this.goal = { ...init };
    this.lastT = o.clock.now();
  }

  private advance(): void {
    const now = this.o.clock.now();
    const dt = now - this.lastT;
    this.lastT = now;
    if (dt <= 0 || !this.torque) return;
    const a = 1 - Math.exp(-dt / 60);
    for (const k of LITE_ARM_KEYS) {
      const p = this.present[k]!;
      this.present[k] = p + (this.goal[k]! - p) * a;
    }
    this.pose.x += this.vel.x * (dt / 1000);
    this.pose.y += this.vel.y * (dt / 1000);
    this.pose.theta += this.vel.theta * (dt / 1000);
    if (this.homed && this.liftGoal !== null) {
      const d = this.liftGoal - this.height;
      const max = (300 * dt) / 1000;
      this.height += Math.max(-max, Math.min(max, d));
    }
  }

  private async op<T>(ms: number, fn: () => T): Promise<T> {
    if (this.halted) throw halErr('bus.halted', 'bus đang dừng khẩn');
    await this.o.clock.sleepUntil(this.o.clock.now() + ms);
    if (this.halted) throw halErr('bus.halted', 'bus đang dừng khẩn');
    this.advance();
    return fn();
  }

  readState(): Promise<Record<string, number>> {
    return this.op(this.o.readLatencyMs ?? 2, () => {
      if (this.readFault) {
        const c = this.readFault;
        this.readFault = null;
        throw halErr(c, 'mất thiết bị');
      }
      const out: Record<string, number> = {
        ...this.present,
        'x.vel': this.vel.x,
        'y.vel': this.vel.y,
        'theta.vel': this.vel.theta,
      };
      if (!this.dropHeight) out['lift_axis.height_mm'] = this.o.liftLocked ? 0 : this.height;
      return out;
    });
  }

  sendAction(a: Readonly<Record<string, number>>): Promise<void> {
    return this.op(this.o.writeLatencyMs ?? 2, () => {
      this.sent.push({ t: this.o.clock.now(), action: { ...a } });
      for (const [k, v] of Object.entries(a)) {
        if (k in this.goal) this.goal[k] = Math.max(-90, Math.min(100, v));
        else if (k === 'x.vel') this.vel.x = v;
        else if (k === 'y.vel') this.vel.y = v;
        else if (k === 'theta.vel') this.vel.theta = v;
        else if (k === 'lift_axis.height_mm') {
          if (!this.homed) {
            this.liftRejected++;
            throw halErr('hal.lift_not_homed', 'lift chưa về gốc');
          }
          this.liftGoal = v;
        }
      }
    });
  }

  setTorque(on: boolean): Promise<void> {
    return this.op(1, () => {
      this.torque = on;
    });
  }

  configure(): Promise<void> {
    return this.op(1, () => {
      this.goal = { ...this.present };
      this.torque = true;
    });
  }

  emergencyTorqueOff(): Promise<EmergencyTorqueReport> {
    this.halted = true;
    this.torque = false;
    this.homed = false;
    this.vel = { x: 0, y: 0, theta: 0 };
    return Promise.resolve({ sent: true, confirmed: true, unconfirmed: [] });
  }

  resume(): void {
    this.halted = false;
  }

  readTorque(): Promise<boolean> {
    return this.op(1, () => this.torque);
  }

  applyCalibration(): Promise<void> {
    return Promise.resolve();
  }

  readCalibration(): Promise<LeRobotCalibration> {
    return Promise.resolve(liteCalibration());
  }

  useCalibration(): Promise<void> {
    return this.op(1, () => undefined);
  }

  diagnose() {
    return Promise.resolve([]);
  }

  lastStatus(): Readonly<Record<string, number>> {
    return {};
  }

  readTemperatures(): Promise<Record<string, number>> {
    return this.op(1, () => ({}));
  }

  disconnect(): Promise<void> {
    this.homed = false;
    return Promise.resolve();
  }

  commandBounds(): Readonly<Record<string, { readonly min: number; readonly max: number }>> {
    const out: Record<string, { min: number; max: number }> = {};
    for (const k of LITE_ARM_KEYS) {
      out[k] = k.endsWith('gripper.pos') ? { min: 0, max: 100 } : { min: -90, max: 90 };
    }
    out['lift_axis.height_mm'] = { min: 0, max: 600 };
    return out;
  }

  homeLift(): Promise<void> {
    const ms = this.o.homingMs ?? 500;
    return this.op(Number.isFinite(ms) ? ms : 1e9, () => {
      this.height = 0;
      this.liftGoal = 0;
      this.homed = true;
    });
  }

  liftHomed(): boolean {
    return this.homed;
  }

  /** Lệnh đã gửi theo khoá. */
  column(key: string): number[] {
    return this.sent.filter((s) => key in s.action).map((s) => s.action[key]!);
  }
}

const PROC: CalibrationProcedure = {
  steps: [],
  runStep: () => Promise.resolve(),
  stopRecording: () => Promise.resolve(),
  finish: () => Promise.resolve(liteCalibration()),
  cancel: () => Promise.resolve(),
  validate: () => [],
};

/** Plugin bản gọn giả; `base`/`lift` `false` thì không khai (đế khoá, lift khoá). */
export function litePlugin(
  arm: FakeLiteArm,
  o: { readonly base?: BaseCapabilities | false; readonly lift?: LiftCapabilities | false } = {},
): ArmPlugin {
  const base = o.base === false ? undefined : (o.base ?? LITE_BASE);
  const lift = o.lift === false ? undefined : (o.lift ?? LITE_LIFT);
  return {
    pluginApiVersion: PLUGIN_API_VERSION,
    type: LITE_TYPE,
    joints: LITE_JOINTS,
    auxServos: LITE_WHEELS,
    capabilities: {
      torqueControl: false,
      autoCalibrate: false,
      backdrivable: true,
      buses: ['left', 'right'],
      hotIoTimeoutMs: 12,
      ...(base ? { base } : {}),
      ...(lift ? { lift } : {}),
    },
    connect: () => Promise.resolve(arm),
    calibration: PROC,
  };
}
