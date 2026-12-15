// SPDX-License-Identifier: Apache-2.0
// Bộ kit ảo mà control.worker dùng khi yêu cầu kết nối có `kind: 'fake'`. Runtime chỉ dựa vào interface
// `SimRig`/`SimArm` dưới đây (khớp `VirtualRig`/`VirtualArm` của @faibotic/sim, WP-203); `BasicRig` là
// bản tối giản dựng thẳng trên `VirtualStsBus` để chạy được khi `VirtualRig` chưa vào nhánh chính.
import type {
  ArmRole,
  LeRobotCalibration,
  MotorCalibration,
  SerialPeer,
} from '@faibotic/contracts';
import {
  VirtualM1,
  VirtualM1Lite,
  VirtualStsBus,
  type FaultRule,
  type M1Fault,
  type M1LiteBasePose,
  type M1LiteSimFault,
  type M1LiteSimMotion,
  type ServoCondition,
  type VirtualM1LiteOptions,
  type VirtualM1Options,
} from '@faibotic/sim';

/** Chuyển động "người cầm" của tay ảo; cùng dạng dữ liệu với `ArmMotion` của @faibotic/sim. */
export type SimMotion =
  | { readonly kind: 'hold' }
  | {
      readonly kind: 'trajectory';
      readonly seed: number;
      readonly speed?: number;
      readonly amplitude?: number;
    }
  | { readonly kind: 'sweep'; readonly msPerJoint?: number };

/** Phần servo ảo runtime chạm tới khi đặt lỗi giả (khớp `VirtualServo` của @faibotic/sim). */
export interface SimServo {
  /** Khớp kẹt cơ khí: bật torque cũng không quay; `BasicRig` còn chặn cả tay người xoay. */
  stalled: boolean;
  /** Ghi thô thanh ghi; runtime chỉ ghi `ID` (đổi ID để servo im lặng như bị rút dây). */
  setRaw(name: 'ID', raw: number): void;
}

/** Bus ảo của một tay: đầu kia của `FakeSerialTransport`, cộng các lỗi giả runtime dùng. */
export interface SimBus extends SerialPeer {
  unplug(): void;
  replug(): void;
  readonly isUnplugged: boolean;
  setCondition(id: number, cond: ServoCondition, on?: boolean): void;
  /** Servo theo ID hiện tại; không có thì `undefined`. */
  servo(id: number): SimServo | undefined;
}

/** Một tay ảo. */
export interface SimArm {
  readonly bus: SimBus;
  /** Đặt khớp (radian theo tên motor), dừng chuyển động đang chạy. */
  setJoints(q: Readonly<Record<string, number>>): void;
  /** Chạy một chuyển động. */
  play(m: SimMotion): void;
  readonly currentMotion: { readonly motion: SimMotion; readonly done: boolean };
  /** Calibration đúng của tay (như calibrate xong), cho `simPresetCalibration`. */
  calibration(): LeRobotCalibration;
  /** Ghi calibration thẳng vào thanh ghi servo (như kit đã calibrate từ trước). */
  writeCalibration(c: LeRobotCalibration): void;
}

/** Servo ảo của M1 mà runtime đọc (torque, để tay người chỉ đẩy được khớp đang tắt lực). */
export interface SimM1Servo {
  getRaw(name: 'Torque_Enable'): number;
}

/**
 * Faibot M1 v0.5 ảo (khớp `VirtualM1` của @faibotic/sim): ba bus (`left`, `right`, `base`), 18 ID, tư thế theo khớp
 * (rad, %, m), lỗi giả `inject`.
 */
export interface SimM1 {
  /** Tên bus theo thứ tự. */
  readonly busNames: readonly string[];
  /** Bus ảo theo tên; tên lạ thì `RangeError`. */
  bus(name: string): SimBus;
  /** Bus ảo chứa servo (tên SDK). */
  busOf(servo: string): SimBus;
  /** Rút / cắm lại cáp mọi bus. */
  unplug(): void;
  replug(): void;
  /** Raw ứng với góc 0 của từng servo khớp quay (độ lệch lắp ráp), để dựng calibration đúng của M1 ảo. */
  readonly zeros: Readonly<Record<string, number>>;
  /** Người cầm đặt khớp (khớp vắng giữ nguyên). */
  setPose(pose: Readonly<Record<string, number>>): void;
  /** Giá trị cơ học hiện tại của 15 khớp. */
  joints(): Record<string, number>;
  /** Servo theo tên SDK. */
  servo(name: string): SimM1Servo;
  inject(fault: M1Fault): { clear(): void };
  clearFaults(): void;
}

/**
 * Faibot M1 bản gọn ảo (khớp `VirtualM1Lite` của @faibotic/sim): một bus ảo mỗi bus trong file cấu hình servo, khớp tay
 * theo độ, tư thế đế, lift có công tắc dưới, lỗi giả `inject`.
 */
export interface SimM1Lite {
  /** Bus ảo theo tên trong file cấu hình; tên lạ thì `RangeError`. */
  bus(name: string): SimBus;
  readonly layout: {
    readonly buses: readonly string[];
    readonly arm: Readonly<
      Record<string, { readonly a: { readonly bus: string; readonly id: number } }>
    >;
  };
  /** Calibration đúng (file LeRobot) của robot ảo, cho `simPresetCalibration`. */
  calibration(): LeRobotCalibration;
  /** Người cầm đặt khớp tay (độ), chỉ khớp đang tắt torque; trả khớp đã đặt. */
  setJoints(q: Readonly<Record<string, number>>): string[];
  /** Góc 12 khớp tay hiện tại (độ). */
  joints(): Record<string, number>;
  play(m: M1LiteSimMotion): void;
  readonly currentMotion: { readonly motion: M1LiteSimMotion; readonly done: boolean };
  /** Tư thế đế tích phân từ ba bánh. */
  basePose(): M1LiteBasePose;
  /** Độ cao lift thật (mm). */
  liftHeightMm(): number;
  /** Đọc công tắc dưới của lift (nối vào `homeSwitch` của plugin ở cấu hình test). */
  homeSwitch(): Promise<boolean>;
  inject(fault: M1LiteSimFault): { clear(): void };
  clearFaults(): void;
}

/** Bộ kit ảo: một tay mỗi vai trò, giữ trạng thái servo qua các lần kết nối. */
export interface SimRig {
  arm(role: ArmRole): SimArm;
  /**
   * Faibot M1 ảo theo vai trò (tạo ở lần gọi đầu, giữ qua các lần kết nối). Không có: kết nối `faibot_m1` qua bus
   * ảo bị từ chối (`runtime.invalid_argument`).
   */
  m1?(role: ArmRole): SimM1;
  /**
   * Faibot M1 bản gọn ảo theo vai trò và chế độ đang kết nối (tạo ở lần gọi đầu, giữ qua các lần kết nối). `mode`
   * vắng: `di_dong`. Không có: kết nối `faibot_m1_lite` (và `faibot_m1_lite_tram_ban`) qua bus ảo bị từ chối
   * (`runtime.invalid_argument`).
   */
  m1Lite?(role: ArmRole, mode?: 'tram_ban' | 'di_dong'): SimM1Lite;
  /**
   * Leader SO-101 ảo thứ hai (gói hai leader của bản gọn, `connectSecondLeader` qua bus ảo), tạo ở lần gọi đầu, bus
   * riêng khác leader thứ nhất. Không có: leader thứ hai nối qua bus ảo dùng chung bus của leader thứ nhất.
   */
  secondLeader?(): SimArm;
}

/** Đồng hồ của bus ảo. */
export interface SimClock {
  now(): number;
  sleep(ms: number): Promise<void>;
}

const MOTORS = [
  'shoulder_pan',
  'shoulder_lift',
  'elbow_flex',
  'wrist_flex',
  'wrist_roll',
  'gripper',
] as const;

/** Biên thô của từng khớp (tư thế cơ học; homing 0), như dải thường gặp của SO-101. */
const RANGE: readonly (readonly [number, number])[] = [
  [742, 3361],
  [835, 3215],
  [911, 3087],
  [1010, 3010],
  [0, 4095],
  [2018, 3466],
];
const STEPS_PER_RAD = 4096 / (2 * Math.PI);
const mid = (i: number) => {
  const r = RANGE[i]!;
  return i === 4 ? 2048 : (r[0] + r[1]) / 2;
};

export interface BasicRigOptions {
  readonly clock: SimClock;
  readonly seed?: number;
  /** Lỗi giả trên đường truyền cho từng vai trò (ví dụ mất 2% gói trả lời). */
  readonly faults?: Partial<Record<ArmRole, readonly FaultRule[]>>;
  /** Gọi với mỗi gói lệnh host gửi (test đọc lệnh ghi). */
  readonly onRequest?: (
    role: ArmRole,
    instruction: number,
    params: Uint8Array,
    atMs: number,
  ) => void;
  /** Tuỳ chọn riêng của M1 ảo theo vai trò (`m1(role)`); đồng hồ luôn là `clock`. */
  readonly m1?: Partial<Record<ArmRole, Omit<VirtualM1Options, 'clock'>>>;
  /**
   * Tuỳ chọn riêng của M1 bản gọn ảo theo vai trò (`m1Lite(role)`); đồng hồ luôn là `clock`. Có `layout` thì đó là
   * robot vật lý cố định của vai trò, dùng cho mọi chế độ (để thử chọn sai chế độ); vắng thì robot ảo theo chế độ
   * kết nối: `di_dong` mẫu `single`, `tram_ban` mẫu `tram_ban`.
   */
  readonly m1Lite?: Partial<Record<ArmRole, Omit<VirtualM1LiteOptions, 'clock'>>>;
}

/** Tay ảo tối giản: vị trí cơ học theo chuyển động người cầm ở khớp tắt torque. */
class BasicArm implements SimArm {
  readonly bus: VirtualStsBus;
  private motion: SimMotion = { kind: 'hold' };
  private start = 0;
  private from: number[] = MOTORS.map((_, i) => mid(i));

  constructor(
    private readonly role: ArmRole,
    private readonly o: BasicRigOptions,
  ) {
    this.bus = new VirtualStsBus({
      clock: o.clock,
      seed: (o.seed ?? 1) * 2 + (role === 'leader' ? 0 : 1),
      faults: o.faults?.[role] ?? [],
      ids: [1, 2, 3, 4, 5, 6],
      onRequest: (req) => {
        this.applyHand(req.atMs);
        o.onRequest?.(role, req.instruction, req.params, req.atMs);
      },
    });
    this.bus.servos.forEach((s, i) => s.setActual(mid(i), o.clock.now()));
  }

  get currentMotion(): { readonly motion: SimMotion; readonly done: boolean } {
    return { motion: this.motion, done: this.duration() <= this.o.clock.now() - this.start };
  }

  calibration(): LeRobotCalibration {
    const out: Record<string, MotorCalibration> = {};
    MOTORS.forEach((m, i) => {
      out[m] = {
        id: i + 1,
        drive_mode: 0,
        homing_offset: 0,
        range_min: RANGE[i]![0],
        range_max: RANGE[i]![1],
      };
    });
    return out;
  }

  writeCalibration(c: LeRobotCalibration): void {
    for (const m of Object.values(c)) {
      const s = this.bus.servo(m.id);
      if (!s) throw new RangeError(`không có servo ${m.id}`);
      s.set('Homing_Offset', m.homing_offset);
      s.setRaw('Min_Position_Limit', m.range_min);
      s.setRaw('Max_Position_Limit', m.range_max);
      s.refresh();
    }
  }

  setJoints(q: Readonly<Record<string, number>>): void {
    this.motion = { kind: 'hold' };
    const t = this.o.clock.now();
    MOTORS.forEach((m, i) => {
      const v = q[m];
      if (v !== undefined && Number.isFinite(v)) this.place(i, mid(i) + v * STEPS_PER_RAD, t);
    });
  }

  play(m: SimMotion): void {
    this.from = this.bus.servos.map((s) => s.actualPosition);
    this.motion = m;
    this.start = this.o.clock.now();
  }

  private duration(): number {
    const m = this.motion;
    if (m.kind === 'sweep') return (m.msPerJoint ?? 3000) * MOTORS.length;
    return m.kind === 'hold' ? 0 : Infinity;
  }

  private place(i: number, pos: number, t: number): void {
    const s = this.bus.servos[i]!;
    s.update(t);
    // Torque bật: servo giữ vị trí. Khớp kẹt cơ khí (lỗi giả `stuck_joint`): tay người cũng không xoay được.
    if (s.getRaw('Torque_Enable') !== 0 || s.stalled) return;
    const r = RANGE[i]!;
    s.setActual(Math.min(r[1], Math.max(r[0], pos)), t);
  }

  private applyHand(t: number): void {
    const m = this.motion;
    const el = t - this.start;
    if (m.kind === 'hold' || el < 0) return;
    if (m.kind === 'trajectory') {
      const sp = m.speed ?? 1;
      const amp = m.amplitude ?? 0.6;
      MOTORS.forEach((_, i) => {
        const half = (RANGE[i]![1] - RANGE[i]![0]) / 2;
        const ph = m.seed * 1.7 + i;
        const w = (sp * 2 * Math.PI * (0.05 + 0.05 * i)) / 1000;
        const target = mid(i) + amp * half * Math.sin(w * el + ph);
        // chuyển mượt 1 s từ tư thế đang có
        const a = Math.min(1, el / 1000);
        this.place(i, this.from[i]! * (1 - a) + target * a, t);
      });
      return;
    }
    // sweep: lần lượt từng khớp giữa → biên dưới → biên trên → giữa
    const per = m.msPerJoint ?? 3000;
    const j = Math.floor(el / per);
    if (j >= MOTORS.length) return;
    const u = (el - j * per) / per;
    const r = RANGE[j]!;
    const c = mid(j);
    const pos =
      u < 0.25
        ? c + (r[0] - c) * (u / 0.25)
        : u < 0.75
          ? r[0] + (r[1] - r[0]) * ((u - 0.25) / 0.5)
          : r[1] + (c - r[1]) * ((u - 0.75) / 0.25);
    this.place(j, pos, t);
  }
}

/** Bộ kit ảo tối giản trên `VirtualStsBus`. */
export class BasicRig implements SimRig {
  private readonly arms = new Map<ArmRole, BasicArm>();
  private readonly m1s = new Map<ArmRole, VirtualM1>();
  private readonly lites = new Map<string, VirtualM1Lite>();
  private second: BasicArm | null = null;
  constructor(private readonly o: BasicRigOptions) {}

  /**
   * Leader SO-101 ảo thứ hai: bus riêng (hạt giống khác leader thứ nhất), cùng đồng hồ. Servo mang sẵn calibration của
   * tay ảo (như đã calibrate qua vai trò leader từ trước), nên file chép từ leader ảo thứ nhất trùng servo.
   */
  secondLeader(): SimArm {
    if (this.second === null) {
      this.second = new BasicArm('leader', { ...this.o, seed: (this.o.seed ?? 1) + 1000 });
      this.second.writeCalibration(this.second.calibration());
    }
    return this.second;
  }

  /**
   * Faibot M1 bản gọn ảo của vai trò (`VirtualM1Lite` trên cùng đồng hồ), tạo ở lần gọi đầu. Tuỳ chọn của vai trò có
   * `layout`: một robot cố định cho mọi chế độ. Không: mỗi chế độ một robot (`di_dong` mẫu `single`, `tram_ban` mẫu
   * `tram_ban`).
   */
  m1Lite(role: ArmRole, mode: 'tram_ban' | 'di_dong' = 'di_dong'): VirtualM1Lite {
    const opts = this.o.m1Lite?.[role];
    const fixed = opts?.layout !== undefined;
    const key = fixed ? role : `${role}/${mode}`;
    let m = this.lites.get(key);
    if (!m) {
      m = new VirtualM1Lite({
        seed: (this.o.seed ?? 1) * 2 + (role === 'leader' ? 0 : 1),
        ...(fixed ? {} : { layout: mode === 'tram_ban' ? 'tram_ban' : 'single' }),
        ...opts,
        clock: this.o.clock,
      });
      this.lites.set(key, m);
    }
    return m;
  }

  /** Faibot M1 ảo của vai trò (`VirtualM1` trên cùng đồng hồ), tạo ở lần gọi đầu. */
  m1(role: ArmRole): VirtualM1 {
    let m = this.m1s.get(role);
    if (!m) {
      m = new VirtualM1({
        seed: (this.o.seed ?? 1) * 2 + (role === 'leader' ? 0 : 1),
        ...this.o.m1?.[role],
        clock: this.o.clock,
      });
      this.m1s.set(role, m);
    }
    return m;
  }

  arm(role: ArmRole): SimArm {
    let a = this.arms.get(role);
    if (!a) {
      a = new BasicArm(role, this.o);
      this.arms.set(role, a);
    }
    return a;
  }

  /** Bus ảo của tay (test đọc thanh ghi). */
  bus(role: ArmRole): VirtualStsBus {
    return (this.arm(role) as BasicArm).bus;
  }
}
