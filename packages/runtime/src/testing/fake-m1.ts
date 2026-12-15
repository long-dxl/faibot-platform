// SPDX-License-Identifier: Apache-2.0
// Tay giả kiểu Faibot M1 theo hợp đồng C4 thêm ở `contracts/m1` (PLAN 3.15), cho test runtime trước khi plugin M1
// thật và `VirtualM1` vào nhánh chính: 13 khớp (vai, khuỷu hai bên ghép đôi servo B), lift khoá, 3 bánh xe là
// `auxServos`, calibration định dạng riêng, `commandBounds`, `clearFault`, `lastRejected`. Không nhập `@faibotic/hal`:
// bảng servo khai lại ở đây theo `spec.ts` của plugin spike (tên và ID), giới hạn là số tròn dùng cho test.
import type {
  ArmDevice,
  ArmPlugin,
  CalibrationProcedure,
  CalibrationStep,
  CalibrationStepHooks,
  DeviceCalibrationDoc,
  Diagnostic,
  EmergencyTorqueReport,
  JointSpec,
  LeRobotCalibration,
  RangeSample,
  ServoRef,
} from '@faibotic/contracts';
import { PLUGIN_API_VERSION } from '@faibotic/contracts';
import type { Clock } from '../clock.ts';

export const FAKE_M1_TYPE = 'fake_m1';
export const FAKE_M1_FORMAT = 'fake-m1-calibration/1';

const SIDES = ['left', 'right'] as const;
const ARM = ['pan', 'shoulder', 'elbow', 'wrist_flex', 'wrist_roll', 'gripper'] as const;

/** 13 khớp theo thứ tự SDK: tay trái, tay phải, lift. */
export const FAKE_M1_JOINTS: readonly string[] = [
  ...SIDES.flatMap((s) => ARM.map((j) => `${s}_${j}`)),
  'lift',
];

/** Servo B của các khớp ghép đôi (ID 17–20 như `spec.SERVO_IDS`). */
export const FAKE_M1_PAIRS: Readonly<Record<string, string>> = {
  left_shoulder: 'left_shoulder_b',
  right_shoulder: 'right_shoulder_b',
  left_elbow: 'left_elbow_b',
  right_elbow: 'right_elbow_b',
};
const PAIR_IDS: Readonly<Record<string, number>> = {
  left_shoulder_b: 17,
  right_shoulder_b: 18,
  left_elbow_b: 19,
  right_elbow_b: 20,
};

/** Bánh xe: servo phụ, không thuộc khớp nào. */
export const FAKE_M1_WHEELS: readonly ServoRef[] = [0, 1, 2].map((i) => ({
  name: `wheel_${i}`,
  motorId: 13 + i,
  model: 'sts3215',
}));

const idOf = (j: string): number => {
  const i = FAKE_M1_JOINTS.indexOf(j);
  return j === 'lift' ? 16 : i + 1;
};
const modelOf = (j: string): string =>
  /_(shoulder|elbow)$/.test(j) || j === 'lift' ? 'sts3095' : 'sts3215';

/** Giới hạn mềm (độ hoặc %) của từng khớp; số tròn cho test. */
export const FAKE_M1_LIMITS: Readonly<Record<string, { min: number; max: number }>> =
  Object.fromEntries(
    FAKE_M1_JOINTS.map((j) => [
      j,
      j.endsWith('_gripper') || j === 'lift'
        ? { min: 0, max: 100 }
        : j.endsWith('_shoulder')
          ? { min: -60, max: 120 }
          : { min: -90, max: 90 },
    ]),
  );

export const FAKE_M1_JOINT_SPECS: readonly JointSpec[] = FAKE_M1_JOINTS.map((name) => {
  const b = FAKE_M1_PAIRS[name];
  const main: ServoRef = { name, motorId: idOf(name), model: modelOf(name) };
  return {
    name,
    motorId: idOf(name),
    model: modelOf(name),
    norm: name.endsWith('_gripper') || name === 'lift' ? 'range_0_100' : 'degrees',
    limits: FAKE_M1_LIMITS[name]!,
    ...(b
      ? {
          servos: [main, { name: b, motorId: PAIR_IDS[b]!, model: modelOf(name), mirrored: true }],
        }
      : {}),
    ...(name === 'lift' ? { locked: true } : {}),
  };
});

/** 20 tên servo: 13 khớp, 4 servo B, 3 bánh xe. */
export const FAKE_M1_SERVOS: readonly string[] = [
  ...FAKE_M1_JOINTS,
  ...Object.values(FAKE_M1_PAIRS),
  ...FAKE_M1_WHEELS.map((w) => w.name),
];

/** Servo được bật torque: 17 servo khớp trừ lift (khoá); không bao giờ bánh xe. */
const TORQUE_SERVOS = FAKE_M1_SERVOS.filter((n) => n !== 'lift' && !n.startsWith('wheel_'));

const hal = (code: string, message: string, detail?: Record<string, string | number>): Error =>
  Object.assign(new Error(message), { code, ...(detail ? { detail } : {}) });

/** Một gói ghi giả theo servo (để đếm: lift và bánh xe không được nhận gói ghi nào). */
export interface FakeM1Write {
  readonly t: number;
  readonly servo: string;
  readonly reg: 'Goal_Position' | 'Torque_Enable';
  readonly value: number;
}

export interface FakeM1Options {
  readonly clock: Clock;
  readonly readLatencyMs?: number;
  readonly writeLatencyMs?: number;
  /** Hằng thời gian bám goal (ms). */
  readonly tauMs?: number;
}

/** Tay M1 giả cài `ArmDevice` với các phần tuỳ chọn của C4. */
export class FakeM1Arm implements ArmDevice {
  readonly writes: FakeM1Write[] = [];
  readonly sent: { readonly t: number; readonly action: Readonly<Record<string, number>> }[] = [];
  /** Nhật ký gọi theo thứ tự (để kiểm `clearFault` sau `resume`). */
  readonly calls: string[] = [];
  torque: Record<string, boolean> = Object.fromEntries(FAKE_M1_SERVOS.map((n) => [n, false]));
  doc: DeviceCalibrationDoc | null = null;
  /** Lỗi cặp đang chốt. */
  fault: string | null = null;
  halted = false;
  /**
   * Cặp lệch cơ khí kéo dài (không tự hết sau `clearFault`): như HAL thật, `configure` và `setTorque(true)` đọc
   * lại cặp, còn lệch thì chốt lỗi và ném `hal.pair_mismatch`, không bật servo nào.
   */
  pairMisaligned: string | null = null;
  /** Lần `readState` kế tiếp: lệch cặp (tắt torque cả cặp, chốt, ném `hal.pair_mismatch`). */
  pairFaultNext: string | null = null;
  /** Thời điểm mọi lần gọi `sendAction` (kể cả lần bị từ chối). */
  readonly sendCalls: number[] = [];
  /** Số lần runtime gọi `useDeviceCalibration`. */
  useDeviceCalls = 0;
  /** Thời điểm `readState` ném `hal.pair_mismatch` gần nhất. */
  pairFaultAt: number | null = null;
  /** `setTorque(false)` không có hiệu lực (servo nuốt gói): thử đường báo cáo dự phòng của runtime. */
  ignoreTorqueOff = false;
  /** Lần `sendAction` kế tiếp ném mã này. */
  sendFaultNext: string | null = null;
  /** `configure()` ném mã này (sau khi đã tắt lại torque như HAL). */
  configureFault: string | null = null;
  /** `setTorque(true)` ném `hal.out_of_soft_limits`. */
  outOfLimits = false;
  /** Thay bảng `commandBounds()` (test biên của thiết bị). */
  boundsOverride: Record<string, { min: number; max: number }> | null = null;
  /** `useDeviceCalibration` đọc lại thấy lệch: `hal.calibration_mismatch`. */
  mismatch = false;
  /** `empty`: báo chưa xác nhận mà không nêu servo nào (`unconfirmed: []`). */
  estopMode: 'ok' | 'unconfirmed' | 'hang' | 'empty' = 'ok';
  statusBits: Record<string, number> = {};
  temperatures: Record<string, number> = Object.fromEntries(FAKE_M1_SERVOS.map((n) => [n, 30]));
  private status: Record<string, number> = {};
  private rejected: string[] = [];
  private present: Record<string, number>;
  private goal: Record<string, number>;
  private lastT: number;

  constructor(private readonly o: FakeM1Options) {
    const init = Object.fromEntries(
      FAKE_M1_JOINTS.map((j) => [`${j}.pos`, j.endsWith('_gripper') ? 20 : j === 'lift' ? 40 : 0]),
    );
    this.present = { ...init };
    this.goal = { ...init };
    this.lastT = o.clock.now();
  }

  private advance(): void {
    const now = this.o.clock.now();
    const dt = now - this.lastT;
    this.lastT = now;
    if (dt <= 0) return;
    const a = 1 - Math.exp(-dt / (this.o.tauMs ?? 60));
    for (const k of Object.keys(this.goal)) {
      const j = k.slice(0, -4);
      if (!this.torque[j]) continue;
      const p = this.present[k] ?? 0;
      this.present[k] = p + ((this.goal[k] ?? p) - p) * a;
    }
  }

  private async op<T>(ms: number, fn: () => T): Promise<T> {
    if (this.halted) throw hal('bus.halted', 'bus đang dừng khẩn');
    await this.o.clock.sleepUntil(this.o.clock.now() + ms);
    if (this.halted) throw hal('bus.halted', 'bus đang dừng khẩn');
    return fn();
  }

  private writeTorque(names: readonly string[], on: boolean): void {
    const t = this.o.clock.now();
    for (const n of names) {
      this.torque[n] = on;
      this.writes.push({ t, servo: n, reg: 'Torque_Enable', value: on ? 1 : 0 });
    }
  }

  /** Mọi servo đang bật torque. */
  torqueOn(): string[] {
    return FAKE_M1_SERVOS.filter((n) => this.torque[n]);
  }

  /** Đặt vị trí cơ học (người cầm). */
  setPresent(values: Readonly<Record<string, number>>): void {
    Object.assign(this.present, values);
  }

  readState(): Promise<Record<string, number>> {
    return this.op(this.o.readLatencyMs ?? 3, () => {
      this.advance();
      this.status = Object.fromEntries(FAKE_M1_SERVOS.map((n) => [n, this.statusBits[n] ?? 0]));
      const j = this.pairFaultNext;
      if (j) {
        this.pairFaultNext = null;
        // như `trip` của plugin M1: tắt torque cả cặp, chốt lỗi
        this.writeTorque([j, FAKE_M1_PAIRS[j]!], false);
        this.fault = `${j} lệch`;
        this.pairFaultAt = this.o.clock.now();
        throw hal('hal.pair_mismatch', `dừng cặp ghép đôi: ${j}`, { joint: j, diffDeg: 4 });
      }
      return { ...this.present };
    });
  }

  lastStatus(): Readonly<Record<string, number>> {
    return { ...this.status };
  }

  readTemperatures(): Promise<Record<string, number>> {
    return this.op(2, () => {
      this.status = Object.fromEntries(FAKE_M1_SERVOS.map((n) => [n, this.statusBits[n] ?? 0]));
      return { ...this.temperatures };
    });
  }

  sendAction(a: Readonly<Record<string, number>>): Promise<void> {
    this.sendCalls.push(this.o.clock.now());
    return this.op(this.o.writeLatencyMs ?? 1, () => {
      if (this.fault !== null) throw hal('hal.pair_mismatch', `đang chốt lỗi cặp: ${this.fault}`);
      const code = this.sendFaultNext;
      if (code) {
        this.sendFaultNext = null;
        throw hal(code, `sendAction: ${code}`);
      }
      if (!this.doc) throw hal('hal.not_calibrated', 'chưa có calibration');
      this.advance();
      const t = this.o.clock.now();
      const rejected: string[] = [];
      const accepted: Record<string, number> = {};
      for (const [k, v] of Object.entries(a)) {
        const j = k.slice(0, -4);
        if (j === 'lift') {
          rejected.push(k);
          continue;
        }
        // chốt cuối của thiết bị: tự kẹp theo giới hạn mềm
        const lim = FAKE_M1_LIMITS[j]!;
        const x = Math.min(lim.max, Math.max(lim.min, v));
        accepted[k] = x;
        for (const s of FAKE_M1_PAIRS[j] ? [j, FAKE_M1_PAIRS[j]] : [j]) {
          this.writes.push({ t, servo: s, reg: 'Goal_Position', value: x });
        }
      }
      this.rejected = rejected;
      this.sent.push({ t, action: { ...a } });
      Object.assign(this.goal, accepted);
    });
  }

  setTorque(on: boolean): Promise<void> {
    return this.op(1, () => {
      this.advance();
      if (!on) {
        if (!this.ignoreTorqueOff) this.writeTorque(FAKE_M1_SERVOS, false);
        return;
      }
      if (this.fault !== null) throw hal('hal.pair_mismatch', `đang chốt lỗi cặp: ${this.fault}`);
      this.checkPairs();
      if (this.outOfLimits) throw hal('hal.out_of_soft_limits', 'tay ngoài giới hạn mềm');
      this.goal = { ...this.present };
      this.writeTorque(TORQUE_SERVOS, true);
    });
  }

  /** Như HAL follower: bật torque kiểu soft start; `configureFault` thì tắt lại cả 20 rồi ném. */
  configure(): Promise<void> {
    return this.op(2, () => {
      this.advance();
      const code = this.configureFault;
      if (code) {
        if (!this.ignoreTorqueOff) this.writeTorque(FAKE_M1_SERVOS, false);
        throw hal(code, `configure: ${code}`);
      }
      if (this.fault !== null) throw hal('hal.pair_mismatch', `đang chốt lỗi cặp: ${this.fault}`);
      this.checkPairs();
      this.goal = { ...this.present };
      this.writeTorque(TORQUE_SERVOS, true);
    });
  }

  /** Đọc lại cặp trước khi bật torque (C4 `clearFault`): còn lệch thì chốt và ném, không bật gì. */
  private checkPairs(): void {
    const j = this.pairMisaligned;
    if (j === null) return;
    this.fault = `${j} lệch`;
    throw hal('hal.pair_mismatch', `bật torque khi cặp đang lệch: ${j}`, { joint: j, diffDeg: 5 });
  }

  emergencyTorqueOff(): Promise<EmergencyTorqueReport> {
    this.halted = true;
    this.calls.push('emergencyTorqueOff');
    const clock = this.o.clock;
    if (this.estopMode === 'hang') return new Promise<never>(() => undefined);
    if (this.estopMode === 'empty') {
      return clock
        .sleepUntil(clock.now() + 2)
        .then(() => ({ sent: false, confirmed: false, unconfirmed: [] }));
    }
    if (this.estopMode === 'unconfirmed') {
      return clock
        .sleepUntil(clock.now() + 2)
        .then(() => ({ sent: true, confirmed: false, unconfirmed: [...FAKE_M1_SERVOS] }));
    }
    this.writeTorque(FAKE_M1_SERVOS, false);
    return clock
      .sleepUntil(clock.now() + 2)
      .then(() => ({ sent: true, confirmed: true, unconfirmed: [] }));
  }

  resume(): void {
    this.halted = false;
    this.calls.push('resume');
  }

  clearFault(): void {
    this.fault = null;
    this.calls.push('clearFault');
  }

  lastRejected(): readonly string[] {
    return this.rejected;
  }

  readTorque(): Promise<boolean> {
    return this.op(1, () => this.torqueOn().length > 0);
  }

  applyCalibration(_c: LeRobotCalibration): Promise<void> {
    return Promise.reject(hal('hal.calibration_invalid', 'tay định dạng riêng'));
  }

  useCalibration(_c: LeRobotCalibration): Promise<void> {
    return Promise.reject(hal('hal.calibration_invalid', 'tay định dạng riêng'));
  }

  readCalibration(): Promise<LeRobotCalibration> {
    return this.op(2, () =>
      Object.fromEntries(
        FAKE_M1_SERVOS.map((n, i) => [
          n,
          { id: i + 1, drive_mode: 0, homing_offset: 0, range_min: 0, range_max: 4095 },
        ]),
      ),
    );
  }

  diagnose(): Promise<readonly Diagnostic[]> {
    return this.op(2, () => [{ motor: null, level: 'ok' as const, code: null }]);
  }

  disconnect(): Promise<void> {
    this.calls.push('disconnect');
    return this.op(1, () => this.writeTorque(FAKE_M1_SERVOS, false));
  }

  useDeviceCalibration(doc: DeviceCalibrationDoc): Promise<void> {
    this.useDeviceCalls++;
    if (doc.format !== FAKE_M1_FORMAT || doc.robotType !== FAKE_M1_TYPE) {
      return Promise.reject(hal('hal.calibration_invalid', 'sai format hoặc robotType'));
    }
    const missing = FAKE_M1_SERVOS.filter(
      (n) => !n.startsWith('wheel_') && doc.servos[n] === undefined,
    );
    if (missing.length > 0) {
      return Promise.reject(
        hal('hal.calibration_invalid', `thiếu servo ${missing.join(',')}`, {
          motor: missing.join(','),
        }),
      );
    }
    return this.op(3, () => {
      if (this.mismatch) throw hal('hal.calibration_mismatch', 'cặp lệch so với calibration');
      this.doc = structuredClone(doc);
    });
  }

  commandBounds(): Readonly<Record<string, { readonly min: number; readonly max: number }>> {
    if (!this.doc) return {};
    if (this.boundsOverride) return this.boundsOverride;
    return Object.fromEntries(
      FAKE_M1_JOINTS.filter((j) => j !== 'lift').map((j) => [`${j}.pos`, FAKE_M1_LIMITS[j]!]),
    );
  }
}

/** Bản calibration hợp lệ cho tay giả: quay `{zero, sign}`, kẹp `{closed, open}`, lift `{zero, countsPerM, offsetM}`. */
export function fakeM1Calibration(): DeviceCalibrationDoc {
  const servos: Record<string, Record<string, number>> = {};
  for (const n of FAKE_M1_SERVOS) {
    if (n.startsWith('wheel_')) continue;
    if (n.endsWith('_gripper')) servos[n] = { closed: 2048, open: 2900 };
    else if (n === 'lift') servos[n] = { zero: 0, countsPerM: 128000, offsetM: 0.25 };
    else servos[n] = { zero: 2048, sign: n.endsWith('_b') ? -1 : 1 };
  }
  return { format: FAKE_M1_FORMAT, robotType: FAKE_M1_TYPE, servos };
}

const STEPS: readonly CalibrationStep[] = [
  { id: 'prepare', messageKey: 'calib.m1.prepare', kind: 'wait_user' },
  { id: 'zero', messageKey: 'calib.m1.zero', kind: 'wait_user' },
  { id: 'gripper_range', messageKey: 'calib.m1.gripper_range', kind: 'record_range' },
];

/** Quy trình calibrate giả của M1: `finishDevice`, không ghi EEPROM; LeRobot `finish`/`validate` từ chối. */
export class FakeM1Procedure implements CalibrationProcedure {
  readonly steps = STEPS;
  /** `finishDevice` ném `hal.calibration_invalid` (sai tư thế chuẩn). */
  badZero = false;
  /** `finishDevice` trả bản sai `format`. */
  wrongFormat = false;
  /** `finishDevice` trả bản sai `robotType`. */
  wrongType = false;
  cancels = 0;
  private stop = false;

  constructor(private readonly clock: Clock) {}

  async runStep(_d: ArmDevice, stepId: string, hooks?: CalibrationStepHooks): Promise<void> {
    if (stepId !== 'gripper_range') return;
    this.stop = false;
    const r: Record<string, RangeSample> = {};
    let i = 0;
    while (!this.stop) {
      for (const g of ['left_gripper', 'right_gripper']) {
        const v = 2048 + Math.round(400 * Math.sin(i / 5));
        const o = r[g];
        r[g] = o
          ? { min: Math.min(o.min, v), max: Math.max(o.max, v), current: v }
          : { min: v, max: v, current: v };
      }
      hooks?.onRange?.(structuredClone(r));
      i++;
      await this.clock.sleepUntil(this.clock.now() + 5);
    }
  }

  stopRecording(): Promise<void> {
    this.stop = true;
    return Promise.resolve();
  }

  finish(): Promise<LeRobotCalibration> {
    return Promise.reject(hal('hal.calibration_invalid', 'tay định dạng riêng'));
  }

  async finishDevice(device: ArmDevice): Promise<DeviceCalibrationDoc> {
    if (this.badZero) {
      throw hal('hal.calibration_invalid', 'left_shoulder lệch 2048 quá 15°', {
        motor: 'left_shoulder',
      });
    }
    const doc = fakeM1Calibration();
    const out = this.wrongFormat
      ? { ...doc, format: 'khac/1' }
      : this.wrongType
        ? { ...doc, robotType: 'so101_follower' }
        : doc;
    if (!this.wrongFormat && !this.wrongType) await (device as FakeM1Arm).useDeviceCalibration(out);
    return out;
  }

  cancel(): Promise<void> {
    this.cancels++;
    this.stop = true;
    return Promise.resolve();
  }

  validate(): readonly Diagnostic[] {
    return [{ motor: null, level: 'error', code: 'hal.calibration_invalid' }];
  }

  validateDevice(doc: DeviceCalibrationDoc): readonly Diagnostic[] {
    return doc.format === FAKE_M1_FORMAT && doc.robotType === FAKE_M1_TYPE
      ? []
      : [{ motor: null, level: 'error', code: 'hal.calibration_invalid' }];
  }
}

/** Plugin giả bọc một `FakeM1Arm` dựng sẵn; `patch` thêm hoặc thay trường (thử kiểm plugin của runtime). */
export function fakeM1Plugin(
  arm: FakeM1Arm,
  proc: FakeM1Procedure,
  patch: Partial<Record<string, unknown>> = {},
): ArmPlugin {
  return {
    pluginApiVersion: PLUGIN_API_VERSION,
    type: FAKE_M1_TYPE,
    joints: FAKE_M1_JOINT_SPECS,
    auxServos: FAKE_M1_WHEELS,
    capabilities: {
      torqueControl: true,
      autoCalibrate: false,
      backdrivable: false,
      buses: ['main'],
      hotIoTimeoutMs: 12,
      calibrationFormat: FAKE_M1_FORMAT,
    },
    connect: () => Promise.resolve(arm),
    calibration: proc,
    ...patch,
  };
}
