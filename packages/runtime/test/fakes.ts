// SPDX-License-Identifier: Apache-2.0
// Tay giả cho test runtime: servo bậc 1, độ trễ bus, mất gói có hạt giống, rút USB (lỗi hoặc treo),
// quy trình calibrate giả có bản ghi thanh ghi để kiểm khôi phục bản chụp.
import type {
  ArmConnectRequest,
  ArmDevice,
  ArmInfo,
  ArmPlugin,
  CalibrationProcedure,
  CalibrationStepHooks,
  RangeSample,
  ArmRole,
  CalibrationStep,
  ConnectContext,
  Diagnostic,
  EmergencyTorqueReport,
  JointSpec,
  LeRobotCalibration,
  MotorCalibration,
  Normalizer,
  RuntimeEvents,
} from '@faibotic/contracts';
import { PLUGIN_API_VERSION } from '@faibotic/contracts';
import type { Runtime, RuntimeDeps, VirtualClock } from '../src/index.ts';
import { lerobotDatasetMeta } from '../src/worker/meta.ts';

/** PRNG có hạt giống (mulberry32). */
export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export const MOTORS = [
  'shoulder_pan',
  'shoulder_lift',
  'elbow_flex',
  'wrist_flex',
  'wrist_roll',
  'gripper',
] as const;

export const JOINTS: readonly JointSpec[] = MOTORS.map((name, i) => ({
  name,
  motorId: i + 1,
  model: 'sts3215',
  norm: name === 'gripper' ? 'range_0_100' : 'degrees',
}));

/** Calibration mẫu (giá trị thô), một khớp đảo chiều. */
export function sampleCalibration(): Record<string, MotorCalibration> {
  const out: Record<string, MotorCalibration> = {};
  MOTORS.forEach((m, i) => {
    out[m] = {
      id: i + 1,
      drive_mode: m === 'elbow_flex' ? 1 : 0,
      homing_offset: 100 * i - 200,
      range_min: 700 + 37 * i,
      range_max: 3300 - 41 * i,
    };
  });
  return out;
}

/**
 * Quy đổi theo công thức `_normalize`/`_unnormalize` của LeRobot 0.6.1 (độ: không kẹp, không đảo theo
 * drive_mode; RANGE: kẹp, đảo theo drive_mode; `int()` cắt về phía 0). Bản thật nằm ở lerobot-compat.
 */
export function testNormalizer(cal: LeRobotCalibration, joints: readonly JointSpec[]): Normalizer {
  const spec = new Map(joints.map((j) => [j.name, j]));
  const get = (m: string): { c: MotorCalibration; j: JointSpec } => {
    const c = cal[m];
    const j = spec.get(m);
    if (!c || !j) throw new RangeError(`motor ${m}`);
    if (c.range_min === c.range_max) throw new RangeError(`range ${m}`);
    return { c, j };
  };
  return {
    toUser(m, raw) {
      const { c, j } = get(m);
      const { range_min: lo, range_max: hi } = c;
      if (j.norm === 'degrees') return ((raw - (lo + hi) / 2) * 360) / 4095;
      const b = Math.min(hi, Math.max(lo, raw));
      if (j.norm === 'range_m100_100') {
        const v = ((b - lo) / (hi - lo)) * 200 - 100;
        return c.drive_mode ? -v : v;
      }
      const v = ((b - lo) / (hi - lo)) * 100;
      return c.drive_mode ? 100 - v : v;
    },
    toRaw(m, value) {
      const { c, j } = get(m);
      const { range_min: lo, range_max: hi } = c;
      if (j.norm === 'degrees') return Math.trunc((value * 4095) / 360 + (lo + hi) / 2);
      if (j.norm === 'range_m100_100') {
        let b = Math.min(100, Math.max(-100, value));
        if (c.drive_mode) b = -b;
        return Math.trunc(((b + 100) / 200) * (hi - lo) + lo);
      }
      let b = Math.min(100, Math.max(0, value));
      if (c.drive_mode) b = 100 - b;
      return Math.trunc((b / 100) * (hi - lo) + lo);
    },
  };
}

export interface FakeArmOptions {
  readonly clock: VirtualClock;
  readonly role: ArmRole;
  readonly seed?: number;
  /** Xác suất mất mỗi gói (đọc: lỗi `bus.timeout`; ghi: servo không nhận, host không biết). */
  readonly lossRate?: number;
  /** Gói đọc bị mất thì lệnh chỉ báo `bus.timeout` sau thêm bấy nhiêu ms (hạn chờ của bus), mặc định 0. */
  readonly lossCostMs?: number;
  readonly readLatencyMs?: number;
  readonly writeLatencyMs?: number;
  /** Quỹ đạo của leader (người cầm), đơn vị LeRobot. */
  readonly trajectory?: (t: number) => Record<string, number>;
  /** Hằng thời gian servo (ms) của follower. */
  readonly tauMs?: number;
}

export interface SentRecord {
  readonly t: number;
  readonly action: Readonly<Record<string, number>>;
  readonly delivered: boolean;
}

/** Tay giả cài `ArmDevice` (C4). */
export class FakeArm implements ArmDevice {
  readonly sent: SentRecord[] = [];
  readonly torqueLog: { t: number; on: boolean }[] = [];
  /** Thanh ghi calibration trên servo (Homing_Offset, Min/Max_Position_Limit). */
  regs: Record<string, MotorCalibration> = sampleCalibration();
  readonly applyLog: LeRobotCalibration[] = [];
  torque = true;
  unplugged: 'error' | 'hang' | null = null;
  unpluggedAt: number | null = null;
  /** Số gói đọc đã mất, và thời điểm phát hiện mất (trước khi chờ hạn). */
  lost = 0;
  /** Ép mất gói ở bấy nhiêu lần `readState` kế tiếp (không rút số ngẫu nhiên). */
  dropNext = 0;
  readonly lostAt: number[] = [];
  /** Số lần hai thao tác chạy chồng nhau (mutex hỏng). */
  overlaps = 0;
  failNext: { op: 'apply' | 'runStep' | 'configure'; count: number } | null = null;
  /**
   * Chốt dừng khẩn như `StsBus`: bật đồng bộ khi gọi `emergencyTorqueOff`; mọi thao tác thường ném
   * `bus.halted` (kể cả thao tác đang dở, ném khi xong) tới khi `resume()`.
   */
  halted = false;
  resumes = 0;
  /** Số lần gọi `configure()` thành công. */
  configures = 0;
  /** Gọi ở cuối `configure()` (kể cả khi lỗi), trước khi trả: để test làm hỏng bus ngay sau đó. */
  afterConfigure: (() => void) | null = null;
  /** `configure()` treo mãi (bus treo giữa lúc cấu hình). */
  hangConfigure = false;
  /** Calibration đang dùng để quy đổi (sau `useCalibration` hoặc `applyCalibration`); `null` là chưa có. */
  adopted: LeRobotCalibration | null = null;
  /**
   * Đường khẩn giả: `ok` tắt torque và xác nhận; `unconfirmed` gửi gói nhưng servo nuốt (torque vẫn bật,
   * báo chưa xác nhận); `hang` treo mãi (vi phạm hợp đồng, để thử hạn của runtime). Rút USB `hang`: gửi được
   * nhưng không ai trả lời, báo chưa xác nhận sau 300 ms; rút USB `error`: không gửi được.
   */
  estopMode: 'ok' | 'unconfirmed' | 'hang' = 'ok';
  /** Số lần gọi đường khẩn, và thời điểm gói khẩn ra dây (lần đầu mỗi lượt). */
  forcedOff = 0;
  readonly estopSentAt: number[] = [];
  /** Byte lỗi của gói trạng thái theo motor (bit `FEETECH_ERROR_BIT`); `lastStatus` trả bản cập nhật ở lần đọc thành công. */
  statusBits: Record<string, number> = {};
  /** Nhiệt độ từng motor (°C) cho `readTemperatures`. */
  temperatures: Record<string, number> = Object.fromEntries(MOTORS.map((m) => [m, 30]));
  /** Số lần gọi `lastStatus` và `readTemperatures`. */
  statusCalls = 0;
  temperatureReads = 0;
  private status: Record<string, number> = {};
  private inFlight = 0;
  private readonly rand: () => number;
  private present: Record<string, number>;
  private goal: Record<string, number>;
  private lastT: number;

  constructor(private readonly o: FakeArmOptions) {
    this.rand = rng(o.seed ?? 1);
    const init = Object.fromEntries(MOTORS.map((m) => [`${m}.pos`, m === 'gripper' ? 30 : 0]));
    this.present = { ...init };
    this.goal = { ...init };
    this.lastT = o.clock.now();
  }

  /** Rút USB: thao tác sau đó ném `bus.disconnected` hoặc treo. */
  unplug(mode: 'error' | 'hang'): void {
    this.unplugged = mode;
    this.unpluggedAt = this.o.clock.now();
  }

  private advance(): void {
    const now = this.o.clock.now();
    const dt = now - this.lastT;
    this.lastT = now;
    if (this.o.trajectory) {
      this.present = { ...this.present, ...this.o.trajectory(now) };
      return;
    }
    if (!this.torque || dt <= 0) return;
    const a = 1 - Math.exp(-dt / (this.o.tauMs ?? 60));
    for (const k of Object.keys(this.goal)) {
      const p = this.present[k] ?? 0;
      this.present[k] = p + ((this.goal[k] ?? p) - p) * a;
    }
  }

  /** Đã rút USB: chế độ `error` ném `bus.disconnected`, chế độ `hang` treo mãi. */
  private async checkLink(): Promise<void> {
    const mode = this.unplugged;
    if (mode === 'hang') await new Promise<never>(() => undefined);
    if (mode === 'error') throw Object.assign(new Error('rút USB'), { code: 'bus.disconnected' });
  }

  private checkHalt(): void {
    if (this.halted) throw Object.assign(new Error('bus đang dừng khẩn'), { code: 'bus.halted' });
  }

  private async op<T>(latency: number, fn: () => T, lossy: 'read' | 'write' | 'none'): Promise<T> {
    if (this.inFlight > 0) this.overlaps++;
    this.inFlight++;
    try {
      this.checkHalt();
      await this.checkLink();
      await this.o.clock.sleepUntil(this.o.clock.now() + latency);
      await this.checkLink();
      this.checkHalt();
      const forced = lossy === 'read' && this.dropNext > 0;
      if (forced) this.dropNext--;
      if (forced || (lossy === 'read' && this.rand() < (this.o.lossRate ?? 0))) {
        this.lost++;
        this.lostAt.push(this.o.clock.now());
        const cost = this.o.lossCostMs ?? 0;
        if (cost > 0) await this.o.clock.sleepUntil(this.o.clock.now() + cost);
        throw Object.assign(new Error('mất gói'), { code: 'bus.timeout' });
      }
      return fn();
    } finally {
      this.inFlight--;
    }
  }

  readState(): Promise<Record<string, number>> {
    return this.op(
      this.o.readLatencyMs ?? 3,
      () => {
        this.advance();
        this.latchStatus();
        return { ...this.present };
      },
      'read',
    );
  }

  /** Như `StsBus`: byte lỗi chỉ cập nhật khi có gói trả lời hợp lệ. */
  private latchStatus(): void {
    this.status = Object.fromEntries(MOTORS.map((m) => [m, this.statusBits[m] ?? 0]));
  }

  lastStatus(): Readonly<Record<string, number>> {
    this.statusCalls++;
    return { ...this.status };
  }

  readTemperatures(): Promise<Record<string, number>> {
    return this.op(
      2,
      () => {
        this.temperatureReads++;
        this.latchStatus();
        return { ...this.temperatures };
      },
      'none',
    );
  }

  sendAction(a: Readonly<Record<string, number>>): Promise<void> {
    return this.op(
      this.o.writeLatencyMs ?? 1,
      () => {
        this.advance();
        // sync write không có gói trả lời: mất gói thì servo không nhận mà host không biết
        const delivered = this.rand() >= (this.o.lossRate ?? 0);
        this.sent.push({ t: this.o.clock.now(), action: { ...a }, delivered });
        if (delivered) this.goal = { ...this.goal, ...a };
      },
      'none',
    );
  }

  setTorque(on: boolean): Promise<void> {
    return this.op(
      1,
      () => {
        this.advance();
        if (on) this.goal = { ...this.present };
        this.torque = on;
        this.torqueLog.push({ t: this.o.clock.now(), on });
      },
      'none',
    );
  }

  applyCalibration(c: LeRobotCalibration): Promise<void> {
    return this.op(
      2,
      () => {
        if (this.torque) {
          throw Object.assign(new Error('còn motor bật torque'), { code: 'hal.torque_on' });
        }
        if (this.failNext?.op === 'apply' && this.failNext.count-- > 0) {
          throw Object.assign(new Error('ghi EEPROM lỗi'), { code: 'bus.timeout' });
        }
        this.regs = structuredClone({ ...this.regs, ...c });
        this.applyLog.push(structuredClone(c));
        this.adopted = structuredClone(c);
      },
      'none',
    );
  }

  readTorque(): Promise<boolean> {
    return this.op(1, () => this.torque, 'none');
  }

  readCalibration(): Promise<LeRobotCalibration> {
    return this.op(2, () => structuredClone(this.regs), 'none');
  }

  diagnose(): Promise<readonly Diagnostic[]> {
    return this.op(2, () => [{ motor: null, level: 'ok' as const, code: null }], 'none');
  }

  disconnect(): Promise<void> {
    return this.op(
      1,
      () => {
        this.torque = false;
      },
      'none',
    );
  }

  /**
   * Như `configure()` của HAL: tắt torque, ghi cấu hình; follower bật lại torque kiểu soft start
   * (Goal = Present), leader để tắt. `failNext` `configure`: lỗi giữa chừng, follower vẫn bật lại torque.
   */
  configure(): Promise<void> {
    if (this.hangConfigure) return new Promise<never>(() => undefined);
    return this.op(
      2,
      () => {
        this.advance();
        this.torque = false;
        this.torqueLog.push({ t: this.o.clock.now(), on: false });
        const fail = this.failNext?.op === 'configure' && this.failNext.count-- > 0;
        if (this.o.role === 'follower') {
          this.goal = { ...this.present };
          this.torque = true;
          this.torqueLog.push({ t: this.o.clock.now(), on: true });
        }
        this.afterConfigure?.();
        if (fail) throw Object.assign(new Error('ghi cấu hình lỗi'), { code: 'bus.timeout' });
        this.configures++;
      },
      'none',
    );
  }

  /** Như `useCalibration` của HAL: đòi trùng `range_min`, `range_max`, `homing_offset` với thanh ghi; không ghi gì. */
  useCalibration(c: LeRobotCalibration): Promise<void> {
    return this.op(
      2,
      () => {
        for (const m of MOTORS) {
          const want = c[m];
          const have = this.regs[m];
          if (
            !want ||
            !have ||
            want.range_min !== have.range_min ||
            want.range_max !== have.range_max ||
            want.homing_offset !== have.homing_offset
          ) {
            throw Object.assign(new Error(`${m}: calibration khác servo`), {
              code: 'hal.calibration_mismatch',
            });
          }
        }
        this.adopted = structuredClone(c);
      },
      'none',
    );
  }

  /** Đường khẩn giả: bật chốt đồng bộ, không qua mutex của runtime, không ném (theo `estopMode`). */
  emergencyTorqueOff(): Promise<EmergencyTorqueReport> {
    this.halted = true;
    this.forcedOff++;
    const all = [...MOTORS];
    const clock = this.o.clock;
    if (this.unplugged === 'error') {
      return Promise.resolve({ sent: false, confirmed: false, unconfirmed: all });
    }
    this.estopSentAt.push(clock.now());
    if (this.unplugged === 'hang') {
      return clock
        .sleepUntil(clock.now() + 300)
        .then(() => ({ sent: true, confirmed: false, unconfirmed: all }));
    }
    if (this.estopMode === 'hang') return new Promise<never>(() => undefined);
    if (this.estopMode === 'unconfirmed') {
      return clock
        .sleepUntil(clock.now() + 2)
        .then(() => ({ sent: true, confirmed: false, unconfirmed: all }));
    }
    this.advance();
    this.torque = false;
    this.torqueLog.push({ t: clock.now(), on: false });
    return clock
      .sleepUntil(clock.now() + 2)
      .then(() => ({ sent: true, confirmed: !this.torque, unconfirmed: this.torque ? all : [] }));
  }

  resume(): void {
    this.halted = false;
    this.resumes++;
  }

  /** Giá trị thô hiện tại (cho bước ghi biên độ giả). */
  raw(): Record<string, number> {
    return Object.fromEntries(
      MOTORS.map((m, i) => [m, 2048 + Math.round(400 * Math.sin(this.o.clock.now() / 300 + i))]),
    );
  }

  /** Thao tác calibrate giả (ghi thanh ghi như `set_half_turn_homings`). */
  async calibOp(fn: () => void): Promise<void> {
    await this.op(2, fn, 'none');
  }
}

export const STEPS: readonly CalibrationStep[] = [
  { id: 'prepare', messageKey: 'calib.prepare', kind: 'wait_user' },
  { id: 'middle', messageKey: 'calib.middle', kind: 'wait_user' },
  { id: 'range', messageKey: 'calib.range', kind: 'record_range' },
];

/**
 * Quy trình calibrate giả theo hợp đồng C4: bước đầu chụp `readCalibration` làm bản lưu; `finish` tự ghi
 * xuống servo (min == max thì ném, không ghi); `cancel` ghi lại bản chụp, idempotent. Đọc biên độ mỗi
 * 5 ms (nhanh hơn 30 Hz) và gọi `onRange` thêm một lần cuối khi vòng dừng.
 */
export class FakeProcedure implements CalibrationProcedure {
  readonly steps = STEPS;
  private stop = false;
  private ranges: Record<string, RangeSample> = {};
  private snapshot: LeRobotCalibration | null = null;
  /** Ép bước ghi biên độ ra min == max cho mọi motor. */
  flat = false;
  cancels = 0;

  constructor(private readonly clock: VirtualClock) {}

  async runStep(device: FakeArm, stepId: string, hooks?: CalibrationStepHooks): Promise<void> {
    if (device.failNext?.op === 'runStep' && device.failNext.count-- > 0) {
      throw Object.assign(new Error('lỗi bus giữa bước'), { code: 'bus.timeout' });
    }
    if (stepId === 'prepare') {
      this.snapshot = await device.readCalibration();
      await device.calibOp(() => {
        device.torque = false;
      });
      return;
    }
    if (stepId === 'middle') {
      // reset_calibration + set_half_turn_homings: ghi xuống servo ngay
      await device.calibOp(() => {
        for (const m of MOTORS) {
          device.regs[m] = { ...device.regs[m]!, homing_offset: 7, range_min: 0, range_max: 4095 };
        }
      });
      return;
    }
    this.stop = false;
    this.ranges = {};
    while (!this.stop) {
      if (device.unplugged === 'error') {
        throw Object.assign(new Error('rút USB'), { code: 'bus.disconnected' });
      }
      const raw = device.raw();
      for (const m of MOTORS) {
        if (m === 'wrist_roll') continue;
        const v = this.flat ? 2048 : (raw[m] ?? 0);
        const r = this.ranges[m];
        this.ranges[m] = r
          ? { min: Math.min(r.min, v), max: Math.max(r.max, v), current: v }
          : { min: v, max: v, current: v };
      }
      hooks?.onRange?.(structuredClone(this.ranges));
      await this.clock.sleepUntil(this.clock.now() + 5);
    }
    hooks?.onRange?.(structuredClone(this.ranges));
  }

  stopRecording(): Promise<void> {
    this.stop = true;
    return Promise.resolve();
  }

  async finish(device: FakeArm): Promise<LeRobotCalibration> {
    const out: Record<string, MotorCalibration> = {};
    MOTORS.forEach((m, i) => {
      const r = this.ranges[m];
      out[m] = {
        id: i + 1,
        drive_mode: 0,
        homing_offset: 7,
        range_min: m === 'wrist_roll' ? 0 : (r?.min ?? 0),
        range_max: m === 'wrist_roll' ? 4095 : (r?.max ?? 0),
      };
    });
    const flat = Object.entries(out).find(([, c]) => c.range_min === c.range_max);
    if (flat) {
      throw Object.assign(new Error(`${flat[0]}: range_min == range_max`), {
        code: 'hal.calibration_invalid',
        detail: { motors: flat[0] },
      });
    }
    await device.applyCalibration(out);
    this.snapshot = null;
    return out;
  }

  async cancel(device: FakeArm): Promise<void> {
    this.cancels++;
    this.stop = true;
    const snap = this.snapshot;
    if (!snap) return;
    await device.applyCalibration(snap);
    this.snapshot = null;
  }

  validate(c: LeRobotCalibration): readonly Diagnostic[] {
    return MOTORS.filter((m) => !c[m]).map((m) => ({
      motor: m,
      level: 'error' as const,
      code: 'hal.motor_missing' as const,
    }));
  }
}

/** Plugin giả bọc một `FakeArm` dựng sẵn. */
export function fakePlugin(
  type: string,
  arm: FakeArm,
  proc: FakeProcedure,
  hotIoTimeoutMs = 12,
): ArmPlugin {
  return {
    pluginApiVersion: PLUGIN_API_VERSION,
    type,
    joints: JOINTS,
    capabilities: {
      torqueControl: true,
      autoCalibrate: false,
      backdrivable: true,
      buses: ['main'],
      hotIoTimeoutMs,
    },
    connect: (_ctx: ConnectContext) => Promise.resolve(arm),
    calibration: proc,
  };
}

export type EventLog = { [K in keyof RuntimeEvents]: { t: number; payload: RuntimeEvents[K] }[] };

/** Dựng runtime với hai tay giả; ghi lại mọi sự kiện. */
export function harness(
  clock: VirtualClock,
  opts: {
    leader?: Partial<FakeArmOptions>;
    follower?: Partial<FakeArmOptions>;
    /** `ArmCapabilities.hotIoTimeoutMs` của hai plugin giả, mặc định 12 như SO-101. */
    hotIoTimeoutMs?: number;
    /** Cổng ghi tới recorder (C5 record); dựng `DatasetMeta` bằng `lerobotDatasetMeta`. */
    recordLink?: RuntimeDeps['recordLink'];
    options?: RuntimeDeps['options'];
  } = {},
): {
  deps: RuntimeDeps;
  leader: FakeArm;
  follower: FakeArm;
  procs: { leader: FakeProcedure; follower: FakeProcedure };
  events: EventLog;
  req: (role: ArmRole) => ArmConnectRequest;
} {
  const leader = new FakeArm({ clock, role: 'leader', seed: 11, ...opts.leader });
  const follower = new FakeArm({ clock, role: 'follower', seed: 22, ...opts.follower });
  const procs = { leader: new FakeProcedure(clock), follower: new FakeProcedure(clock) };
  const events: EventLog = {
    'runtime.state': [],
    'runtime.tick': [],
    'runtime.joints': [],
    'runtime.error': [],
    'runtime.calibration.range': [],
    'runtime.record': [],
    'runtime.servo': [],
  };
  const deps: RuntimeDeps = {
    clock,
    plugins: {
      fake_leader: fakePlugin('fake_leader', leader, procs.leader, opts.hotIoTimeoutMs),
      fake_follower: fakePlugin('fake_follower', follower, procs.follower, opts.hotIoTimeoutMs),
    },
    openTransports: () => Promise.resolve({ transports: {} }),
    emit: (event, payload) => {
      (events[event] as { t: number; payload: unknown }[]).push({ t: clock.now(), payload });
    },
    createNormalizer: testNormalizer,
    datasetMeta: lerobotDatasetMeta,
    ...(opts.recordLink ? { recordLink: opts.recordLink } : {}),
    ...(opts.options ? { options: opts.options } : {}),
  };
  const req = (role: ArmRole): ArmConnectRequest => ({
    role,
    type: role === 'leader' ? 'fake_leader' : 'fake_follower',
    buses: { main: { kind: 'fake' } },
  });
  return { deps, leader, follower, procs, events, req };
}

export const MAP = {
  leaderType: 'fake_leader',
  followerType: 'fake_follower',
  rules: MOTORS.map((m) => ({ leader: m, follower: m, scale: 1, offset: 0 })),
};

/**
 * Kết nối một tay giả rồi dùng calibration đang có trên servo của nó (như UI chọn "dùng bản trên servo"
 * hoặc file trùng servo, PLAN 3.6 mục 2).
 */
export async function connectArm(
  clock: VirtualClock,
  rt: Runtime,
  h: { req: (role: ArmRole) => ArmConnectRequest; leader: FakeArm; follower: FakeArm },
  role: ArmRole,
): Promise<ArmInfo> {
  await clock.drive(rt.connect(h.req(role)));
  await clock.drive(rt.useCalibration({ role, calibration: structuredClone(h[role].regs) }));
  return rt.armInfo(role)!;
}
