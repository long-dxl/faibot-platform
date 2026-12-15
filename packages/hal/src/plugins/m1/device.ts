// SPDX-License-Identifier: Apache-2.0
// Thiết bị Faibot M1 v0.5 (P-L, tay AM-ARM200 6+1): 15 khớp, 18 servo trên ba bus (`left` = BUS_L, `right` = BUS_R,
// `base` = BUS_B: bánh xe và lift), hoặc một bus `main` ở chế độ bàn thử. Mỗi khớp một servo; bản ghép đôi P-A (lịch
// sử, `paired`) thêm servo B cho vai và khuỷu (lắp đối xứng, hướng và zero riêng) và giám sát cặp (lệch góc, chênh tải,
// servo im lặng hay báo lỗi). Kẹp giới hạn mềm và giới hạn ghép như `FeetechBackend.write_joints` của SDK M1. IO servo
// đi qua `FeetechArmDevice` (một StsBus mỗi bus), nên dừng khẩn, tắt torque, chẩn đoán dùng chung đường đã kiểm của
// SO-101.
//
// Quy tắc an toàn (mỗi quy tắc có test trong test/m1*.test.ts):
// - Bánh xe (ID 13–15) không bao giờ được bật torque; lift (ID 16) khoá mặc định: không bật torque, không ghi Goal,
//   `configure()` không ghi gì lên lift. Tắt torque, dừng khẩn, ngắt kết nối luôn gồm mọi servo trên mọi bus.
// - Lỗi cặp tắt torque cả cặp và chốt tới `clearFault()`; `clearFault()` chỉ xoá chốt, `setTorque(true)` đo lại mọi
//   cặp trước khi bật và không bật servo nào khi cặp còn lệch.
// - Bật torque: Torque_Limit theo nhóm (`spec.TORQUE_LIMIT_PCT`), Goal = Present, Torque_Enable 1, Lock 1, đọc lại;
//   hỏng giữa chừng thì tắt mọi servo.
// - Chưa có calibration đang dùng: không đọc trạng thái, không nhận lệnh, không bật torque (`hal.not_calibrated`).
import type {
  ArmDevice,
  DeviceCalibrationDoc,
  Diagnostic,
  EmergencyTorqueReport,
  JointSpec,
  LeRobotCalibration,
  Reg,
  SerialTransport,
} from '@faibotic/contracts';
import { BusError } from '@faibotic/feetech';
import { FeetechArmDevice, REAL_CLOCK, type DeviceClock } from '../../device.ts';
import { HalError } from '../../errors.ts';
import { m1CalibrationFromDoc, m1CalibrationToDoc, validateM1CalibrationDoc } from './caldoc.ts';
import { clampPose, safeStep, softLimits, violations, type M1Pose } from './limits.ts';
import {
  fromRaw,
  LIFT_RANGE_M,
  LIFT_SPEED_MAX,
  M1_BENCH_BUS,
  M1_JOINTS,
  m1Pairs,
  m1Servos,
  m1TorqueLimits,
  PAIR_FAULT_CYCLES,
  PAIR_LOAD_FLOOR_PERMILLE,
  PAIR_MAX_LOAD_DIFF_RATIO,
  PAIR_MAX_POS_DIFF_DEG,
  toRaw,
  type M1BusMode,
  type M1Calibration,
  type M1LiftCal,
  type M1Servo,
} from './spec.ts';

const RAD = Math.PI / 180;
const LIFT_SPAN = LIFT_RANGE_M[1] - LIFT_RANGE_M[0];

/**
 * Đơn vị ở biên `ArmDevice` (khoá `<khớp>.pos`): khớp quay theo độ, kẹp 0–100 %, lift theo % hành trình
 * (0 = 0 m, 100 = 0,45 m). Bên trong và calibration của M1 dùng SI như SDK (rad, %, m).
 */
export function m1UserToSi(joint: string, v: number): number {
  if (joint === 'lift') return LIFT_RANGE_M[0] + (v / 100) * LIFT_SPAN;
  if (joint.endsWith('_gripper')) return v;
  return v * RAD;
}

/** Ngược của `m1UserToSi`. */
export function m1SiToUser(joint: string, v: number): number {
  if (joint === 'lift') return ((v - LIFT_RANGE_M[0]) / LIFT_SPAN) * 100;
  if (joint.endsWith('_gripper')) return v;
  return v / RAD;
}

/** Tuỳ chọn thiết bị M1. */
export interface M1DeviceOptions {
  /**
   * Calibration dùng ngay khi kết nối (bus ảo, test). Bỏ trống: chưa có calibration, phải `useDeviceCalibration`
   * hoặc calibrate xong mới đọc trạng thái, ra lệnh, bật torque. Bản truyền vào được kiểm như file.
   */
  readonly calibration?: M1Calibration;
  /** Ngưỡng lệch góc hai servo của một cặp (độ, khung khớp). Mặc định SDK 3°; chỉ đổi trong mã. */
  readonly pairMaxPosDiffDeg?: number;
  /** Số lần đọc liên tiếp vượt ngưỡng (góc hoặc tải) mới dừng cặp. Mặc định SDK 3. */
  readonly pairFaultCycles?: number;
  /** Hạn mỗi lần đọc của vòng nóng (ms). */
  readonly hotIoTimeoutMs?: number;
  /** Sai số cho phép khi bật torque mà tay nằm ngoài giới hạn mềm (độ, như `soft_limit_tol_deg` của SDK). */
  readonly softLimitTolDeg?: number;
  /**
   * Lift đã kiểm trên phần cứng (chế độ bước nhiều vòng, hướng, công tắc hành trình). Mặc định `false`: lift
   * bị khoá, không bật torque, không ra lệnh (khoá `lift.pos` bị bỏ, báo ở `lastRejected()`), `configure()`
   * không ghi gì lên lift, vẫn đọc vị trí. Chỉ đặt `true` trong mã sau một ADR có số đo trên phần cứng.
   */
  readonly liftVerified?: boolean;
  /**
   * Bản ghép đôi P-A (lịch sử, `spec.PA_PAIRED_JOINTS`): vai và khuỷu mỗi bên thêm servo B (ID 17–20), giám sát cặp.
   * Mặc định `false`: P-L, mỗi khớp một servo (`spec.PAIRED_JOINTS` rỗng).
   */
  readonly paired?: boolean;
  /** Cách nối bus: `split` (mặc định) ba bus `left`, `right`, `base` như robot; `bench` một bus `main`. */
  readonly busMode?: M1BusMode;
}

/** Các khớp ghép đôi trong `pairs` có servo A hoặc B nằm trong `names`. */
function pairsOf(pairs: Readonly<Record<string, string>>, names: readonly string[]): string[] {
  return Object.entries(pairs)
    .filter(([j, b]) => names.includes(j) || names.includes(b))
    .map(([j]) => j);
}

/** Lý do dừng cặp. */
export type M1PairFaultReason = 'position' | 'load' | 'silent' | 'status';

/** Lỗi cặp đang chốt. */
export interface M1PairFault {
  /** Khớp ghép đôi đã dừng (cả hai servo tắt torque). */
  readonly joints: readonly string[];
  readonly reason: M1PairFaultReason;
  /** Chênh góc lớn nhất của các khớp bị dừng lúc dừng (độ, khung khớp). */
  readonly diffDeg: number;
  /** Đọc lại thấy cả cặp đã tắt torque; `false` thì đã đi đường dừng khẩn mọi servo. */
  readonly confirmed: boolean;
  readonly message: string;
}

/** Cách xét cặp ở một lần đọc. */
type PairCheck = 'cycles' | 'now' | 'none';

/** Tay M1 đã kết nối. */
export class M1ArmDevice implements ArmDevice {
  /** IO servo theo tên servo SDK (18 servo P-L, 22 khi `paired`). */
  private readonly io: FeetechArmDevice;
  /** Bảng servo theo cách lắp. */
  readonly servos: readonly M1Servo[];
  /** Khớp ghép đôi -> servo B (P-L: rỗng). */
  readonly pairs: Readonly<Record<string, string>>;
  /** Servo đọc vị trí: mọi servo trừ bánh xe. */
  private readonly posServos: readonly string[];
  /** Servo của các cặp ghép đôi: đọc tải để giám sát chênh tải. */
  private readonly pairServos: readonly string[];
  private readonly wheelNames: readonly string[];
  /** Servo được bật torque: servo khớp, trừ lift khi lift còn khoá; không bao giờ có bánh xe. */
  private readonly torqueServos: readonly string[];
  private readonly liftOn: boolean;
  private rejected: string[] = [];
  private cal: M1Calibration | null = null;
  private doc: DeviceCalibrationDoc | null = null;
  /**
   * Lỗi cặp đang chốt; khác `null` thì không nhận lệnh, không bật torque tới `clearFault()`. Để công khai cho
   * test chèn một lần dừng cặp đến giữa chừng (như từ một lần đọc chạy song song).
   */
  fault: M1PairFault | null = null;
  /** Chênh góc gần nhất của từng cặp (độ). */
  readonly pairDiffDeg: Record<string, number> = {};
  /** Chênh tải tương đối gần nhất của từng cặp (công thức SDK, xem `loadBad`). */
  readonly pairLoadRatio: Record<string, number> = {};
  private readonly pairBad: Record<string, number> = {};
  private readonly pairMax: number;
  private readonly pairCycles: number;
  private readonly softTol: number;
  private readonly hotIoTimeoutMs: number | undefined;
  /** Đích đã ra lệnh gần nhất (SI), gốc của kẹp ghép và `safeStep`; `null` thì đọc lại trước lệnh sau. */
  private cmd: Record<string, number> | null = null;
  private clamped: string[] = [];

  constructor(
    transports: Readonly<Record<string, SerialTransport>>,
    clock: DeviceClock = REAL_CLOCK,
    o: M1DeviceOptions = {},
  ) {
    this.servos = m1Servos(o.paired === true);
    this.pairs = m1Pairs(o.paired === true);
    this.posServos = this.servos.filter((s) => s.role !== 'wheel').map((s) => s.name);
    this.pairServos = Object.entries(this.pairs).flatMap(([a, b]) => [a, b]);
    this.wheelNames = this.servos.filter((s) => s.role === 'wheel').map((s) => s.name);
    const bench = o.busMode === 'bench';
    const specs: JointSpec[] = this.servos.map((s) => ({
      name: s.name,
      motorId: s.id,
      model: s.model,
      norm: 'degrees',
      bus: bench ? M1_BENCH_BUS : s.bus,
    }));
    this.io = new FeetechArmDevice(specs, transports, clock, {
      ...(o.hotIoTimeoutMs !== undefined ? { hotIoTimeoutMs: o.hotIoTimeoutMs } : {}),
    });
    this.pairMax = (o.pairMaxPosDiffDeg ?? PAIR_MAX_POS_DIFF_DEG) * RAD;
    this.pairCycles = o.pairFaultCycles ?? PAIR_FAULT_CYCLES;
    this.softTol = (o.softLimitTolDeg ?? 1) * RAD;
    this.hotIoTimeoutMs = o.hotIoTimeoutMs;
    for (const j of Object.keys(this.pairs)) this.pairBad[j] = 0;
    this.liftOn = o.liftVerified === true;
    this.torqueServos = this.posServos.filter((n) => this.liftOn || n !== 'lift');
    if (o.calibration) {
      const doc = m1CalibrationToDoc(o.calibration, o.paired === true);
      this.checkDoc(doc);
      this.adopt(doc);
    }
  }

  /** Đồng hồ của thiết bị (quy trình calibrate dùng). */
  get clock(): DeviceClock {
    return this.io.clock;
  }

  /** `true` khi lift đã mở khoá (`liftVerified`). */
  get liftUnlocked(): boolean {
    return this.liftOn;
  }

  /** Khoá bị bỏ ở lệnh `sendAction` gần nhất: lift khi còn khoá, giá trị không hữu hạn. */
  lastRejected(): readonly string[] {
    return this.rejected;
  }

  /** Khoá bị kẹp (giới hạn mềm, giới hạn ghép, `safeStep`) ở lệnh `sendAction` gần nhất. */
  lastClamped(): readonly string[] {
    return this.clamped;
  }

  /** Đích đã ra lệnh gần nhất (SI), hoặc `null`. */
  get commanded(): M1Pose | null {
    return this.cmd;
  }

  /** Calibration đang dùng (file `faibot-m1-calibration/1`), hoặc `null`. */
  get deviceCalibration(): DeviceCalibrationDoc | null {
    return this.doc;
  }

  private requireCal(action: string): M1Calibration {
    if (!this.cal) throw new HalError('hal.not_calibrated', `${action}: M1 chưa có calibration`);
    return this.cal;
  }

  private pairError(f: M1PairFault, action: string): HalError {
    return new HalError('hal.pair_mismatch', `${action}: dừng cặp ghép đôi: ${f.message}`, {
      joint: f.joints.join(','),
      motor: f.joints.join(','),
      diffDeg: f.diffDeg,
      reason: f.reason,
      confirmed: f.confirmed ? 1 : 0,
    });
  }

  private requireNoFault(action: string): void {
    if (this.fault !== null) throw this.pairError(this.fault, action);
  }

  /**
   * Đọc vị trí mọi servo trừ bánh xe (một SYNC_READ mỗi bus), quy về khớp (SI); khớp ghép đôi lấy trung bình hai servo như SDK. Giám sát
   * cặp, cặp hỏng thì tắt torque cả cặp và chốt lỗi (`latch`) nhưng KHÔNG ném: bên gọi kiểm `fault` sau lần đọc.
   * - Vòng nóng (`'cycles'`, `'none'`): gói đọc hỏng thì đọc lại ngay MỘT lần trong cùng tick (không thử lại thêm);
   *   lần hai vẫn hỏng thì xử như servo im lặng. Bật torque (`'now'`): thử lại theo mặc định của bus.
   * - Servo của cặp im lặng: chốt rồi ném `hal.pair_mismatch` (servo khác im lặng: ném lại lỗi bus). Servo của cặp
   *   có bit lỗi trong gói trả lời: chốt.
   * - `'cycles'` (vòng nóng), như `_pair_bad` của SDK: mỗi lần đọc, cặp "xấu" khi lệch góc quá ngưỡng HOẶC chênh tải
   *   quá 20 % (đọc thêm một SYNC_READ Present_Load của servo cặp); một bộ đếm chung, xấu `pairFaultCycles` lần
   *   liên tiếp thì chốt, một lần tốt thì về 0. `'now'`: lệch góc một lần là chốt (bật torque). `'none'`: không xét.
   * Cặp đã chốt thì không xét lại (đã tắt torque).
   */
  private async readJoints(
    cal: M1Calibration,
    check: PairCheck,
    timeoutMs: number | undefined,
  ): Promise<{ q: Record<string, number>; raw: Record<string, number> }> {
    const before = this.fault;
    const raw = await this.readHot('Present_Position', this.posServos, check, timeoutMs);
    const status = this.io.lastStatus();
    const latched = new Set(this.fault?.joints ?? []);
    const erring = pairsOf(
      this.pairs,
      this.posServos.filter((n) => (status[n] ?? 0) !== 0),
    ).filter((j) => !latched.has(j));
    if (erring.length > 0) await this.latch(erring, 'status', 'servo của cặp báo lỗi');
    const v: Record<string, number> = {};
    for (const n of this.posServos) v[n] = fromRaw(cal[n]!, raw[n]!);
    const q: Record<string, number> = {};
    for (const j of M1_JOINTS) q[j] = v[j]!;
    const off = new Set(this.fault?.joints ?? []);
    const posBad = new Set<string>();
    for (const [j, b] of Object.entries(this.pairs)) {
      q[j] = 0.5 * (v[j]! + v[b]!);
      const d = Math.abs(v[j]! - v[b]!);
      this.pairDiffDeg[j] = d / RAD;
      if (d > this.pairMax) posBad.add(j);
    }
    if (check === 'now') {
      const bad = [...posBad].filter((j) => !off.has(j));
      if (bad.length > 0) await this.latch(bad, 'position', this.describe(bad, posBad));
    } else if (check === 'cycles') {
      // vừa dừng cặp ở lần đọc này (có thể đã dừng khẩn, bus chốt): không đọc thêm tải
      const loadBad =
        this.fault === before ? await this.loadBad(cal, timeoutMs) : new Set<string>();
      const bad: string[] = [];
      for (const j of Object.keys(this.pairs)) {
        if (off.has(j)) continue;
        this.pairBad[j] = posBad.has(j) || loadBad.has(j) ? this.pairBad[j]! + 1 : 0;
        if (this.pairBad[j] >= this.pairCycles) bad.push(j);
      }
      if (bad.length > 0) {
        const pos = bad.some((j) => posBad.has(j));
        await this.latch(bad, pos ? 'position' : 'load', this.describe(bad, posBad));
      }
    }
    return { q, raw };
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

  /**
   * Đọc một thanh ghi ở vòng nóng: hỏng thì đọc lại ngay một lần (không chờ tick sau); vẫn hỏng thì
   * `silentError`. `'now'`: một lần đọc, thử lại theo mặc định của bus.
   */
  private async readHot(
    reg: Reg,
    names: readonly string[],
    check: PairCheck,
    timeoutMs: number | undefined,
  ): Promise<Record<string, number>> {
    if (check === 'now') {
      try {
        return await this.io.readRaw(reg, names, undefined, timeoutMs);
      } catch (e) {
        throw await this.silentError(e);
      }
    }
    try {
      return await this.io.readRaw(reg, names, 0, timeoutMs);
    } catch (first) {
      if (
        first instanceof BusError &&
        (first.code === 'bus.halted' ||
          first.code === 'bus.disconnected' ||
          first.code === 'bus.port_closed')
      )
        throw first;
      try {
        return await this.io.readRaw(reg, names, 0, timeoutMs);
      } catch (e) {
        throw await this.silentError(e);
      }
    }
  }

  /**
   * Chênh tải cặp như SDK (`spec.py` PAIR_MAX_LOAD_DIFF, `feetech.py` `_check_pairs`): tải servo B đổi về khung khớp
   * (dấu theo calibration), `|L_a − L_b| / max(0,5·(|L_a| + |L_b|), 100 ‰)` vượt 20 % là cặp xấu ở lần đọc này.
   */
  private async loadBad(cal: M1Calibration, timeoutMs: number | undefined): Promise<Set<string>> {
    const load = await this.readHot('Present_Load', this.pairServos, 'cycles', timeoutMs);
    const bad = new Set<string>();
    for (const [a, b] of Object.entries(this.pairs)) {
      const sa = (cal[a] as { sign?: number }).sign ?? 1;
      const sb = (cal[b] as { sign?: number }).sign ?? 1;
      const la = sa * load[a]!;
      const lb = sb * load[b]!;
      const ref = Math.max(0.5 * (Math.abs(la) + Math.abs(lb)), PAIR_LOAD_FLOOR_PERMILLE);
      const ratio = Math.abs(la - lb) / ref;
      this.pairLoadRatio[a] = ratio;
      if (ratio > PAIR_MAX_LOAD_DIFF_RATIO) bad.add(a);
    }
    return bad;
  }

  /**
   * Lần đọc hỏng vì servo im lặng: servo nào thuộc cặp (chưa chốt) thì chốt cặp đó (như `_sync_read` của SDK) và
   * trả `hal.pair_mismatch`; không thì trả lại lỗi gốc. Bên gọi ném kết quả.
   */
  private async silentError(e: unknown): Promise<unknown> {
    const missing =
      e instanceof BusError && typeof e.detail['missing'] === 'string'
        ? e.detail['missing'].split(',').map(Number)
        : [];
    const names = this.servos.filter((s) => missing.includes(s.id)).map((s) => s.name);
    const off = new Set(this.fault?.joints ?? []);
    const hit = pairsOf(this.pairs, names).filter((j) => !off.has(j));
    if (hit.length === 0) return e;
    await this.latch(hit, 'silent', `servo không trả lời: ${names.join(', ')}`);
    return this.pairError(this.fault!, 'đọc');
  }

  /**
   * Tắt torque cả cặp (một SYNC_WRITE) rồi đọc lại Torque_Enable hai servo; còn bật hoặc đọc lỗi thì đi đường dừng
   * khẩn cho mọi servo (bus bị chốt tới `resume`). Gộp vào lỗi đang chốt. Không ném.
   */
  private async latch(
    joints: readonly string[],
    reason: M1PairFaultReason,
    why: string,
  ): Promise<void> {
    const names = joints.flatMap((j) => [j, this.pairs[j]!]);
    this.cmd = null;
    let confirmed: boolean;
    try {
      await this.io.writeRaw('Torque_Enable', Object.fromEntries(names.map((n) => [n, 0])));
      const t = await this.io.readRaw('Torque_Enable', names);
      confirmed = names.every((n) => t[n] === 0);
    } catch {
      confirmed = false;
    }
    if (!confirmed) await this.io.emergencyTorqueOff();
    const prev = this.fault;
    const all = [...new Set([...(prev?.joints ?? []), ...joints])];
    this.fault = {
      joints: all,
      reason: prev?.reason ?? reason,
      diffDeg: Math.max(prev?.diffDeg ?? 0, ...joints.map((j) => this.pairDiffDeg[j] ?? 0)),
      confirmed: (prev?.confirmed ?? true) && confirmed,
      message: prev ? `${prev.message}; ${joints.join(', ')}: ${why}` : `${all.join(', ')}: ${why}`,
    };
  }

  /**
   * Tắt torque mọi servo rồi đọc lại; còn servo bật hoặc lỗi thì đi đường dừng khẩn. Dùng khi bật
   * torque hỏng giữa chừng, để không còn cặp nào chỉ một servo giữ lực.
   */
  private async forceAllOff(): Promise<void> {
    try {
      await this.io.setTorque(false);
      if (!(await this.io.readTorque())) return;
    } catch {
      // rơi xuống đường khẩn
    }
    await this.io.emergencyTorqueOff();
  }

  /**
   * Xoá chốt lỗi cặp và bộ đếm; không IO, không bật lại torque. KHÔNG xác nhận cặp đã hết lệch: `setTorque(true)`
   * đo lại mọi cặp trước khi bật.
   */
  clearFault(): void {
    this.fault = null;
    for (const j of Object.keys(this.pairBad)) this.pairBad[j] = 0;
  }

  /** Đọc trạng thái 15 khớp; lần đọc này vừa dừng cặp thì ném `hal.pair_mismatch`. */
  async readState(): Promise<Record<string, number>> {
    const cal = this.requireCal('readState');
    const before = this.fault;
    const { q } = await this.readJoints(cal, 'cycles', this.hotIoTimeoutMs);
    if (this.fault !== before) throw this.pairError(this.fault!, 'readState');
    const out: Record<string, number> = {};
    for (const j of M1_JOINTS) out[`${j}.pos`] = m1SiToUser(j, q[j]!);
    return out;
  }

  /**
   * Lệnh theo khớp (đơn vị ở biên, xem `m1UserToSi`): bỏ khớp khoá (lift) và giá trị không hữu hạn (báo ở
   * `lastRejected`), kẹp giới hạn mềm và giới hạn ghép (`clampPose`), rồi `safeStep` theo đích trước, đổi ra
   * bước của từng servo (cặp ghép đôi ra hai servo), một SYNC_WRITE. Không bao giờ ghi Goal cho bánh xe hay lift khoá.
   */
  async sendAction(a: Readonly<Record<string, number>>): Promise<void> {
    const cal = this.requireCal('sendAction');
    this.requireNoFault('sendAction');
    const targets: Record<string, number> = {};
    const rejected: string[] = [];
    for (const [key, v] of Object.entries(a)) {
      if (!key.endsWith('.pos')) continue;
      const j = key.slice(0, -4);
      if (!M1_JOINTS.includes(j))
        throw new HalError('hal.motor_missing', `không có khớp ${j}`, { motor: j });
      if (!Number.isFinite(v) || (j === 'lift' && !this.liftOn)) {
        rejected.push(key);
        continue;
      }
      targets[j] = m1UserToSi(j, v);
    }
    this.rejected = rejected;
    this.cmd ??= (await this.readJoints(cal, 'none', this.hotIoTimeoutMs)).q;
    // lần đọc vừa rồi có thể đã dừng một cặp (servo báo lỗi), hoặc một lần dừng cặp khác đến giữa chừng
    this.requireNoFault('sendAction');
    const sent = safeStep(this.cmd, clampPose(targets, this.cmd));
    if (!this.liftOn) delete sent['lift'];
    this.clamped = Object.keys(targets)
      .filter((j) => Math.abs(sent[j]! - targets[j]!) > 1e-9)
      .concat(Object.keys(sent).filter((j) => !(j in targets)))
      .map((j) => `${j}.pos`);
    const goals: Record<string, number> = {};
    for (const [j, v] of Object.entries(sent)) {
      for (const s of j in this.pairs ? [j, this.pairs[j]!] : [j]) goals[s] = toRaw(cal[s]!, v);
    }
    if (Object.keys(goals).length > 0) await this.io.writeRaw('Goal_Position', goals);
    this.cmd = { ...this.cmd, ...sent };
  }

  /**
   * Bật torque:
   * 1. chưa có calibration: `hal.not_calibrated`; lỗi cặp còn chốt: `hal.pair_mismatch`;
   * 2. đọc lại mọi cặp (một SYNC_READ): lệch quá ngưỡng, servo của cặp im lặng hay báo lỗi thì tắt cặp đó, chốt
   *    lỗi, ném `hal.pair_mismatch`; chưa servo nào được bật;
   * 3. tay ngoài giới hạn mềm quá `softLimitTolDeg`: `hal.out_of_soft_limits` (SDK `OutOfSoftLimits`);
   * 4. ghi và đọc lại Torque_Limit theo nhóm (mọi servo sắp bật; lift nếu mở khoá), lệch thì `hal.config_mismatch`;
   *    ghi Torque_Enable 0 cho ba bánh xe (bánh đang bật từ phiên khác thì tắt);
   * 5. như `enable` của SDK, mỗi bước một SYNC_WRITE cho các servo khớp (bánh xe không bao giờ; lift chỉ khi
   *    `liftVerified`): Goal = Present, Torque_Enable 1, Lock 1; đọc lại Torque_Enable (thiếu:
   *    `hal.torque_enable_failed`) và Lock (lệch: `hal.config_mismatch`). Bước nào lỗi thì tắt torque mọi servo
   *    (đọc lại, không được thì dừng khẩn) rồi mới ném: không bao giờ còn cặp chỉ một servo giữ lực.
   * Tắt: Torque_Enable 0 và Lock 0 cho mọi servo, kể cả bánh xe và lift.
   */
  async setTorque(on: boolean): Promise<void> {
    if (!on) {
      this.cmd = null;
      await this.io.setTorque(false);
      return;
    }
    const cal = this.requireCal('setTorque');
    this.requireNoFault('setTorque');
    const { q } = await this.readJoints(cal, 'now', undefined);
    this.requireNoFault('setTorque');
    const bad = violations(
      Object.fromEntries(Object.entries(q).filter(([k]) => k !== 'lift')),
      this.softTol,
    );
    if (bad.length > 0) {
      throw new HalError('hal.out_of_soft_limits', `tay ngoài giới hạn mềm: ${bad.join(', ')}`, {
        motor: bad.join(','),
      });
    }
    const names = this.torqueServos;
    const all = (v: number) => Object.fromEntries(names.map((n) => [n, v]));
    try {
      await this.writeTorqueLimits(cal);
      await this.io.writeRaw(
        'Torque_Enable',
        Object.fromEntries(this.wheelNames.map((n) => [n, 0])),
      );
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
      const v: Record<string, number> = {};
      for (const n of names) v[n] = fromRaw(cal[n]!, present[n]!);
      const cmd: Record<string, number> = { ...q };
      for (const j of M1_JOINTS) if (j in v) cmd[j] = v[j]!;
      for (const [j, b] of Object.entries(this.pairs)) cmd[j] = 0.5 * (v[j]! + v[b]!);
      this.cmd = cmd;
    } catch (e) {
      await this.forceAllOff();
      throw e;
    }
  }

  /**
   * Như phần cấu hình trong `FeetechBackend.enable` của SDK v0.5 (ghi rồi đọc lại TORQUE_LIMIT trước khi bật):
   * Torque_Limit theo nhóm (`limits.torque_limits`, `spec.TORQUE_LIMIT_PCT`) cho mọi servo sắp bật torque (vai còn
   * chia `SHOULDER_TORQUE_LIMIT_KGCM` cho số servo của khớp); lift (97 ‰ và Goal_Velocity theo tốc độ nâng tối đa) CHỈ
   * khi lift đã mở khoá: lift khoá thì không gói ghi nào tới ID 16. Bánh xe không bao giờ bật nên không ghi. Đọc lại
   * lệch: `hal.config_mismatch`. Torque_Limit nằm ở SRAM, mất khi servo cấp nguồn lại, nên ghi ở MỌI lần bật torque.
   */
  private async writeTorqueLimits(cal: M1Calibration): Promise<void> {
    const limits = m1TorqueLimits(this.torqueServos);
    await this.io.writeRaw('Torque_Limit', limits);
    const liftCal = (this.liftOn ? (cal['lift'] ?? null) : null) as M1LiftCal | null;
    if (liftCal) {
      await this.io.writeOne(
        'Goal_Velocity',
        'lift',
        Math.round(LIFT_SPEED_MAX * liftCal.countsPerM),
      );
    }
    const got = await this.io.readRaw('Torque_Limit', Object.keys(limits));
    const wrong = Object.keys(limits).filter((n) => got[n] !== limits[n]);
    if (wrong.length > 0) {
      throw new HalError('hal.config_mismatch', `Torque_Limit không khớp: ${wrong.join(', ')}`, {
        motor: wrong.join(','),
        reg: 'Torque_Limit',
      });
    }
  }

  /**
   * Cấu hình và bật torque kiểu follower của C4 (soft start), tức đúng `setTorque(true)`: đủ các kiểm của bật torque
   * (chưa calibration, chốt lỗi cặp, đo lại mọi cặp, giới hạn mềm), ghi và đọc lại Torque_Limit, Goal = Present, bánh
   * xe tắt, lift khoá không bật. Lỗi giữa chừng (kể cả `hal.config_mismatch`): tắt torque mọi servo rồi ném, KHÔNG
   * bật lại (khác SO-101: giới hạn mô-men vai chưa đúng thì hai servo của cặp có thể vượt 60 kg·cm). Không đổi
   * Operating_Mode (SDK còn mâu thuẫn chế độ của lift).
   */
  configure(): Promise<void> {
    return this.setTorque(true);
  }

  /** Dừng khẩn: đường khẩn của mọi bus cho mọi servo (servo khớp, lift, bánh xe). Đích cũ bị bỏ. */
  async emergencyTorqueOff(): Promise<EmergencyTorqueReport> {
    this.cmd = null;
    return this.io.emergencyTorqueOff();
  }

  resume(): void {
    this.io.resume();
  }

  /** Đọc Torque_Enable mọi servo (gồm bánh xe); `true` khi có ít nhất một servo bật. */
  readTorque(): Promise<boolean> {
    return this.io.readTorque();
  }

  /** M1 không dùng calibration kiểu LeRobot (`capabilities.calibrationFormat`): từ chối, không ghi gì. */
  applyCalibration(_c: LeRobotCalibration): Promise<void> {
    return Promise.reject(
      new HalError('hal.calibration_invalid', 'M1 dùng file faibot-m1-calibration/1'),
    );
  }

  /** Thanh ghi calibration của mọi servo (chỉ đọc, để chẩn đoán), theo tên servo SDK. */
  readCalibration(): Promise<LeRobotCalibration> {
    return this.io.readCalibration();
  }

  useCalibration(_c: LeRobotCalibration): Promise<void> {
    return Promise.reject(
      new HalError('hal.calibration_invalid', 'M1 dùng file faibot-m1-calibration/1'),
    );
  }

  private checkDoc(doc: DeviceCalibrationDoc): void {
    const diag = validateM1CalibrationDoc(doc, Object.keys(this.pairs).length > 0);
    if (diag.length > 0) {
      const motors = diag.map((d) => d.motor ?? '(file)');
      throw new HalError('hal.calibration_invalid', `calibration M1 sai: ${motors.join(', ')}`, {
        motor: motors.join(','),
      });
    }
  }

  private adopt(doc: DeviceCalibrationDoc): void {
    this.doc = structuredClone(doc);
    this.cal = m1CalibrationFromDoc(this.doc, Object.keys(this.pairs).length > 0);
    this.cmd = null;
    for (const j of Object.keys(this.pairBad)) this.pairBad[j] = 0;
  }

  /**
   * Dùng file calibration M1 để quy đổi, không ghi EEPROM. Theo thứ tự: kiểm file (sai định dạng, loại tay, thiếu
   * servo, số sai: `hal.calibration_invalid`, không đọc servo); đọc vị trí servo khớp, hai servo của một cặp lệch quá
   * ngưỡng trong khung khớp theo file mới: `hal.calibration_mismatch`. Servo khớp nào đang bật torque: `hal.torque_on`
   * (cùng mã với ghi EEPROM khi torque bật; runtime tắt torque rồi nạp lại). Ném lỗi thì bản đang dùng giữ nguyên.
   */
  async useDeviceCalibration(doc: DeviceCalibrationDoc): Promise<void> {
    this.checkDoc(doc);
    const cal = m1CalibrationFromDoc(doc, Object.keys(this.pairs).length > 0);
    // đổi quy đổi khi servo đang giữ lực thì ý nghĩa của Goal đang giữ đổi theo: từ chối, tắt torque trước
    const t = await this.io.readRaw('Torque_Enable', this.posServos);
    const on = this.posServos.filter((n) => t[n] !== 0);
    if (on.length > 0) {
      throw new HalError('hal.torque_on', `đổi calibration khi torque đang bật: ${on.join(', ')}`, {
        motors: on.join(','),
      });
    }
    const raw = await this.io.readRaw('Present_Position', this.posServos);
    const off: string[] = [];
    for (const [a, b] of Object.entries(this.pairs)) {
      const d = Math.abs(fromRaw(cal[a]!, raw[a]!) - fromRaw(cal[b]!, raw[b]!));
      if (d > this.pairMax) off.push(`${a} ${(d / RAD).toFixed(1)}°`);
    }
    if (off.length > 0) {
      throw new HalError(
        'hal.calibration_mismatch',
        `cặp lệch theo calibration mới: ${off.join('; ')}`,
        {
          motor: off.map((x) => x.split(' ')[0]).join(','),
        },
      );
    }
    this.adopt(doc);
  }

  /**
   * Biên lệnh theo `<khớp>.pos` (độ, %): giới hạn mềm giao với khoảng servo biểu diễn được (0–4095 theo calibration
   * đang dùng). Không có khớp khoá (lift khi khoá). Chưa có calibration: bảng rỗng.
   */
  commandBounds(): Readonly<Record<string, { readonly min: number; readonly max: number }>> {
    const cal = this.cal;
    if (!cal) return {};
    const out: Record<string, { min: number; max: number }> = {};
    for (const j of M1_JOINTS) {
      if (j === 'lift' && !this.liftOn) continue;
      let [lo, hi] = softLimits(j);
      for (const s of j in this.pairs ? [j, this.pairs[j]!] : [j]) {
        const c = cal[s]!;
        if (c.kind === 'lift') continue;
        const ends = [fromRaw(c, 0), fromRaw(c, 4095)];
        lo = Math.max(lo, Math.min(...ends));
        hi = Math.min(hi, Math.max(...ends));
      }
      out[`${j}.pos`] = { min: m1SiToUser(j, lo), max: m1SiToUser(j, hi) };
    }
    return out;
  }

  diagnose(): Promise<readonly Diagnostic[]> {
    return this.io.diagnose();
  }

  /** Byte lỗi gần nhất theo tên servo SDK. */
  lastStatus(): Readonly<Record<string, number>> {
    return this.io.lastStatus();
  }

  readTemperatures(): Promise<Record<string, number>> {
    return this.io.readTemperatures();
  }

  /** Huỷ calibrate dở (nếu có), tắt torque mọi servo (gồm bánh xe, lift) rồi đóng mọi cổng. */
  disconnect(): Promise<void> {
    this.cmd = null;
    return this.io.disconnect();
  }

  // ---------- dùng nội bộ plugin (quy trình calibrate) ----------

  /** Đọc thô một thanh ghi của các servo chỉ ra (tên servo SDK). */
  readServoRaw(
    reg: Reg,
    names: readonly string[],
    retries?: number,
  ): Promise<Record<string, number>> {
    return this.io.readRaw(reg, names, retries);
  }

  /** Đặt hàm huỷ calibrate cho `disconnect`. */
  setCalibrationGuard(cancel: (() => Promise<void>) | null): void {
    this.io.setCalibrationGuard(cancel);
  }

  /** Dùng file vừa calibrate xong (đã kiểm), cùng đường kiểm như `useDeviceCalibration`. */
  adoptDeviceCalibration(doc: DeviceCalibrationDoc): Promise<void> {
    return this.useDeviceCalibration(doc);
  }
}
