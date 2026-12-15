// SPDX-License-Identifier: Apache-2.0
// Bản giả của `RuntimeApi` (C5) cho Platform khi lane runtime chưa xong: hai tay SO-101 ảo (leader có
// "người" cầm xoay theo quỹ đạo định sẵn, follower bám theo leader khi teleop), calibrate theo trình tự
// LeRobot 0.6.1, chẩn đoán, lỗi giả. Không phải trọng tài về số học: số thô và quy đổi ở đây chỉ để
// giao diện có dữ liệu hợp lý. Khi nối thật, `control.worker` dùng `packages/runtime` thay file này.
import { downloadModelToCache } from '@faibotic/policy/hub-model';
import type {
  ArmConnectRequest,
  ArmDescription,
  ArmInfo,
  ArmRole,
  DeviceCalibrationDoc,
  CalibrationStep,
  Diagnostic,
  JointMap,
  LeRobotCalibration,
  ArmCapabilities,
  DatasetHandle,
  EpisodeResult,
  MotionAck,
  MotionCommand,
  MotionConfig,
  MotionStatus,
  SecondLeaderConnectRequest,
  MotorCalibration,
  RecordDatasetRequest,
  PolicyLoadRequest,
  PolicySpec,
  PolicyStatus,
  RecordStatus,
  RolloutStatus,
  SafetyConfig,
  TickStats,
} from '@faibotic/contracts';
import { sameAsServo } from '../calibration/store.ts';
import { RpcError } from './rpc-error.ts';
import { FakeRecord, type RecordTimers } from './fake-record.ts';
import { FakeRollout, type SpecReader } from './fake-rollout.ts';
import type {
  ControlApi,
  ControlEvents,
  RuntimeEmit,
  SessionState,
  M1LiteSimFault,
  StudioSimFault,
  SimMotion,
} from './session.ts';
import {
  M1_AUX,
  M1_CAPABILITIES,
  M1_FAKE_SERVOS,
  M1_GRIPPERS,
  M1_HOME,
  M1_JOINT_NAMES,
  M1_JOINT_SPECS,
  M1_STEPS,
  M1_TYPE,
  M1_ZERO_SERVOS,
  M1_ZERO_TOLERANCE,
  buildM1Doc,
  m1DocProblem,
} from './fake-m1.ts';
import { DEVICE_SIM_FAULTS } from './session.ts';
import { MOTORS } from './motors.ts';
import {
  DEFAULT_M1_LITE_VARIANT,
  buildM1LiteCalibration,
  m1LiteCalServos,
  m1LiteDescription,
  m1LiteHome,
  type M1LiteCalServo,
  type M1LiteVariant,
} from './fake-m1lite.ts';
import { FakeMotion } from './fake-motion.ts';
import { isM1Lite, keyOf, stationOf, type M1LiteStation } from './m1lite.ts';

const isDeviceFault = (f: StudioSimFault): boolean =>
  (DEVICE_SIM_FAULTS as readonly string[]).includes(f);

export { MOTORS };

/** Dải thô thường gặp của SO-101 sau khi đặt giữa (để quỹ đạo giả quét gần hết hành trình). */
const TYPICAL_RANGE: Readonly<Record<string, readonly [number, number]>> = {
  shoulder_pan: [742, 3361],
  shoulder_lift: [835, 3215],
  elbow_flex: [911, 3087],
  wrist_flex: [1010, 3010],
  wrist_roll: [0, 4095],
  gripper: [2018, 3466],
};

/**
 * Các bước calibrate của SO-101 theo LeRobot, cùng id và khoá thông điệp với plugin SO-101 của HAL: chuẩn bị
 * (tắt torque, chụp bản cũ), đặt giữa, quét hành trình.
 */
export const SO101_STEPS: readonly CalibrationStep[] = [
  { id: 'prepare', messageKey: 'calibrate.so101.prepare', kind: 'wait_user' },
  { id: 'center', messageKey: 'calibrate.so101.center', kind: 'wait_user' },
  { id: 'range', messageKey: 'calibrate.so101.range', kind: 'record_range' },
];

/** Các bước của Faibot M1 bản gọn: cùng id với SO-101, khoá thông điệp riêng như plugin `faibot_m1_lite`. */
export const M1_LITE_STEPS: readonly CalibrationStep[] = SO101_STEPS.map((st) => ({
  ...st,
  messageKey: st.messageKey.replace('calibrate.so101.', 'calibrate.m1lite.'),
}));

const TYPES: Readonly<Record<ArmRole, string>> = {
  leader: 'so101_leader',
  follower: 'so101_follower',
};

const MAX_RES = 4095;
const HALF_TURN = 2047;

type Emit = RuntimeEmit;

interface Timers {
  now(): number;
  every(ms: number, fn: () => void): () => void;
}

/** Hạn giữ vị trí của follower sau fault, như `faultHoldMs` mặc định của runtime. */
export const FAULT_HOLD_MS = 3000;
/** Thời gian bản giả ở `estopping` trước khi có báo cáo (runtime thật: tới 400 ms). */
const ESTOPPING_MS = 100;

const realTimers: Timers = {
  now: () => performance.timeOrigin + performance.now(),
  // Hạn tuyệt đối `t0 + k·ms` như TickLoop của runtime: `setInterval(33,3)` bị làm tròn xuống 33 ms nên ra
  // 30,3 Hz thay vì 30 Hz. Trễ quá một chu kỳ thì bỏ hạn đã lỡ.
  every(ms, fn) {
    const t0 = performance.now();
    let k = 0;
    let id: ReturnType<typeof setTimeout> | undefined;
    const next = () => {
      k++;
      const now = performance.now();
      if (t0 + k * ms < now - ms) k = Math.ceil((now - t0) / ms);
      id = setTimeout(
        () => {
          fn();
          if (id !== undefined) next();
        },
        Math.max(0, t0 + k * ms - now),
      );
    };
    next();
    return () => {
      clearTimeout(id);
      id = undefined;
    };
  },
};

interface RangeRec {
  min: number;
  max: number;
  current: number;
}

interface CalibSession {
  /** Bản chụp calibration trên servo trước bước đầu, để huỷ thì ghi lại. */
  readonly snapshot: LeRobotCalibration | null;
  /** Calibration đang dùng trước khi calibrate; huỷ xong thì dùng lại (như runtime). */
  readonly previous: LeRobotCalibration | null;
  /** M1: calibration định dạng riêng đang dùng trước khi calibrate; huỷ thì dùng lại (không ghi EEPROM). */
  readonly previousDoc: DeviceCalibrationDoc | null;
  done: Set<string>;
  homing: Record<string, number> | null;
  ranges: Record<string, RangeRec> | null;
  recording: boolean;
  recordStart: number;
}

/** Phần riêng của Faibot M1 giả. */
interface M1State {
  /** Calibration định dạng riêng đang dùng (`useDeviceCalibration`, calibrate xong); không nằm trên servo. */
  doc: DeviceCalibrationDoc | null;
  /** Lỗi giả lệch cặp đang đặt: hai servo của `left_shoulder` lệch nhau. */
  pairFault: boolean;
  /** Vị trí thô của từng servo khớp ở tư thế chuẩn (zero thật của robot giả). */
  readonly zero: Readonly<Record<string, number>>;
}

/** Phần riêng của Faibot M1 bản gọn giả. */
interface LiteState {
  readonly variant: M1LiteVariant;
  /** Cấu hình robot theo loại plugin lúc kết nối: trạm bàn (12 khớp tay) hay robot di động (16 chiều). */
  readonly station: M1LiteStation;
  /** Mục của file calibration LeRobot (servo tay A, B, 3 bánh). */
  readonly servos: readonly M1LiteCalServo[];
  /** Khoá đầy đủ từng khớp theo thứ tự `joints`. */
  readonly keys: readonly string[];
  readonly limits: ReadonlyMap<string, { min: number; max: number }>;
  readonly caps: ArmCapabilities;
  /** Vị trí thô từng servo ở giữa hành trình (zero thật của robot giả). */
  readonly zero: Readonly<Record<string, number>>;
}

/** Lỗi lệch cặp giả: khớp, độ lệch, lý do như `hal.pair_mismatch` của plugin M1. */
const PAIR_DETAIL = { joint: 'left_shoulder', diffDeg: 4.2, reason: 'diff' } as const;

/** Giới hạn mềm theo khớp M1 (đơn vị thiết bị). */
const M1_LIMITS: ReadonlyMap<string, { min: number; max: number }> = new Map(
  M1_JOINT_SPECS.map((j) => [j.name, j.limits ?? { min: -180, max: 180 }]),
);
const M1_LOCKED: ReadonlySet<string> = new Set(
  M1_JOINT_SPECS.filter((j) => j.locked === true).map((j) => j.name),
);

interface FakeArm {
  readonly role: ArmRole;
  readonly type: string;
  readonly kind: 'fake' | 'webserial' | 'node';
  /** Tên khớp theo thứ tự của plugin (`pos` cùng thứ tự). */
  readonly joints: readonly string[];
  /** Faibot M1: phần riêng; SO-101: `null`. */
  readonly m1: M1State | null;
  /** Faibot M1 bản gọn: phần riêng; loại khác: `null`. */
  readonly lite: LiteState | null;
  torque: boolean;
  /** Calibration đang dùng để quy đổi (đã chọn qua `useCalibration`, ghi xuống hay calibrate xong). */
  calibration: LeRobotCalibration | null;
  fault: StudioSimFault;
  /** Vị trí khớp hiện tại, đơn vị LeRobot (độ; gripper 0–100). */
  pos: number[];
  /** Độ lệch cơ khí (thô) giữa vị trí 0 độ và 2047, mỗi tay một số khác. */
  readonly mech: number[];
  /**
   * "Người cầm" tay ảo: `human` theo quỹ đạo mặc định của bản giả (leader luôn chuyển động như trước),
   * `hold` đứng yên ở `pos`, `clip` theo lệnh twin.
   */
  hand: 'human' | 'hold' | 'clip';
}

/** Hệ số đổi radian quanh giữa hành trình sang % của gripper (nửa hành trình gripper khoảng 724 bước). */
const GRIPPER_PCT_PER_RAD = (4096 / (2 * Math.PI) / 1448) * 100;

function phase(i: number): number {
  return i * 1.3 + 0.4;
}

/** Quỹ đạo "người cầm leader": góc (độ) và gripper (0–100) theo thời gian (giây). */
export function humanPose(t: number): number[] {
  return MOTORS.map((m, i) => {
    if (m === 'gripper') return 30 + 25 * Math.sin(0.9 * t + phase(i));
    const amp = [40, 25, 30, 35, 60][i] ?? 20;
    return amp * Math.sin((0.35 + 0.07 * i) * t + phase(i));
  });
}

/** Tính calibration như LeRobot: homing, min/max; `wrist_roll` cố định 0–4095. Ném khi min == max. */
export function buildCalibration(
  homing: Readonly<Record<string, number>>,
  ranges: Readonly<Record<string, { min: number; max: number }>>,
): LeRobotCalibration {
  const out: Record<string, MotorCalibration> = {};
  MOTORS.forEach((m, i) => {
    const full = m === 'wrist_roll';
    const r = full ? { min: 0, max: MAX_RES } : ranges[m];
    if (r === undefined || r.min === r.max) {
      throw new RpcError('hal.calibration_invalid', `${m}: range_min == range_max`, false, {
        motor: m,
      });
    }
    out[m] = {
      id: i + 1,
      drive_mode: 0,
      homing_offset: homing[m] ?? 0,
      range_min: r.min,
      range_max: r.max,
    };
  });
  return out;
}

/** Dải góc (độ) cho phép theo calibration, như nhánh DEGREES của LeRobot: tâm là giữa min và max. */
function degSpan(c: MotorCalibration): number {
  return ((c.range_max - c.range_min) / 2) * (360 / MAX_RES);
}

/** Có calibration đang dùng thuộc một trong hai loại (C5 `ArmInfo.calibrated`). */
function calibrated(a: FakeArm): boolean {
  return a.calibration !== null || (a.m1?.doc ?? null) !== null;
}

/** Tên mọi servo của tay (dừng khẩn phải tắt đủ): SO-101 6 motor, M1 18 servo. */
function servoNamesOf(a: FakeArm): readonly string[] {
  if (a.lite) {
    const names = a.lite.servos.map((s) => s.name);
    return a.lite.station === 'tram_ban' ? names : [...names, 'lift_axis'];
  }
  return a.m1 ? M1_FAKE_SERVOS.map((s) => s.name) : MOTORS;
}

/** Gọi nhầm loại calibration: `runtime.invalid_argument`, `detail.field = 'calibration'` (C5). */
function wrongKind(what: string): RpcError {
  return new RpcError('runtime.invalid_argument', `${what}: sai loại calibration`, false, {
    field: 'calibration',
  });
}

/** Lỗi lệch cặp như plugin M1 ném. */
function pairMismatch(role: ArmRole): RpcError {
  return new RpcError(
    'hal.pair_mismatch',
    `${PAIR_DETAIL.joint}: hai servo lệch ${PAIR_DETAIL.diffDeg}°`,
    false,
    { ...PAIR_DETAIL, role },
  );
}

export class FakeRuntime implements ControlApi {
  /** Bản giả phục vụ cả lỗi giả theo loại thiết bị (`DEVICE_SIM_FAULTS`). */
  readonly acceptsDeviceFaults = true;

  private state: SessionState = 'idle';
  private readonly arms = new Map<ArmRole, FakeArm>();
  private readonly calib = new Map<ArmRole, CalibSession>();
  /**
   * Bản chụp chưa ghi lại được vì dừng khẩn giữa lúc calibrate (bus chốt), như runtime: ghi ở `reset`,
   * trong lúc chờ mọi `runtime.state` kèm `detail.restorePending`.
   */
  private readonly restore = new Map<ArmRole, CalibSession>();
  /** Calibration nằm trên servo của từng tay ảo; giữ qua các lần kết nối như servo thật. */
  private readonly servo = new Map<ArmRole, LeRobotCalibration>();
  private teleop: { fps: number; map: JointMap } | null = null;
  private stopLoop: (() => void) | null = null;
  private readonly t0: number;
  private tickNo = 0;
  private lastTick = 0;
  private intervals: number[] = [];
  private lastStats = 0;
  private safety: SafetyConfig = { maxRelativeTarget: null, watchdogMs: 200, clampToRange: true };
  /** Biến thể robot bản gọn giả cho lần kết nối sau (bản build giả đặt qua thông điệp riêng của worker). */
  private liteVariant: M1LiteVariant = DEFAULT_M1_LITE_VARIANT;
  /** Leader thứ hai (gói hai leader, C5 `RuntimeSecondLeaderApi`). */
  private second: ArmInfo | null = null;
  /** Nguồn lệnh UI của bản gọn (C5 `RuntimeMotionApi`). */
  private readonly motion = new FakeMotion({
    now: () => this.timers.now(),
    emitStatus: (st) => this.emit('runtime.motion', st),
    emitError: (e) => this.emit('runtime.error', e),
    sessionMotion: () => {
      const m = this.teleop?.map.motion;
      return m !== undefined && (this.state === 'teleop' || this.rec.isRecording()) ? m : null;
    },
    state: () => (this.rec.isRecording() ? 'record' : this.state),
  });

  /** Chọn biến thể robot bản gọn giả (cấu hình servo, có trần đế) cho lần kết nối sau. */
  setM1LiteVariant(v: M1LiteVariant): void {
    this.liteVariant = v;
  }

  private readonly emit: Emit;
  /** Phần C5 record (`fake-record.ts`): nhận mọi `runtime.state` để đổi `teleop` ↔ `record`. */
  private readonly rec: FakeRecord;

  /** Kho dataset giả của phần record (test): dataset có sẵn, khoá của tab khác. Không qua RPC. */
  get datasetStore(): Pick<FakeRecord, 'seedDataset' | 'lockDataset'> {
    return this.rec;
  }
  /** Phần C5 rollout (`fake-rollout.ts`). */
  private readonly roll: FakeRollout;

  constructor(
    out: Emit,
    private readonly timers: Timers = realTimers,
    record: {
      readonly timers?: RecordTimers;
      readonly storageOf?: () => Promise<{ usage: number; quota: number; persisted: boolean }>;
    } = {},
    readSpec: SpecReader = cachedSpec,
  ) {
    this.t0 = timers.now();
    this.rec = new FakeRecord(out, record.timers, record.storageOf);
    const rec = this.rec;
    this.emit = ((event: keyof ControlEvents, payload: never) => {
      if (event === 'runtime.state') {
        out('runtime.state', rec.onInnerState(payload as ControlEvents['runtime.state']));
      } else out(event, payload);
    }) as Emit;
    this.roll = new FakeRollout(
      this.emit,
      timers,
      {
        state: () => this.state,
        enter: (fps) => this.enterRollout(fps),
      },
      readSpec,
    );
  }

  // ---------- rollout (C5 rollout, bản giả) ----------

  /** Vào `rollout` qua đúng các kiểm của `startTeleop` (follower nối, có calibration, không quá nhiệt). */
  private enterRollout(fps: number): void {
    const follower = this.arm('follower');
    this.checkBus(follower);
    if (follower.m1) {
      throw new RpcError('runtime.invalid_argument', 'chưa có policy cho Faibot M1', false, {
        field: 'followerType',
      });
    }
    if (!follower.calibration)
      throw new RpcError('hal.not_calibrated', 'follower chưa có calibration');
    if (follower.fault === 'overheat') {
      // Như runtime thật (kiểm nhiệt trước configure): kèm vai, servo, nhiệt độ.
      throw new RpcError('bus.overheat', 'servo 3 quá nhiệt', false, {
        role: 'follower',
        motor: 'elbow_flex',
        temperatureC: 72,
      });
    }
    follower.torque = true;
    this.rolloutFps = fps;
    this.intervals = [];
    this.lastStats = this.timers.now();
    this.setState('rollout');
  }

  /** Tần số vòng khi đang rollout; `null` khi không rollout. */
  private rolloutFps: number | null = null;

  loadPolicy(p: PolicyLoadRequest): Promise<PolicyStatus> {
    this.notEstopping('loadPolicy');
    return this.roll.loadPolicy(p);
  }

  unloadPolicy(): Promise<void> {
    return this.roll.unloadPolicy();
  }

  getPolicy(): Promise<PolicyStatus> {
    return this.roll.getPolicy();
  }

  startRollout(p: { readonly task?: string }): Promise<RolloutStatus> {
    this.notEstopping('startRollout');
    // Bản gọn: lift mở mà chưa về gốc thì state lift không có số, policy không chạy được (như runtime thật).
    if (this.liteLiftNotHomed()) {
      return Promise.reject(
        new RpcError('hal.lift_not_homed', 'lift chưa về gốc: không chạy được policy'),
      );
    }
    return this.roll.startRollout(p);
  }

  getRollout(): Promise<RolloutStatus | null> {
    return this.roll.getRollout();
  }

  // ---------- phiên ----------

  private setState(state: SessionState, error?: RpcError): void {
    const prev = this.state;
    this.state = state;
    // Dừng khẩn, fault: đế về 0, lift mất gốc, chờ thả hết phím. Đặt lại: chờ thả hết phím.
    if (state === 'estopping' || state === 'fault') this.motion.latch(true);
    else if (state === 'idle' && (prev === 'estopped' || prev === 'fault'))
      this.motion.latch(false);
    if (state !== 'rollout' && this.roll.active) {
      this.rolloutFps = null;
      this.roll.close(error ? { code: error.code, message: error.message } : null);
    }
    const flag = this.restore.size > 0 ? { detail: { restorePending: true } } : {};
    if (error) {
      const e = {
        code: error.code,
        message: error.message,
        ...(error.detail ? { detail: error.detail } : {}),
      };
      this.emit('runtime.state', { state, error: e, ...flag });
      this.emit('runtime.error', e);
    } else this.emit('runtime.state', { state, ...flag });
  }

  /** Mọi lệnh khác bị từ chối khi đang dừng khẩn (PLAN 3.6, runtime mục 2). */
  private notEstopping(what: string): void {
    if (this.state === 'estopping') {
      throw new RpcError('runtime.invalid_state', `${what}: đang dừng khẩn`);
    }
  }

  private estopRun: Promise<void> | null = null;
  private cancelHold: (() => void) | null = null;
  /**
   * Tay chưa xác nhận tắt torque sau dừng khẩn, như `unconfirmedOff` của runtime: giữ cả khi tay đã bị ngắt
   * khỏi `arms` (ngắt cổng không làm servo tắt). Chỉ gỡ khi lượt tắt torque của chính tay đó xác nhận (kết nối
   * lại lúc phiên còn chốt, hoặc `reset` khi tay còn đó). Theo vai, không theo thiết bị.
   */
  private readonly unconfirmed = new Set<ArmRole>();
  /** Tay đã ngắt khỏi `arms` mà còn trong `unconfirmed`: giữ để báo đủ tên servo của đúng loại tay. */
  private readonly gone = new Map<ArmRole, FakeArm>();
  /** Đã dừng khẩn, chưa `reset` xong: tay vào lúc này được tắt torque ngay (như `estopLateArm`). */
  private latched = false;

  /** Một lần gọi sau `ms` theo đồng hồ của bản giả. */
  private after(ms: number, fn: () => void): () => void {
    const due = this.timers.now() + ms;
    let stop: (() => void) | null = null;
    stop = this.timers.every(Math.min(ms, 1000 / 30), () => {
      if (this.timers.now() < due) return;
      stop?.();
      fn();
    });
    return () => stop?.();
  }

  /**
   * Fault khi đang teleop: follower giữ vị trí `FAULT_HOLD_MS` (torque bật), lỗi mang `holdMs`, `holdUntil`;
   * hết hạn mà chưa đặt lại thì tắt torque follower và báo `runtime.watchdog` kèm `holdExpired`.
   */
  private faultWithHold(error: RpcError): void {
    this.teleop = null;
    const holdUntil = this.timers.now() + FAULT_HOLD_MS;
    const follower = this.arms.get('follower');
    const leader = this.arms.get('leader');
    if (leader) leader.torque = false;
    this.setState(
      'fault',
      new RpcError(error.code, error.message, false, {
        ...error.detail,
        holdMs: FAULT_HOLD_MS,
        holdUntil,
      }),
    );
    this.cancelHold?.();
    this.cancelHold = this.after(FAULT_HOLD_MS, () => {
      this.cancelHold = null;
      if (follower) follower.torque = false;
      this.emit('runtime.error', {
        code: 'runtime.watchdog',
        message: `hết hạn giữ vị trí ${FAULT_HOLD_MS} ms, đã tắt torque follower`,
        detail: { holdExpired: true, holdMs: FAULT_HOLD_MS },
      });
    });
  }

  /** Ghi calibration xuống servo ảo và dùng nó để quy đổi; `null` trả servo về giá trị xuất xưởng. */
  private write(a: FakeArm, cal: LeRobotCalibration | null): void {
    a.calibration = cal;
    if (cal) this.servo.set(a.role, cal);
    else this.servo.delete(a.role);
  }

  private arm(role: ArmRole): FakeArm {
    const a = this.arms.get(role);
    if (a === undefined) throw new RpcError('runtime.invalid_state', `chưa kết nối ${role}`);
    return a;
  }

  private ensureLoop(): void {
    if (this.stopLoop !== null || this.arms.size === 0) return;
    this.lastTick = this.timers.now();
    this.stopLoop = this.timers.every(1000 / 30, () => this.tick());
  }

  getState(): Promise<SessionState> {
    return Promise.resolve(this.rec.isRecording() ? 'record' : this.state);
  }

  getArm(role: ArmRole): Promise<ArmInfo | null> {
    const a = this.arms.get(role);
    return Promise.resolve(a ? this.info(a) : null);
  }

  /** Ghi lại bản chụp xuống servo; dùng lại calibration trước đó nếu nó trùng bản chụp (như runtime). */
  private restoreSnapshot(a: FakeArm, c: CalibSession): void {
    this.write(a, c.snapshot);
    a.calibration =
      c.previous !== null && c.snapshot !== null && sameAsServo(c.previous, c.snapshot)
        ? c.previous
        : null;
  }

  connect(req: ArmConnectRequest): Promise<ArmInfo> {
    this.notEstopping('connect');
    // Như runtime: kết nối được cả lúc `estopped`, `fault` (cắm lại tay sau dừng khẩn).
    if (this.state !== 'idle' && this.state !== 'estopped' && this.state !== 'fault') {
      throw new RpcError('runtime.busy', 'phiên đang chạy');
    }
    if (this.arms.has(req.role)) throw new RpcError('runtime.busy', `${req.role} đã kết nối`);
    const bus = Object.values(req.buses)[0];
    const kind = bus?.kind ?? 'fake';
    if (kind !== 'fake') {
      // Bản giả chỉ có robot ảo; cổng thật cần runtime thật (WP-105, WP-201).
      throw new RpcError('runtime.fake_only', 'bản giả của runtime không mở cổng thật');
    }
    const offset = req.role === 'leader' ? 37 : -52;
    const type = req.type || TYPES[req.role];
    const m1 = type === M1_TYPE;
    const lite = isM1Lite(type) ? this.makeLite(stationOf(type) ?? 'di_dong') : null;
    if ((m1 || lite) && req.role !== 'follower') {
      throw new RpcError(
        'runtime.invalid_argument',
        'Faibot M1 chỉ kết nối ở vai follower',
        false,
        {
          field: 'role',
        },
      );
    }
    const arm: FakeArm = {
      role: req.role,
      type,
      kind,
      joints: lite ? lite.desc.joints.map((j) => j.name) : m1 ? M1_JOINT_NAMES : MOTORS,
      lite: lite?.state ?? null,
      m1: m1
        ? {
            doc: null,
            pairFault: false,
            // Zero thật của robot giả: lệch 2048 vài chục bước, khác nhau từng servo (như lắp ráp thật).
            zero: Object.fromEntries(
              M1_FAKE_SERVOS.map((s) => [s.name, 2048 + ((s.id * 37) % 61) - 30]),
            ),
          }
        : null,
      torque: false,
      calibration: null,
      fault: 'none',
      pos: lite
        ? lite.desc.joints.map((j) => m1LiteHome(j.name))
        : m1
          ? M1_JOINT_NAMES.map((j) => M1_HOME[j] ?? 0)
          : humanPose(0),
      mech: MOTORS.map((_, i) => offset * (i + 1)),
      hand: m1 || lite ? 'hold' : 'human',
    };
    this.arms.set(req.role, arm);
    if (lite) this.motion.attach(lite.state.caps, lite.state.station === 'di_dong');
    // Phiên còn chốt dừng khẩn: tắt torque tay vừa vào; báo cáo của lượt này quyết định tay đã tắt chưa.
    if (this.latched) this.torqueOff([arm]);
    this.ensureLoop();
    return Promise.resolve(this.info(arm));
  }

  private makeLite(station: M1LiteStation): {
    desc: ReturnType<typeof m1LiteDescription>;
    state: LiteState;
  } {
    const v = this.liteVariant;
    const desc = m1LiteDescription(v, station);
    const servos = m1LiteCalServos(v.layout, station);
    return {
      desc,
      state: {
        variant: v,
        station,
        servos,
        keys: desc.joints.map(keyOf),
        limits: new Map(desc.joints.filter((j) => j.limits).map((j) => [j.name, { ...j.limits! }])),
        caps: desc.capabilities,
        // Zero thật của robot giả: lệch 2048 vài chục bước, khác nhau từng servo.
        zero: Object.fromEntries(servos.map((s, i) => [s.name, 2048 + ((i * 37) % 61) - 30])),
      },
    };
  }

  private info(a: FakeArm): ArmInfo {
    return { role: a.role, type: a.type, torque: a.torque, calibrated: calibrated(a) };
  }

  // ---------- thiết bị có calibration định dạng riêng (C5 RuntimeDeviceApi) ----------

  describeArm(role: ArmRole): Promise<ArmDescription | null> {
    const a = this.arms.get(role);
    if (a === undefined) return Promise.resolve(null);
    if (a.lite) {
      return Promise.resolve({ role, ...m1LiteDescription(a.lite.variant, a.lite.station) });
    }
    if (a.m1) {
      return Promise.resolve({
        role,
        type: a.type,
        joints: M1_JOINT_SPECS,
        auxServos: M1_AUX,
        capabilities: M1_CAPABILITIES,
      });
    }
    return Promise.resolve({
      role,
      type: a.type,
      joints: MOTORS.map((m, i) => ({
        name: m,
        motorId: i + 1,
        model: 'sts3215',
        norm: m === 'gripper' ? ('range_0_100' as const) : ('degrees' as const),
      })),
      auxServos: [],
      capabilities: {
        torqueControl: role === 'follower',
        autoCalibrate: false,
        backdrivable: true,
        buses: ['main'],
        hotIoTimeoutMs: 10,
      },
    });
  }

  finishDeviceCalibration(role: ArmRole): Promise<DeviceCalibrationDoc> {
    const a = this.arm(role);
    if (!a.m1) throw wrongKind('finishDeviceCalibration');
    const c = this.calib.get(role);
    if (c === undefined || c.homing === null || c.ranges === null || c.recording) {
      throw new RpcError('runtime.invalid_state', 'chưa xong các bước calibrate');
    }
    const grippers: Record<string, { closed: number; open: number }> = {};
    for (const g of M1_GRIPPERS) {
      const r = c.ranges[g];
      if (r) grippers[g] = { closed: r.min, open: r.max };
    }
    let doc: DeviceCalibrationDoc;
    try {
      doc = buildM1Doc(c.homing, grippers);
    } catch (e) {
      // Phiên calibrate vẫn còn (như `finishCalibration`).
      throw new RpcError('hal.calibration_invalid', String(e), false, {
        motors: M1_GRIPPERS.filter((g) => grippers[g] === undefined).join(','),
      });
    }
    a.m1.doc = doc;
    this.calib.delete(role);
    this.setState('idle');
    return Promise.resolve(doc);
  }

  useDeviceCalibration(p: {
    readonly role: ArmRole;
    readonly calibration: DeviceCalibrationDoc;
  }): Promise<void> {
    this.notEstopping('useDeviceCalibration');
    const a = this.arm(p.role);
    if (!a.m1) throw wrongKind('useDeviceCalibration');
    if (this.calib.has(p.role)) throw new RpcError('runtime.invalid_state', 'đang calibrate');
    if (this.state !== 'idle' && this.state !== 'estopped' && this.state !== 'fault') {
      throw new RpcError('runtime.busy', 'phiên đang chạy');
    }
    this.checkBus(a);
    const problem = m1DocProblem(p.calibration);
    if (problem !== null) {
      throw new RpcError('runtime.invalid_argument', `calibration M1: ${problem}`, false, {
        field: 'calibration',
      });
    }
    // Đọc lại vị trí: cặp đang lệch thì file không khớp robot (bản đang dùng giữ nguyên).
    if (a.m1.pairFault) {
      throw new RpcError('hal.calibration_mismatch', 'cặp left_shoulder lệch', false, {
        motor: PAIR_DETAIL.joint,
      });
    }
    a.m1.doc = p.calibration;
    return Promise.resolve();
  }

  getDeviceCalibration(role: ArmRole): Promise<DeviceCalibrationDoc | null> {
    return Promise.resolve(this.arms.get(role)?.m1?.doc ?? null);
  }

  async disconnect(role: ArmRole): Promise<void> {
    if (!this.arms.has(role)) return;
    if (this.calib.has(role)) await this.cancelCalibration(role);
    if (this.restore.delete(role)) this.setState(this.state);
    if (this.teleop) await this.stop();
    const a = this.arms.get(role);
    if (a && this.unconfirmed.has(role)) this.gone.set(role, a);
    this.arms.delete(role);
    if (a?.lite) this.motion.attach(null);
    if (this.arms.size === 0) {
      this.stopLoop?.();
      this.stopLoop = null;
    }
  }

  setTorque(p: { readonly role: ArmRole; readonly on: boolean }): Promise<void> {
    this.notEstopping('setTorque');
    const a = this.arm(p.role);
    this.checkBus(a);
    if (p.on && (this.state === 'estopped' || this.state === 'fault')) {
      throw new RpcError('runtime.invalid_state', 'cần đặt lại sau dừng khẩn');
    }
    // M1: bật torque đọc lại mọi cặp trước, còn lệch thì không bật servo nào (C4 `clearFault`).
    if (p.on && a.m1?.pairFault) {
      // Như runtime thật: lỗi thiết bị tự chốt ngoài vòng cũng vào `fault`.
      a.torque = false;
      this.setState('fault', pairMismatch(a.role));
      throw pairMismatch(a.role);
    }
    if (p.on && a.m1 && a.m1.doc === null) {
      throw new RpcError('hal.not_calibrated', 'Faibot M1 chưa có calibration');
    }
    a.torque = p.on;
    return Promise.resolve();
  }

  /** Lỗi bus giả chặn mọi lệnh tới tay. */
  private checkBus(a: FakeArm): void {
    if (a.fault === 'disconnect') throw new RpcError('bus.disconnected', 'tay ảo đã rút cáp');
    if (a.fault === 'bus_timeout') throw new RpcError('bus.timeout', 'servo 3 không trả lời', true);
  }

  diagnose(role: ArmRole): Promise<readonly Diagnostic[]> {
    const a = this.arm(role);
    this.checkBus(a);
    const t = (this.timers.now() - this.t0) / 1000;
    if (a.m1) return Promise.resolve(this.diagnoseM1(a, t));
    if (a.lite) {
      const lite = a.lite;
      return Promise.resolve(
        servoNamesOf(a).map((name, i): Diagnostic => {
          const hot = a.fault === 'overheat' && name === 'arm_left_elbow_flex';
          const values = {
            id: lite.servos.find((s) => s.name === name)?.id ?? 11,
            voltage: a.fault === 'low_voltage' ? 10.2 : 12.1 + 0.1 * Math.sin(t + i),
            temperature: hot ? 72 : 30 + (i % 7),
            position: lite.zero[name] ?? 2048,
            load: Math.round(Math.abs(6 * Math.sin(t + i))),
          };
          if (a.fault === 'motor_missing' && name === 'arm_right_wrist_flex') {
            return {
              motor: name,
              level: 'error',
              code: 'hal.motor_missing',
              values: { id: values.id },
            };
          }
          if (hot) return { motor: name, level: 'error', code: 'bus.overheat', values };
          if (a.fault === 'low_voltage')
            return { motor: name, level: 'warn', code: 'bus.low_voltage', values };
          return { motor: name, level: 'ok', code: null, values };
        }),
      );
    }
    const out: Diagnostic[] = MOTORS.map((m, i) => {
      if (a.fault === 'motor_missing' && m === 'wrist_flex') {
        return { motor: m, level: 'error', code: 'hal.motor_missing', values: { id: i + 1 } };
      }
      const hot = a.fault === 'overheat' && m === 'elbow_flex';
      const low = a.fault === 'low_voltage';
      const values = {
        id: i + 1,
        voltage: low ? 5.9 : 7.4 + 0.1 * Math.sin(t + i),
        temperature: hot ? 72 : 31 + i,
        position: Math.round(HALF_TURN + a.mech[i]! / 4),
        load: Math.round(Math.abs(8 * Math.sin(t + i))),
      };
      if (hot) return { motor: m, level: 'error', code: 'bus.overheat', values };
      if (low) return { motor: m, level: 'warn', code: 'bus.low_voltage', values };
      return { motor: m, level: 'ok', code: null, values };
    });
    return Promise.resolve(out);
  }

  /** 18 servo của M1 theo ID; lỗi giả rơi vào vai trái (quá nhiệt), yaw cổ tay trái (thiếu) như PLAN 3.15 mục F. */
  private diagnoseM1(a: FakeArm, t: number): Diagnostic[] {
    const m1 = a.m1!;
    return M1_FAKE_SERVOS.map((s, i) => {
      if (a.fault === 'motor_missing' && s.name === 'left_wrist_yaw') {
        return { motor: s.name, level: 'error', code: 'hal.motor_missing', values: { id: s.id } };
      }
      const hot = a.fault === 'overheat' && s.name === 'left_shoulder';
      const low = a.fault === 'low_voltage';
      const pair = m1.pairFault && s.name === 'left_shoulder_b';
      const values = {
        id: s.id,
        voltage: low ? 10.2 : 12.1 + 0.1 * Math.sin(t + i),
        temperature: hot ? 72 : 30 + (i % 7),
        position: (m1.zero[s.name] ?? 2048) + (pair ? 48 : 0),
        load: Math.round(Math.abs(6 * Math.sin(t + i))),
      };
      if (hot) return { motor: s.name, level: 'error', code: 'bus.overheat', values };
      if (pair) return { motor: s.name, level: 'error', code: 'hal.pair_mismatch', values };
      if (low) return { motor: s.name, level: 'warn', code: 'bus.low_voltage', values };
      return { motor: s.name, level: 'ok', code: null, values };
    });
  }

  setSafety(c: SafetyConfig): Promise<void> {
    this.safety = c;
    return Promise.resolve();
  }

  startTeleop(p: { readonly map: JointMap; readonly fps: number }): Promise<void> {
    if (this.state !== 'idle') throw new RpcError('runtime.invalid_state', `đang ${this.state}`);
    if (this.arms.get('follower')?.lite) return this.startLiteTeleop(p);
    const leader = this.arm('leader');
    const follower = this.arm('follower');
    this.checkBus(leader);
    this.checkBus(follower);
    if (!calibrated(leader) || !calibrated(follower)) {
      throw new RpcError('hal.calibration_invalid', 'cả hai tay phải có calibration');
    }
    // Bảng ghép phải đúng loại tay đang nối, cả hai chiều (bảng SO-101 cho M1, bảng M1 cho SO-101). Bảng không ghi
    // loại (chuỗi rỗng, test cũ) chỉ được với SO-101.
    const wrongFollower =
      p.map.followerType !== follower.type && (follower.m1 !== null || p.map.followerType !== '');
    const wrongLeader = p.map.leaderType !== '' && p.map.leaderType !== leader.type;
    if (wrongFollower || wrongLeader) {
      throw new RpcError(
        'runtime.invalid_argument',
        `bảng ghép ${p.map.leaderType} → ${p.map.followerType} không khớp tay đang nối`,
        false,
        { field: 'map' },
      );
    }
    if (follower.m1?.pairFault) {
      // Như runtime thật (README runtime, "Vào phiên lỗi thì nhả torque"): lỗi thiết bị tự chốt lúc vào phiên đưa
      // phiên vào `fault`, tắt torque mọi tay, chờ Đặt lại.
      follower.torque = false;
      leader.torque = false;
      this.setState('fault', pairMismatch('follower'));
      throw pairMismatch('follower');
    }
    if (follower.fault === 'overheat') {
      // Như runtime thật (kiểm nhiệt trước configure): kèm vai, servo, nhiệt độ.
      throw new RpcError('bus.overheat', 'servo 3 quá nhiệt', false, {
        role: 'follower',
        motor: 'elbow_flex',
        temperatureC: 72,
      });
    }
    follower.torque = true;
    // Như runtime thật: leader ảo đang đứng yên thì tự chạy quỹ đạo khi bắt đầu teleop.
    if (leader.hand === 'hold') leader.hand = 'human';
    this.teleop = { fps: p.fps, map: p.map };
    this.intervals = [];
    this.lastStats = this.timers.now();
    this.setState('teleop');
    this.rec.teleopStarted(p.fps);
    return Promise.resolve();
  }

  /**
   * Teleop bản gọn: bảng ghép có `motion` (khớp lái từ nguồn UI); `rules` rỗng thì không cần leader. Dòng
   * `leaderArm: 'second'` cần leader thứ hai đã nối.
   */
  private startLiteTeleop(p: { readonly map: JointMap; readonly fps: number }): Promise<void> {
    const follower = this.arm('follower');
    const lite = follower.lite!;
    this.checkBus(follower);
    if (!calibrated(follower))
      throw new RpcError('hal.not_calibrated', 'follower chưa có calibration');
    if (p.map.followerType !== follower.type) {
      throw new RpcError('runtime.invalid_argument', 'bảng ghép không khớp tay đang nối', false, {
        field: 'map',
      });
    }
    const motion = p.map.motion ?? [];
    const driven = new Set(p.map.rules.map((r) => r.follower));
    const names = new Set(follower.joints);
    for (const m of motion) {
      const j = m1LiteDescription(lite.variant, lite.station).joints.find((x) => x.name === m);
      const lockedBase = j?.command === 'velocity' && !lite.caps.base;
      const lockedLift = j?.key?.endsWith('.height_mm') === true && !lite.caps.lift;
      if (!names.has(m) || driven.has(m) || lockedBase || lockedLift) {
        throw new RpcError('runtime.invalid_joint_map', `motion: khớp ${m} không lái được`);
      }
    }
    if (p.map.rules.length > 0) {
      const leader = this.arm('leader');
      this.checkBus(leader);
      if (!calibrated(leader))
        throw new RpcError('hal.calibration_invalid', 'leader chưa có calibration');
      if (p.map.rules.some((r) => r.leaderArm === 'second') && this.second === null) {
        throw new RpcError('runtime.invalid_joint_map', 'chưa nối leader thứ hai');
      }
      if (leader.hand === 'hold') leader.hand = 'human';
    }
    if (follower.fault === 'overheat') {
      throw new RpcError('bus.overheat', 'arm_left_elbow_flex quá nhiệt', false, {
        role: 'follower',
        motor: 'arm_left_elbow_flex',
        temperatureC: 72,
      });
    }
    follower.torque = true;
    this.teleop = { fps: p.fps, map: p.map };
    this.intervals = [];
    this.lastStats = this.timers.now();
    this.setState('teleop');
    this.rec.teleopStarted(p.fps);
    return Promise.resolve();
  }

  stop(): Promise<void> {
    this.notEstopping('stop');
    // Như runtime: dừng giữa lúc ghi thì chốt episode (lưu nền) rồi về `idle`.
    this.rec.beforeStop();
    if (this.teleop || this.state === 'rollout') {
      this.teleop = null;
      this.setState('idle');
    }
    return Promise.resolve();
  }

  /**
   * Dừng khẩn như runtime bản 2: vào `estopping` ngay, gửi lệnh tắt torque mọi tay, đọc lại. Mọi tay xác
   * nhận thì `estopped`; tay mất kết nối (rút USB ảo) không đọc lại được nên vào `fault` kèm
   * `runtime.estop_incomplete`, không lúc nào báo `estopped`. Gọi lại được từ `estopping` và `fault`.
   */
  estop(): Promise<void> {
    if (this.estopRun) return this.estopRun;
    this.teleop = null;
    // Người cầm buông tay: mọi clip twin dừng.
    for (const a of this.arms.values()) a.hand = 'hold';
    this.cancelHold?.();
    this.cancelHold = null;
    // Bus chốt: chưa ghi lại được bản chụp, để tới `reset`.
    for (const [role, c] of this.calib) this.restore.set(role, c);
    this.calib.clear();
    this.latched = true;
    this.setState('estopping');
    this.estopRun = new Promise<void>((resolve) => {
      this.after(ESTOPPING_MS, () => {
        this.estopRun = null;
        this.torqueOff();
        if (this.unconfirmed.size === 0) this.setState('estopped');
        else this.setState('fault', this.incomplete());
        resolve();
      });
    });
    return this.estopRun;
  }

  /**
   * Tắt torque các tay (mặc định mọi tay đã kết nối) và cập nhật `unconfirmed`: tay mất kết nối (rút USB ảo)
   * không xác nhận được. Tay đã ngắt khỏi `arms` không có trong lượt này nên vẫn chưa xác nhận.
   */
  private torqueOff(arms: Iterable<FakeArm> = this.arms.values()): void {
    for (const a of arms) {
      if (a.fault === 'disconnect') {
        a.torque = true;
        this.unconfirmed.add(a.role);
      } else {
        a.torque = false;
        this.unconfirmed.delete(a.role);
        this.gone.delete(a.role);
      }
    }
  }

  /** Lỗi `runtime.estop_incomplete` cùng dạng `detail` với runtime (`motors` dạng `vai.motor`). */
  private incomplete(): RpcError {
    const roles = (['leader', 'follower'] as const).filter((r) => this.unconfirmed.has(r));
    const gone = roles.filter((r) => !this.arms.has(r));
    return new RpcError(
      'runtime.estop_incomplete',
      `chưa tắt được torque của ${roles.join(', ')}; rút nguồn servo ngay`,
      false,
      {
        roles: roles.join(','),
        motors: roles
          .flatMap((r) => {
            const a = this.arms.get(r) ?? this.gone.get(r);
            return (a ? servoNamesOf(a) : MOTORS).map((m) => `${r}.${m}`);
          })
          .join(','),
        sent: false,
        action: 'unplug_power',
        ...(gone.length > 0 ? { disconnected: gone.join(',') } : {}),
      },
    );
  }

  /**
   * Đặt lại: sau dừng khẩn thì tắt torque thêm một lượt; còn tay chưa xác nhận (kể cả tay đã ngắt mà chưa
   * xác nhận tắt) thì giữ `fault` và báo lại lỗi (PLAN 3.6 điểm 1).
   */
  reset(): Promise<void> {
    this.notEstopping('reset');
    if (this.latched) {
      this.torqueOff();
      if (this.unconfirmed.size > 0) {
        // Như runtime: phát lại `fault` kèm lỗi mới (có `detail.disconnected`) để UI giữ cảnh báo, rồi ném.
        const e = this.incomplete();
        this.setState('fault', e);
        return Promise.reject(e);
      }
      this.latched = false;
    }
    this.cancelHold?.();
    this.cancelHold = null;
    // `clearFault` của thiết bị: chỉ gỡ chốt; lệch cặp còn thì lần bật torque sau vẫn bị từ chối.
    for (const [role, c] of this.restore) {
      const a = this.arms.get(role);
      if (a) this.restoreSnapshot(a, c);
    }
    this.restore.clear();
    if (this.state === 'estopped' || this.state === 'fault') this.setState('idle');
    return Promise.resolve();
  }

  // ---------- calibrate ----------

  listCalibrationSteps(role: ArmRole): Promise<readonly CalibrationStep[]> {
    const a = this.arm(role);
    return Promise.resolve(a.m1 ? M1_STEPS : a.lite ? M1_LITE_STEPS : SO101_STEPS);
  }

  /** Mục file calibration LeRobot của tay: SO-101 6 motor; bản gọn theo cấu hình servo. */
  private calNames(a: FakeArm): readonly string[] {
    return a.lite ? a.lite.servos.map((s) => s.name) : MOTORS;
  }

  runCalibrationStep(p: { readonly role: ArmRole; readonly stepId: string }): Promise<void> {
    this.notEstopping('runCalibrationStep');
    const a = this.arm(p.role);
    this.checkBus(a);
    if (a.m1) return this.runM1Step(a, p.stepId);
    const step = SO101_STEPS.find((s) => s.id === p.stepId);
    if (step === undefined)
      throw new RpcError('runtime.invalid_state', `không có bước ${p.stepId}`);
    let c = this.calib.get(p.role);
    if (step.id === 'prepare') {
      if (c !== undefined) {
        throw new RpcError('hal.calibration_invalid', 'đang calibrate: huỷ trước khi bắt đầu lại');
      }
      if (this.state !== 'idle') throw new RpcError('runtime.invalid_state', `đang ${this.state}`);
      // Bước đầu: tắt torque, chụp calibration hiện có, vào phiên calibrate.
      a.torque = false;
      c = {
        snapshot: this.servo.get(p.role) ?? null,
        previous: a.calibration,
        previousDoc: null,
        done: new Set([step.id]),
        homing: null,
        ranges: null,
        recording: false,
        recordStart: 0,
      };
      this.calib.set(p.role, c);
      // Như runtime: đang calibrate thì không có calibration đang dùng.
      a.calibration = null;
      this.setState('calibrate');
      return Promise.resolve();
    }
    if (step.id === 'center') {
      if (c === undefined) throw new RpcError('runtime.invalid_state', 'chưa chạy bước chuẩn bị');
      // Đặt giữa: homing = vị trí hiện tại − 2047, ghi ngay xuống servo như `set_half_turn_homings`.
      c.homing = a.lite
        ? Object.fromEntries(
            a.lite.servos
              .filter((s) => s.kind !== 'wheel')
              .map((s) => [s.name, (a.lite!.zero[s.name] ?? 2048) - HALF_TURN]),
          )
        : Object.fromEntries(MOTORS.map((m, i) => [m, a.mech[i]!]));
      c.done.add(step.id);
      return Promise.resolve();
    }
    if (c === undefined || !c.done.has('center')) {
      throw new RpcError('runtime.invalid_state', 'cần đặt giữa trước khi quét hành trình');
    }
    c.ranges = null;
    c.recording = true;
    c.recordStart = this.timers.now();
    return Promise.resolve();
  }

  /**
   * Calibrate M1 (PLAN 3.15 mục C.3): `prepare` tắt torque cả 18 servo và kiểm đủ 18 servo; `zero` đọc 12 servo quay
   * ở tư thế chuẩn, lệch 2048 quá 15° là lắp lệch răng hoặc sai tư thế (`hal.calibration_invalid`); `gripper_range`
   * ghi hành trình hai kẹp. Lift và bánh xe không calibrate. Không ghi EEPROM.
   */
  private runM1Step(a: FakeArm, stepId: string): Promise<void> {
    const m1 = a.m1!;
    const step = M1_STEPS.find((s) => s.id === stepId);
    if (step === undefined) throw new RpcError('runtime.invalid_state', `không có bước ${stepId}`);
    let c = this.calib.get(a.role);
    if (step.id === 'prepare') {
      if (c !== undefined) {
        throw new RpcError('hal.calibration_invalid', 'đang calibrate: huỷ trước khi bắt đầu lại');
      }
      if (this.state !== 'idle') throw new RpcError('runtime.invalid_state', `đang ${this.state}`);
      a.torque = false;
      if (a.fault === 'motor_missing') {
        throw new RpcError('hal.motor_missing', 'left_wrist_yaw không trả lời', false, {
          motor: 'left_wrist_yaw',
          id: 21,
        });
      }
      c = {
        snapshot: null,
        previous: null,
        previousDoc: m1.doc,
        done: new Set([step.id]),
        homing: null,
        ranges: null,
        recording: false,
        recordStart: 0,
      };
      this.calib.set(a.role, c);
      m1.doc = null;
      this.setState('calibrate');
      return Promise.resolve();
    }
    if (step.id === 'zero') {
      if (c === undefined) throw new RpcError('runtime.invalid_state', 'chưa chạy bước chuẩn bị');
      const zeros: Record<string, number> = {};
      for (const name of M1_ZERO_SERVOS) {
        // Khớp kẹt (lỗi giả): khuỷu trái đọc lệch xa tư thế chuẩn.
        const off = a.fault === 'stuck_joint' && name === 'left_elbow' ? 400 : 0;
        const raw = (m1.zero[name] ?? 2048) + off;
        if (Math.abs(raw - 2048) > M1_ZERO_TOLERANCE) {
          throw new RpcError('hal.calibration_invalid', `${name} lệch tư thế chuẩn`, false, {
            motor: name,
          });
        }
        zeros[name] = raw;
      }
      c.homing = zeros;
      c.done.add(step.id);
      return Promise.resolve();
    }
    if (c === undefined || !c.done.has('zero')) {
      throw new RpcError('runtime.invalid_state', 'cần đo zero trước khi ghi hành trình kẹp');
    }
    c.ranges = null;
    c.recording = true;
    c.recordStart = this.timers.now();
    return Promise.resolve();
  }

  stopCalibrationRange(role: ArmRole): Promise<void> {
    const c = this.calib.get(role);
    if (c?.recording) {
      c.recording = false;
      c.done.add('range');
      this.emitRange(role, c);
    }
    return Promise.resolve();
  }

  finishCalibration(role: ArmRole): Promise<LeRobotCalibration> {
    const a = this.arm(role);
    if (a.m1) throw wrongKind('finishCalibration');
    const c = this.calib.get(role);
    if (c === undefined || c.homing === null || c.ranges === null || c.recording) {
      throw new RpcError('runtime.invalid_state', 'chưa xong các bước calibrate');
    }
    let cal: LeRobotCalibration;
    if (a.lite) {
      try {
        cal = buildM1LiteCalibration(a.lite.servos, c.homing, c.ranges);
      } catch (e) {
        throw new RpcError('hal.calibration_invalid', String(e));
      }
    } else cal = buildCalibration(c.homing, c.ranges);
    this.write(a, cal);
    this.calib.delete(role);
    this.setState('idle');
    return Promise.resolve(cal);
  }

  async cancelCalibration(role: ArmRole, toIdle = true): Promise<void> {
    const c = this.calib.get(role);
    if (c === undefined) return;
    const a = this.arms.get(role);
    if (a?.m1) a.m1.doc = c.previousDoc;
    else if (a) this.restoreSnapshot(a, c);
    this.calib.delete(role);
    if (toIdle && this.state === 'calibrate' && this.calib.size === 0) this.setState('idle');
    await Promise.resolve();
  }

  applyCalibration(p: {
    readonly role: ArmRole;
    readonly calibration: LeRobotCalibration;
  }): Promise<void> {
    if (this.state !== 'idle') throw new RpcError('runtime.invalid_state', `đang ${this.state}`);
    const a = this.arm(p.role);
    if (a.m1) throw wrongKind('applyCalibration');
    this.checkBus(a);
    if (a.torque) {
      // Như WP-109: không ghi EEPROM khi motor còn giữ lực, HAL không tự nhả torque.
      throw new RpcError('hal.torque_on', `${p.role}: torque đang bật`, false, { role: p.role });
    }
    for (const m of this.calNames(a)) {
      const c = p.calibration[m];
      if (c === undefined) {
        throw new RpcError('hal.calibration_mismatch', `thiếu ${m}`, false, { motor: m });
      }
      if (c.range_min >= c.range_max) {
        throw new RpcError('hal.calibration_invalid', `${m}: range`, false, { motor: m });
      }
    }
    this.write(a, p.calibration);
    return Promise.resolve();
  }

  /**
   * Dùng một calibration để quy đổi mà không ghi gì (C4 `useCalibration`, PLAN 3.6 điểm 2): đòi trùng servo
   * ở `homing_offset`, `range_min`, `range_max` như `is_calibrated`; lệch thì `hal.calibration_mismatch`.
   */
  useCalibration(p: {
    readonly role: ArmRole;
    readonly calibration: LeRobotCalibration;
  }): Promise<void> {
    this.notEstopping('useCalibration');
    const a = this.arm(p.role);
    if (a.m1) throw wrongKind('useCalibration');
    this.checkBus(a);
    const servo = this.servo.get(p.role);
    for (const m of this.calNames(a)) {
      const f = p.calibration[m];
      const s = servo?.[m];
      if (
        f === undefined ||
        s === undefined ||
        f.homing_offset !== s.homing_offset ||
        f.range_min !== s.range_min ||
        f.range_max !== s.range_max
      ) {
        throw new RpcError('hal.calibration_mismatch', `${m} lệch servo`, false, { motor: m });
      }
    }
    a.calibration = p.calibration;
    return Promise.resolve();
  }

  readCalibration(role: ArmRole): Promise<LeRobotCalibration> {
    const a = this.arm(role);
    this.checkBus(a);
    if (a.m1) {
      // M1 không có calibration trên servo (không ghi EEPROM): chỉ để chẩn đoán, mọi servo giá trị xuất xưởng.
      return Promise.resolve(
        Object.fromEntries(
          M1_FAKE_SERVOS.map((s) => [
            s.name,
            { id: s.id, drive_mode: 0, homing_offset: 0, range_min: 0, range_max: MAX_RES },
          ]),
        ),
      );
    }
    const onServo = this.servo.get(role);
    // Servo giữ calibration qua các lần nối; tay khác loại (đổi SO-101 ↔ bản gọn) thì coi như servo mới.
    if (onServo && this.calNames(a).every((n) => onServo[n] !== undefined))
      return Promise.resolve(onServo);
    if (a.lite) {
      return Promise.resolve(
        Object.fromEntries(
          a.lite.servos.map((s) => [
            s.name,
            { id: s.id, drive_mode: 0, homing_offset: 0, range_min: 0, range_max: MAX_RES },
          ]),
        ),
      );
    }
    // Servo mới: offset 0, giới hạn 0–4095 (như `reset_calibration`).
    return Promise.resolve(
      Object.fromEntries(
        MOTORS.map((m, i) => [
          m,
          { id: i + 1, drive_mode: 0, homing_offset: 0, range_min: 0, range_max: MAX_RES },
        ]),
      ),
    );
  }

  // ---------- ghi dataset (C5 record) ----------

  openDataset(p: RecordDatasetRequest): Promise<RecordStatus> {
    if (this.state === 'estopping') {
      return Promise.reject(new RpcError('runtime.invalid_state', 'openDataset: đang dừng khẩn'));
    }
    if (!this.arms.has('follower')) {
      return Promise.reject(
        new RpcError('runtime.invalid_state', 'chưa kết nối follower', false, { role: 'follower' }),
      );
    }
    return this.rec.openDataset(p);
  }

  startRecord(p: { readonly task: string }): Promise<{ readonly episodeIndex: number }> {
    // Bản gọn: lift mở mà chưa về gốc thì độ cao trong dataset sai; runtime chặn, không chỉ UI (ML.9). Lift khoá
    // (không khai `lift`): ghi được, cột lift là hằng 0 (docs/M1-LITE-lerobot.md mục 5).
    if (this.liteLiftNotHomed()) {
      return Promise.reject(new RpcError('hal.lift_not_homed', 'lift chưa về gốc: chưa ghi được'));
    }
    return this.rec.startRecord(p);
  }

  /** Follower bản gọn có lift mở (`capabilities.lift`) mà lift chưa về gốc. */
  private liteLiftNotHomed(): boolean {
    const lite = this.arms.get('follower')?.lite;
    return (
      lite != null &&
      lite.station === 'di_dong' &&
      lite.caps.lift !== undefined &&
      this.motion.liftState !== 'ready'
    );
  }

  stopRecord(): Promise<EpisodeResult> {
    return this.rec.stopRecord();
  }

  discardEpisode(): Promise<void> {
    return this.rec.discardEpisode();
  }

  finalizeDataset(): Promise<DatasetHandle> {
    return this.rec.finalizeDataset();
  }

  getRecord(): Promise<RecordStatus> {
    return this.rec.getRecord();
  }

  // ---------- chỉ có ở bản giả ----------

  /** Lỗi giả riêng của bản gọn chỉ có ở runtime thật (`VirtualM1Lite`); bản giả chỉ nhận `none`. */
  simM1LiteFault(p: { readonly role: ArmRole; readonly fault: M1LiteSimFault }): Promise<void> {
    if (p.fault === 'none') return Promise.resolve();
    return Promise.reject(
      new RpcError('runtime.invalid_argument', `bản giả chưa có lỗi giả ${p.fault}`, false, {
        field: 'fault',
      }),
    );
  }

  simFault(p: { readonly role: ArmRole; readonly fault: StudioSimFault }): Promise<void> {
    const a = this.arm(p.role);
    if (isDeviceFault(p.fault) && p.fault !== 'pair_mismatch') {
      // Bản giả chỉ mô phỏng lệch cặp; lỗi theo loại thiết bị khác có ở runtime thật (VirtualM1).
      throw new RpcError('runtime.invalid_argument', `bản giả chưa có lỗi giả ${p.fault}`, false, {
        field: 'fault',
      });
    }
    if (p.fault === 'pair_mismatch') {
      // Faibot M1 v0.5 mỗi khớp một servo: như runtime thật, không có lệch cặp để giả.
      throw new RpcError(
        'runtime.invalid_argument',
        'lệch cặp chỉ có ở tay có servo ghép đôi',
        false,
        {
          field: 'fault',
        },
      );
    }
    a.fault = p.fault;
    if (a.m1) a.m1.pairFault = false;
    const busy = this.state === 'teleop' || this.state === 'calibrate';
    if (p.fault === 'disconnect' && this.state === 'teleop') {
      this.faultWithHold(
        new RpcError('bus.disconnected', `${p.role} mất kết nối`, false, { role: p.role }),
      );
    } else if (p.fault === 'disconnect' && busy) {
      this.teleop = null;
      this.calib.delete(p.role);
      for (const x of this.arms.values()) if (x.fault !== 'disconnect') x.torque = false;
      this.setState('fault', new RpcError('bus.disconnected', `${p.role} mất kết nối`));
    } else if (p.fault === 'overheat' && this.state === 'teleop') {
      const motor = a.m1 ? 'left_shoulder' : 'elbow_flex';
      this.faultWithHold(new RpcError('bus.overheat', `${motor} 72 °C`, false, { motor }));
    }
    return Promise.resolve();
  }

  simPresetCalibration(role: ArmRole): Promise<void> {
    const a = this.arm(role);
    if (this.state !== 'idle') throw new RpcError('runtime.invalid_state', `đang ${this.state}`);
    if (a.lite) {
      const lite = a.lite;
      this.write(
        a,
        buildM1LiteCalibration(
          lite.servos,
          Object.fromEntries(
            lite.servos.map((s) => [s.name, (lite.zero[s.name] ?? 2048) - HALF_TURN]),
          ),
          Object.fromEntries(lite.servos.map((s) => [s.name, { min: 1048, max: 3048 }])),
        ),
      );
      return Promise.resolve();
    }
    if (a.m1) {
      // Calibration đúng của M1 giả: zero thật của từng servo, kẹp đóng 2048, mở 2900 như mặc định SDK.
      a.m1.doc = buildM1Doc(
        Object.fromEntries(M1_ZERO_SERVOS.map((n) => [n, a.m1!.zero[n] ?? 2048])),
        Object.fromEntries(M1_GRIPPERS.map((g) => [g, { closed: 2048, open: 2900 }])),
      );
      return Promise.resolve();
    }
    this.write(
      a,
      buildCalibration(
        Object.fromEntries(MOTORS.map((m, i) => [m, a.mech[i]!])),
        Object.fromEntries(
          MOTORS.map((m) => [m, { min: TYPICAL_RANGE[m]![0], max: TYPICAL_RANGE[m]![1] }]),
        ),
      ),
    );
    return Promise.resolve();
  }

  /** Tay ảo đang kết nối; tay khác (WebSerial) bị từ chối như runtime thật, không chạm bus. */
  private twinArm(role: ArmRole): FakeArm {
    const a = this.arms.get(role);
    if (a === undefined || a.kind !== 'fake') {
      throw new RpcError('runtime.invalid_argument', `tay ${role} không phải tay ảo đang kết nối`);
    }
    return a;
  }

  twinSetJoints(p: {
    readonly role: ArmRole;
    readonly joints: Readonly<Record<string, number>>;
  }): Promise<void> {
    return Promise.resolve().then(() => {
      const a = this.twinArm(p.role);
      for (const v of Object.values(p.joints)) {
        if (!Number.isFinite(v))
          throw new RpcError('runtime.invalid_argument', 'góc không hữu hạn');
      }
      a.hand = 'hold';
      // Torque bật thì servo giữ, tay người không đẩy được (như BasicRig của runtime).
      if (a.torque) return;
      a.joints.forEach((m, i) => {
        const r = p.joints[m];
        if (r === undefined || M1_LOCKED.has(m)) return;
        // Bản gọn ảo: góc theo độ như runtime thật (`VirtualM1Lite.setJoints`); tay khác: radian.
        if (a.lite) a.pos[i] = r;
        else a.pos[i] = m.endsWith('gripper') ? 50 + r * GRIPPER_PCT_PER_RAD : (r * 180) / Math.PI;
      });
    });
  }

  twinPlay(p: { readonly role: ArmRole; readonly clip: SimMotion }): Promise<void> {
    return Promise.resolve().then(() => {
      this.twinArm(p.role).hand = p.clip.kind === 'hold' ? 'hold' : 'clip';
    });
  }

  // ---------- vòng lặp ----------

  private tick(): void {
    const now = this.timers.now();
    const dt = now - this.lastTick;
    this.lastTick = now;
    this.tickNo++;
    const t = (now - this.t0) / 1000;

    const leader = this.arms.get('leader');
    for (const a of this.arms.values()) {
      if (a.fault === 'disconnect' || a.torque) continue;
      if (a.m1) continue;
      if ((a.role === 'leader' && a.hand === 'human') || a.hand === 'clip') a.pos = humanPose(t);
    }
    const follower = this.arms.get('follower');

    for (const [role, c] of this.calib) {
      if (c.recording) this.recordRange(role, c, now);
    }

    if (follower?.lite) {
      this.liteTick(follower, leader, dt, t);
    } else if (this.teleop && leader && follower) {
      this.intervals.push(dt);
      const target = this.mapToFollower(leader.pos, leader.joints, this.teleop.map, follower);
      // Servo bậc 1: đi 60% quãng còn lại mỗi tick.
      follower.pos = follower.pos.map((v, i) => v + 0.6 * ((target[i] ?? v) - v));
      if (now - this.lastStats >= 1000) this.emitStats(now);
    } else if (this.state === 'rollout' && follower) {
      // Policy giả: follower bám quỹ đạo người cầm mẫu (như phát lại một episode), qua cùng bộ kẹp biên.
      this.intervals.push(dt);
      const map: JointMap = {
        leaderType: 'so101_leader',
        followerType: 'so101_follower',
        rules: [],
      };
      const target = this.mapToFollower(humanPose(t), MOTORS, map, follower);
      follower.pos = follower.pos.map((v, i) => v + 0.6 * ((target[i] ?? v) - v));
      if (now - this.lastStats >= 1000) this.emitStats(now);
    }

    if (this.teleop && now - this.lastStats >= 1000 && follower?.lite) this.emitStats(now);
    const every = this.teleop || this.state === 'rollout' ? 1 : 3;
    if (this.tickNo % every === 0) {
      for (const a of this.arms.values()) {
        if (!calibrated(a) || a.fault === 'disconnect') continue;
        const values: Record<string, number> = {};
        a.joints.forEach((m, i) => (values[a.lite?.keys[i] ?? `${m}.pos`] = a.pos[i]!));
        this.emit('runtime.joints', { role: a.role, t: now, values });
      }
    }
  }

  /**
   * Đích của follower theo bảng ghép. SO-101: khớp không có trong bảng lấy khớp leader cùng chỉ số (bảng rỗng là ghép
   * thẳng). M1: bảng ghép một phần, khớp không có trong bảng và khớp khoá (lift) giữ vị trí hiện tại, không nhận lệnh
   * (yêu cầu TM.9); khớp có trong bảng kẹp theo giới hạn mềm.
   */
  private mapToFollower(
    leader: readonly number[],
    leaderJoints: readonly string[],
    map: JointMap,
    follower: FakeArm,
  ): number[] {
    if (follower.m1) {
      return follower.joints.map((m, i) => {
        const cur = follower.pos[i] ?? 0;
        const rule = map.rules.find((r) => r.follower === m);
        if (rule === undefined || M1_LOCKED.has(m)) return cur;
        const src = leaderJoints.indexOf(rule.leader);
        if (src < 0) return cur;
        const v = (leader[src] ?? 0) * rule.scale + rule.offset;
        const lim = M1_LIMITS.get(m)!;
        return Math.min(lim.max, Math.max(lim.min, v));
      });
    }
    return MOTORS.map((m, i) => {
      const rule = map.rules.find((r) => r.follower === m);
      const src = rule ? MOTORS.indexOf(rule.leader as (typeof MOTORS)[number]) : i;
      let v = (leader[src] ?? 0) * (rule?.scale ?? 1) + (rule?.offset ?? 0);
      const cal = follower.calibration?.[m];
      if (this.safety.clampToRange && cal) {
        if (m === 'gripper') v = Math.min(100, Math.max(0, v));
        else v = Math.min(degSpan(cal), Math.max(-degSpan(cal), v));
      }
      return v;
    });
  }

  /**
   * Một tick của bản gọn: khớp tay theo leader (bảng `rules`) hoặc jog (nguồn UI), khớp còn lại giữ; đế theo vận tốc
   * đã kẹp; lift theo độ cao. Ngoài phiên teleop thì nguồn lệnh vẫn chạy (về gốc lift, đế về 0).
   */
  private liteTick(follower: FakeArm, leader: FakeArm | undefined, dt: number, t: number): void {
    const lite = follower.lite!;
    const m = this.motion.tick(dt);
    const map = this.teleop?.map;
    if (map) this.intervals.push(dt);
    const lp = leader && map && map.rules.length > 0 ? leader.pos : null;
    const second = this.second && map ? humanPose(t + 7) : null;
    follower.joints.forEach((name, i) => {
      const key = lite.keys[i]!;
      if (key === 'x.vel') follower.pos[i] = m.base.x;
      else if (key === 'y.vel') follower.pos[i] = m.base.y;
      else if (key === 'theta.vel') follower.pos[i] = m.base.theta;
      // Lift khoá: hằng 0 (nghĩa cột lift khi khoá, như plugin thật và plugin Python).
      else if (key.endsWith('.height_mm')) follower.pos[i] = lite.caps.lift ? m.liftMm : 0;
      else if (map && follower.torque) {
        const lim = lite.limits.get(name) ?? { min: -180, max: 180 };
        const cur = follower.pos[i] ?? 0;
        const rule = map.rules.find((r) => r.follower === name);
        let target = cur;
        if (rule) {
          const src = rule.leaderArm === 'second' ? second : lp;
          const li = MOTORS.indexOf(rule.leader as (typeof MOTORS)[number]);
          if (src && li >= 0)
            target = cur + 0.6 * ((src[li] ?? 0) * rule.scale + rule.offset - cur);
        } else {
          target = cur + (m.jog[key] ?? 0) * (dt / 1000);
        }
        follower.pos[i] = Math.min(lim.max, Math.max(lim.min, target));
      }
    });
  }

  // ---------- nguồn lệnh UI của bản gọn (C5 RuntimeMotionApi, bản giả) ----------

  setMotionCommand(c: MotionCommand): Promise<MotionAck> {
    return this.motion.setMotionCommand(c);
  }

  setMotionConfig(c: MotionConfig): Promise<void> {
    return this.motion.setMotionConfig(c);
  }

  getMotionConfig(): Promise<MotionConfig> {
    return this.motion.getMotionConfig();
  }

  getMotion(): Promise<MotionStatus> {
    return this.motion.getMotion();
  }

  homeLift(): Promise<void> {
    this.notEstopping('homeLift');
    const f = this.arms.get('follower');
    if (!f?.lite || f.lite.station === 'tram_ban') {
      return Promise.reject(
        new RpcError('runtime.invalid_argument', 'follower không có lift', false, {
          field: 'lift',
        }),
      );
    }
    return this.motion.homeLift();
  }

  // ---------- leader thứ hai (C5 RuntimeSecondLeaderApi, bản giả) ----------

  connectSecondLeader(req: SecondLeaderConnectRequest): Promise<ArmInfo> {
    if (this.state !== 'idle') throw new RpcError('runtime.invalid_state', `đang ${this.state}`);
    if (this.second !== null) throw new RpcError('runtime.busy', 'đã có leader thứ hai');
    const kind = Object.values(req.buses)[0]?.kind ?? 'fake';
    if (kind !== 'fake')
      throw new RpcError('runtime.fake_only', 'bản giả của runtime không mở cổng thật');
    const first = this.arms.get('leader');
    if (first && first.type !== req.type) {
      throw new RpcError(
        'runtime.invalid_argument',
        'leader thứ hai khác loại leader thứ nhất',
        false,
        {
          field: 'type',
        },
      );
    }
    for (const m of MOTORS) {
      if (req.calibration[m] === undefined) {
        throw new RpcError('hal.calibration_mismatch', `thiếu ${m}`, false, { motor: m });
      }
    }
    this.second = { role: 'leader', type: req.type, torque: false, calibrated: true };
    return Promise.resolve(this.second);
  }

  disconnectSecondLeader(): Promise<void> {
    if (this.teleop?.map.rules.some((r) => r.leaderArm === 'second')) {
      throw new RpcError('runtime.busy', 'phiên đang dùng leader thứ hai');
    }
    this.second = null;
    return Promise.resolve();
  }

  getSecondLeader(): Promise<ArmInfo | null> {
    return Promise.resolve(this.second);
  }

  diagnoseSecondLeader(): Promise<readonly Diagnostic[]> {
    if (this.second === null)
      throw new RpcError('runtime.invalid_state', 'chưa nối leader thứ hai');
    return Promise.resolve(
      MOTORS.map((m, i) => ({
        motor: m,
        level: 'ok' as const,
        code: null,
        values: { id: i + 1, voltage: 5, temperature: 30 + i, position: 2048, load: 0 },
      })),
    );
  }

  private emitStats(now: number): void {
    const iv = this.intervals.splice(0);
    const window = (now - this.lastStats) / 1000;
    this.lastStats = now;
    const period = 1000 / (this.teleop?.fps ?? this.rolloutFps ?? 30);
    const dev = iv.map((x) => Math.abs(x - period)).sort((a, b) => a - b);
    const p95 = dev[Math.min(dev.length - 1, Math.floor(dev.length * 0.95))] ?? 0;
    const stats: TickStats = {
      hz: iv.length / window,
      jitterP95Ms: p95,
      busErrorRate: 0,
      latencyP95Ms: period + p95,
      missedDeadlines: iv.filter((x) => x > period * 1.5).length,
    };
    this.emit('runtime.tick', stats);
  }

  private recordRange(role: ArmRole, c: CalibSession, now: number): void {
    const a = this.arms.get(role);
    if (!a) return;
    const s = Math.min(1, (now - c.recordStart) / 3000);
    const t = (now - this.t0) / 1000;
    const ranges = c.ranges ?? {};
    if (a.lite) {
      a.lite.servos.forEach((sv, i) => {
        if (sv.kind !== 'measure') return;
        const v = Math.round(2048 + 1000 * s * Math.sin(2.2 * t + phase(i)) * 1.02);
        const r = ranges[sv.name];
        if (r === undefined) ranges[sv.name] = { min: v, max: v, current: v };
        else {
          r.min = Math.min(r.min, v);
          r.max = Math.max(r.max, v);
          r.current = v;
        }
      });
      c.ranges = ranges;
      this.emitRange(role, c);
      return;
    }
    if (a.m1) {
      M1_GRIPPERS.forEach((g, i) => {
        // Kẹp M1 giả: đóng quanh 2048, mở tới khoảng 2900 (như mặc định SDK).
        const v = Math.round(2474 + 426 * s * Math.sin(2.2 * t + phase(i)) * 1.02);
        const r = ranges[g];
        if (r === undefined) ranges[g] = { min: v, max: v, current: v };
        else {
          r.min = Math.min(r.min, v);
          r.max = Math.max(r.max, v);
          r.current = v;
        }
      });
      c.ranges = ranges;
      this.emitRange(role, c);
      return;
    }
    MOTORS.forEach((m, i) => {
      if (m === 'wrist_roll') return;
      const [lo, hi] = TYPICAL_RANGE[m]!;
      const mid = (lo + hi) / 2;
      const stuck = a.fault === 'stuck_joint' && m === 'wrist_flex';
      const cur = stuck
        ? HALF_TURN
        : Math.round(mid + ((hi - lo) / 2) * s * Math.sin(2.2 * t + phase(i)) * 1.02);
      const v = Math.min(MAX_RES, Math.max(0, cur));
      const r = ranges[m];
      if (r === undefined) ranges[m] = { min: v, max: v, current: v };
      else {
        r.min = Math.min(r.min, v);
        r.max = Math.max(r.max, v);
        r.current = v;
      }
    });
    c.ranges = ranges;
    this.emitRange(role, c);
  }

  private emitRange(role: ArmRole, c: CalibSession): void {
    if (c.ranges === null) return;
    const motors: Record<string, { min: number; max: number; current: number }> = {};
    for (const [m, r] of Object.entries(c.ranges)) motors[m] = { ...r };
    this.emit('runtime.calibration.range', { role, t: this.timers.now(), motors });
  }
}

/**
 * Chữ ký policy main đã tải vào Cache Storage (`@faibotic/policy/hub-model`). Bản giả không có cổng policy: đọc
 * cache bằng chính hàm tải với `fetch` luôn từ chối, nên chưa có trong cache thì báo `policy.load_failed`
 * `not_cached`, không gọi mạng.
 */
async function cachedSpec(repo: string, revision: string): Promise<PolicySpec> {
  const caches = (globalThis as { caches?: CacheStorage }).caches;
  if (caches === undefined) {
    throw new RpcError('policy.load_failed', 'không có Cache Storage', false, {
      reason: 'not_cached',
    });
  }
  try {
    const r = await downloadModelToCache({
      repo,
      revision,
      caches,
      fetch: () => Promise.reject(new Error('control.worker không tải model')),
    });
    return r.spec;
  } catch {
    throw new RpcError('policy.load_failed', 'model chưa có trong cache', false, {
      reason: 'not_cached',
    });
  }
}
