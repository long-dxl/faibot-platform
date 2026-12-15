// SPDX-License-Identifier: Apache-2.0
// Rig chèn lỗi cho test độ bền (Tầng 1b, mã EC.*): runtime thật của control.worker trên robot ảo (SO-101 hoặc Faibot
// M1 bản gọn), đường thật runtime ↔ HAL ↔ StsBus ↔ FakeSerialTransport ↔ bus ảo, một đồng hồ ảo chung.
// - `inject(lỗi, pha)`: chèn một lỗi đúng pha trong chu kỳ 30 Hz, trả mốc t0 (thời điểm ảo lỗi bật trên robot ảo).
// - `measure(t0)`: đọc nhật ký gói lệnh của bus ảo (không tin trạng thái runtime tự khai) để ra thời gian phát hiện,
//   thời gian tới gói chuyển động cuối, thời gian tắt lực; `verdict` đối chiếu với ngưỡng ở tooling/ec.
// Không sửa hành vi runtime: lỗi chèn từ phía robot ảo, đồng hồ, hoặc qua API công khai của runtime.
// Hướng dẫn: ./README.md.
/// <reference types="node" />
import type { ArmRole, JointMap, MotionCommand, RuntimeEvents } from '@faibotic/contracts';
import { EC } from '../../../../tooling/ec/index.ts';
import { VirtualClock } from '../../src/index.ts';
import {
  BasicRig,
  createControlRuntime,
  type BasicRigOptions,
  type ControlRuntimeApi,
  type VbusRequest,
} from '../../src/worker/index.ts';

// Runtime không được nhập @faibotic/sim (ranh giới phụ thuộc): kiểu lấy qua điểm vào `worker`, hằng số giao thức
// STS3215 viết lại ở đây (khớp bảng thanh ghi của bus ảo, kiểm ở ec.harness.decode).
type VirtualStsBus = ReturnType<BasicRig['bus']>;
type VirtualM1Lite = ReturnType<BasicRig['m1Lite']>;
type FaultRule = NonNullable<NonNullable<BasicRigOptions['faults']>[ArmRole]>[number];

/** Mã lệnh giao thức Feetech STS. */
export const INST = { READ: 0x02, WRITE: 0x03, REG_WRITE: 0x04, SYNC_WRITE: 0x83 } as const;

/** RNG có seed (mulberry32), tất định. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export { EC, ec } from '../../../../tooling/ec/index.ts';

/** Robot follower của rig. Leader luôn là SO-101 ảo. */
export type EcRobot = 'so101' | 'm1lite';

const SO = ['shoulder_pan', 'shoulder_lift', 'elbow_flex', 'wrist_flex', 'wrist_roll', 'gripper'];
const LITE = 'faibot_m1_lite';

export const SO101_MAP: JointMap = {
  leaderType: 'so101_leader',
  followerType: 'so101_follower',
  rules: SO.map((m) => ({ leader: m, follower: m, scale: 1, offset: 0 })),
};

/** Leader SO-101 lái tay trái; đế, lift nhận lệnh `setMotionCommand`. */
export const M1LITE_MAP: JointMap = {
  leaderType: 'so101_leader',
  followerType: LITE,
  rules: SO.map((m) => ({ leader: m, follower: `arm_left_${m}`, scale: 1, offset: 0 })),
  motion: ['x', 'y', 'theta', 'lift_axis'],
};

/**
 * Lỗi chèn được. Vắng `role`: `follower`. Servo đích mặc định: SO-101 theo ID (`elbow_flex` = 3 cho cờ lỗi,
 * `wrist_flex` = 4 cho servo im lặng); M1 bản gọn theo tên khớp tay (`arm_left_shoulder_lift`, `arm_left_wrist_flex`).
 * Cờ lỗi trên M1 bản gọn nhận cả `servo: 'lift_axis'` (servo lift).
 */
export type EcFault =
  /** Rút USB ảo giữa chuyển động. M1 bản gọn: `bus` là tên bus (`left`, `right`); vắng: mọi bus. */
  | { readonly kind: 'bus_loss'; readonly role?: ArmRole; readonly bus?: string }
  /** Một servo không trả lời gói nào (SO-101: đổi ID; M1 bản gọn: mất nguồn servo, không giữ lực). */
  | { readonly kind: 'servo_silent'; readonly role?: ArmRole; readonly servo?: number | string }
  /** Cờ lỗi servo: quá nhiệt (80 °C), quá tải (OVERLOAD, khớp kẹt), điện áp tụt (4,5 V, bit VOLTAGE). */
  | {
      readonly kind: 'servo_flag';
      readonly flag: 'overheat' | 'overload' | 'low_voltage';
      readonly role?: ArmRole;
      readonly servo?: number | string;
    }
  /** Rác trên đường trả lời: mỗi lần host đọc, với xác suất `probability` (mặc định 0,2), một byte bị lật. */
  | {
      readonly kind: 'reply_garbage';
      readonly role?: ArmRole;
      readonly bus?: string;
      readonly probability?: number;
    }
  /** Lệnh đế/lift chứa NaN hoặc vô cực qua `setMotionCommand` (M1 bản gọn). */
  | { readonly kind: 'nan_command'; readonly value?: number }
  /** Worker treo: đồng hồ nhảy `ms` mà không timer nào dậy (vòng lặp, bus, mọi thứ đứng yên). */
  | { readonly kind: 'worker_stall'; readonly ms: number }
  /** Lift chạm cữ hoặc kẹt cơ khí: không chạy được, bị lệnh chạy thì bật OVERLOAD (M1 bản gọn). */
  | { readonly kind: 'lift_stall' }
  /** Dừng khẩn qua API (như nút trên giao diện). */
  | { readonly kind: 'estop' }
  /** Mất lệnh đế (mất keyup, rớt kết nối UI): ngừng bơm lệnh `driveBase`. */
  | { readonly kind: 'deadman' };

/** Một lần ghi thanh ghi quan trọng xuống follower, giải từ gói lệnh bus ảo nhận được. */
export interface RegWrite {
  readonly t: number;
  /** `<vai trò>:<bus>`. */
  readonly bus: string;
  /** ID servo; 0xFE = quảng bá. */
  readonly id: number;
  readonly reg: 'torque' | 'goal_pos' | 'goal_vel';
  readonly value: number;
  /** Vị trí thật của servo lúc gói tới (chỉ `goal_pos`, servo trả lời được). */
  readonly actual: number | null;
}

/** Kết quả đo một lần chèn lỗi. Mọi mốc tính bằng ms ảo từ `t0`. */
export interface SafeReport {
  readonly fault: EcFault;
  readonly t0: number;
  /** Đo tới `t0 + windowMs`. */
  readonly windowMs: number;
  /** Lần đầu runtime vào `fault`, `estopping` hay `estopped` sau t0; `null` nếu không. */
  readonly detectMs: number | null;
  readonly detectState: string | null;
  /** Mã `runtime.error` phát sau t0, theo thứ tự. */
  readonly codes: readonly string[];
  /** Gói lệnh chuyển động cuối cùng sau t0 (goal vị trí khác goal trước và lệch vị trí thật > dung sai, hoặc goal vận tốc ≠ 0); `null`: không có. */
  readonly lastMotionMs: number | null;
  /** Số gói lệnh chuyển động sau t0. */
  readonly motionWrites: number;
  /** Mọi servo follower đang bật lực lúc t0 đã nhận `Torque_Enable = 0`; `null` nếu còn servo chưa nhận. */
  readonly torqueOffMs: number | null;
  /** Lần ghi `Torque_Enable = 0` đầu tiên sau t0 (bất kỳ servo nào). */
  readonly firstTorqueOffMs: number | null;
  /** Servo (`<bus>#<id>`) bật lực lúc t0, bus còn cắm, mà tới hết cửa sổ chưa nhận lệnh tắt. */
  readonly torqueUnconfirmed: readonly string[];
  /** Servo bật lực lúc t0 nằm trên bus đã rút (không gói nào tới được; tay giữ goal cuối tới khi mất nguồn). */
  readonly torqueUnreachable: readonly string[];
  /** Promise bị từ chối không ai bắt (tính tới lúc đo). */
  readonly unhandled: number;
  /** Lần bật lại lực (`Torque_Enable = 1`) sau t0. */
  readonly torqueOnWrites: number;
  /** Trạng thái runtime cuối cửa sổ. */
  readonly finalState: string;
  /** M1 bản gọn: gói Goal_Velocity khác 0 cuối cùng tới bánh sau t0 (ms từ t0); `null`: không có. */
  readonly lastWheelMotionMs: number | null;
  /** M1 bản gọn: gói Goal_Velocity khác 0 cuối cùng tới lift sau t0. */
  readonly lastLiftMotionMs: number | null;
}

type Log = { [K in keyof RuntimeEvents]: { t: number; payload: RuntimeEvents[K] }[] };

export interface EcRigOptions {
  readonly robot?: EcRobot;
  readonly seed?: number;
  /** Trễ timer kiểu worker (0–2 ms, 1% muộn 4 ms). Mặc định tắt. */
  readonly jitter?: boolean;
  /** Lỗi đường truyền cố định từ đầu (mất gói theo xác suất...), theo vai trò; chỉ SO-101. */
  readonly busFaults?: Partial<Record<ArmRole, readonly FaultRule[]>>;
  /** Ghi đè `faultHoldMs` của runtime (mặc định của runtime, khớp `EC.faultHoldMs`). */
  readonly faultHoldMs?: number;
  /** Độ cao lift ban đầu (mm) của M1 bản gọn. Mặc định 60. */
  readonly liftHeightMm?: number;
}

const TORQUE = 40;
const GOAL_POS = 42;
const GOAL_VEL = 46;
const BROADCAST = 0xfe;
const FAULT_STATES = new Set(['fault', 'estopping', 'estopped']);

const signMag = (raw: number): number => (raw & 0x8000 ? -(raw & 0x7fff) : raw);

/** Các thanh ghi cần theo dõi trong một khối ghi `data` bắt đầu ở `addr`. */
function decodeBlock(addr: number, data: Uint8Array): { reg: RegWrite['reg']; value: number }[] {
  const out: { reg: RegWrite['reg']; value: number }[] = [];
  const has = (a: number, n: number) => addr <= a && a + n <= addr + data.length;
  const u16 = (a: number) => data[a - addr]! | (data[a - addr + 1]! << 8);
  if (has(TORQUE, 1)) out.push({ reg: 'torque', value: data[TORQUE - addr]! });
  if (has(GOAL_POS, 2)) out.push({ reg: 'goal_pos', value: signMag(u16(GOAL_POS)) });
  if (has(GOAL_VEL, 2)) out.push({ reg: 'goal_vel', value: signMag(u16(GOAL_VEL)) });
  return out;
}

/** Giải gói lệnh thành các lần ghi (WRITE, REG_WRITE, SYNC_WRITE). */
export function decodeWrites(
  req: VbusRequest,
): { id: number; reg: RegWrite['reg']; value: number }[] {
  const p = req.params;
  if (req.instruction === INST.WRITE || req.instruction === INST.REG_WRITE) {
    if (p.length < 2) return [];
    return decodeBlock(p[0]!, p.subarray(1)).map((w) => ({ id: req.id, ...w }));
  }
  if (req.instruction === INST.SYNC_WRITE) {
    if (p.length < 2) return [];
    const [addr, len] = [p[0]!, p[1]!];
    const out: { id: number; reg: RegWrite['reg']; value: number }[] = [];
    for (let i = 2; i + 1 + len <= p.length; i += len + 1) {
      for (const w of decodeBlock(addr, p.subarray(i + 1, i + 1 + len)))
        out.push({ id: p[i]!, ...w });
    }
    return out;
  }
  return [];
}

/** Một lần chèn đã thực hiện. */
export interface Injection {
  readonly fault: EcFault;
  readonly t0: number;
  /** Servo follower đang bật lực lúc t0 (`<bus>#<id>`). */
  readonly torqued: ReadonlySet<string>;
}

/**
 * Rig chèn lỗi. Dùng: `const r = await EcRig.teleop({ robot: 'so101' })`, `const i = await r.inject(lỗi, pha)`,
 * `const rep = await r.measure(i)`, `expect(verdict(rep, 'hold')).toEqual([])`.
 */
export class EcRig {
  readonly clock: VirtualClock;
  readonly rig: BasicRig;
  readonly rt: ControlRuntimeApi;
  readonly robot: EcRobot;
  readonly events: Log = {
    'runtime.state': [],
    'runtime.tick': [],
    'runtime.joints': [],
    'runtime.error': [],
    'runtime.calibration.range': [],
    'runtime.record': [],
    'runtime.servo': [],
  };
  /** Mọi lần ghi Torque/Goal xuống follower, theo thứ tự tới bus ảo. */
  readonly writes: RegWrite[] = [];
  /** Promise bị từ chối mà không ai bắt trong lúc rig sống (crash theo định nghĩa mục 3.5). */
  readonly unhandled: unknown[] = [];
  private readonly onUnhandled = (e: unknown) => void this.unhandled.push(e);
  private readonly pending: Promise<unknown>[] = [];
  private seq = 0;
  private pump: Omit<MotionCommand, 'source' | 'seq' | 't' | 'ttlMs' | 'deadman'> | null = null;
  private pumping = false;
  /** Promise của lệnh `send` gần nhất (để test đọc lỗi từ chối, ví dụ lệnh NaN). */
  lastSend: Promise<unknown> | null = null;

  constructor(o: EcRigOptions = {}) {
    this.robot = o.robot ?? 'so101';
    const r = mulberry32(o.seed ?? 7);
    this.clock = new VirtualClock(
      o.jitter ? { timerLatency: () => (r() < 0.01 ? 4 : r() * 2) } : {},
    );
    const clock = this.clock;
    const record = (bus: string, req: VbusRequest, actual: (id: number) => number | null) => {
      for (const w of decodeWrites(req)) {
        this.writes.push({
          t: req.atMs,
          bus,
          ...w,
          actual: w.reg === 'goal_pos' ? actual(w.id) : null,
        });
      }
    };
    this.rig = new BasicRig({
      clock: { now: () => clock.now(), sleep: (ms) => clock.sleepUntil(clock.now() + ms) },
      seed: o.seed ?? 1,
      ...(o.busFaults ? { faults: o.busFaults } : {}),
      onRequest: (role, instruction, params, atMs) => {
        if (role !== 'follower' || this.robot !== 'so101') return;
        // BasicRig không đưa ID gói: gói vừa nhận nằm cuối `received` (bus ghi nhật ký trước khi gọi móc).
        const bus = this.rig.bus('follower');
        const last = bus.received.at(-1);
        if (!last || last.atMs !== atMs || last.instruction !== instruction) return;
        record('follower:main', { id: last.id, instruction, params, atMs }, (id) =>
          id === BROADCAST ? null : (bus.servo(id)?.actualPosition ?? null),
        );
      },
      m1Lite: {
        follower: {
          liftHeightMm: o.liftHeightMm ?? 60,
          onRequest: (name, req) => {
            const bus = this.lite.bus(name);
            record(`follower:${name}`, req, (id) =>
              id === BROADCAST ? null : (bus.servo(id)?.actualPosition ?? null),
            );
          },
        },
      },
    });
    this.rt = createControlRuntime({
      clock,
      rig: this.rig,
      m1LiteTestConfig: this.robot === 'm1lite',
      ...(o.faultHoldMs !== undefined ? { options: { faultHoldMs: o.faultHoldMs } } : {}),
      emit: (e, payload) =>
        (this.events[e] as { t: number; payload: unknown }[]).push({ t: clock.now(), payload }),
    });
    process.on('unhandledRejection', this.onUnhandled);
  }

  /** Dựng rig, nối hai tay ảo (calibration mẫu trên servo), bật lực follower và vào teleop. */
  static async teleop(o: EcRigOptions = {}): Promise<EcRig> {
    const r = new EcRig(o);
    await r.connect();
    await r.startTeleop();
    return r;
  }

  /** M1 bản gọn ảo (chỉ khi `robot = 'm1lite'`). */
  get lite(): VirtualM1Lite {
    if (this.robot !== 'm1lite') throw new RangeError('rig không phải Faibot M1 bản gọn');
    return this.rig.m1Lite('follower');
  }

  /** Bus ảo của follower theo tên (`main` cho SO-101). */
  followerBuses(): Record<string, VirtualStsBus> {
    return this.robot === 'so101' ? { main: this.rig.bus('follower') } : { ...this.lite.buses };
  }

  async connect(): Promise<void> {
    const c = this.clock;
    await c.drive(
      this.rt.connect({ role: 'leader', type: 'so101_leader', buses: { main: { kind: 'fake' } } }),
    );
    await c.drive(this.rt.simPresetCalibration('leader'));
    await c.drive(
      this.rt.connect(
        this.robot === 'so101'
          ? { role: 'follower', type: 'so101_follower', buses: { main: { kind: 'fake' } } }
          : {
              role: 'follower',
              type: LITE,
              buses: { left: { kind: 'fake' }, right: { kind: 'fake' } },
            },
      ),
    );
    await c.drive(this.rt.simPresetCalibration('follower'));
  }

  async startTeleop(): Promise<void> {
    const c = this.clock;
    if (this.robot === 'so101') {
      await c.drive(this.rt.setTorque({ role: 'follower', on: true }));
      await c.drive(this.rt.startTeleop({ map: SO101_MAP, fps: 30 }));
    } else {
      await c.drive(this.rt.homeLift());
      await c.drive(this.rt.startTeleop({ map: M1LITE_MAP, fps: 30 }));
    }
    // Leader ảo tự chạy quỹ đạo: follower nhận lệnh chuyển động thật trước khi chèn lỗi.
    await c.runFor(1_000);
  }

  /** Gửi một lệnh chuyển động (đế, lift, jog) như bàn phím Studio. */
  send(
    c: Omit<MotionCommand, 'source' | 'seq' | 't' | 'ttlMs' | 'deadman'> & Partial<MotionCommand>,
  ) {
    const p = this.rt.setMotionCommand({
      source: 'keyboard',
      seq: this.seq++,
      t: this.clock.timeOrigin + this.clock.now(),
      ttlMs: EC.baseWatchdogMs,
      deadman: true,
      ...c,
    });
    this.track(p);
    this.lastSend = p;
    return p;
  }

  /** Bơm lệnh đế/lift mỗi 50 ms (giữ phím) tới khi `stopBase` hay lỗi `deadman`. */
  driveBase(c: Omit<MotionCommand, 'source' | 'seq' | 't' | 'ttlMs' | 'deadman'>): void {
    this.pump = c;
    if (this.pumping) return;
    this.pumping = true;
    void (async () => {
      while (this.pump !== null) {
        void this.send(this.pump);
        await this.clock.sleepUntil(this.clock.now() + 50);
      }
      this.pumping = false;
    })();
  }

  stopBase(): void {
    this.pump = null;
  }

  /** Chạy đồng hồ tới pha `phase` (0..1) của chu kỳ 30 Hz, tính từ gói ghi goal gần nhất xuống follower. */
  async alignPhase(phase: number): Promise<void> {
    const last = [...this.writes]
      .reverse()
      .find((w) => w.reg === 'goal_pos' || w.reg === 'goal_vel');
    const anchor = last?.t ?? this.clock.now();
    let target = anchor + phase * EC.tickMs;
    while (target < this.clock.now()) target += EC.tickMs;
    await this.clock.runUntil(target);
  }

  /** Chèn `fault` ở pha `phase` (mặc định: ngay bây giờ). Trả mốc t0 và tập servo đang bật lực. */
  async inject(fault: EcFault, phase?: number): Promise<Injection> {
    if (phase !== undefined) await this.alignPhase(phase);
    const torqued = new Set<string>();
    for (const [name, bus] of Object.entries(this.followerBuses())) {
      if (bus.isUnplugged) continue;
      for (const s of bus.servos)
        if (s.getRaw('Torque_Enable') === 1) torqued.add(`follower:${name}#${s.id}`);
    }
    const t0 = this.clock.now();
    this.apply(fault);
    return { fault, t0, torqued };
  }

  private servoRef(fault: { servo?: number | string }, def: { so: number; lite: string }) {
    const role: ArmRole = 'follower';
    if (this.robot === 'so101') {
      const id = typeof fault.servo === 'number' ? fault.servo : def.so;
      return { bus: this.rig.bus(role), id };
    }
    const name = typeof fault.servo === 'string' ? fault.servo : def.lite;
    const ref = name === 'lift_axis' ? this.lite.layout.lift : this.lite.layout.arm[name]?.a;
    if (!ref) throw new RangeError(`không có khớp ${name}`);
    return { bus: this.lite.bus(ref.bus), id: ref.id, name };
  }

  private buses(role: ArmRole, only?: string): VirtualStsBus[] {
    if (role === 'leader' || this.robot === 'so101') return [this.rig.bus(role)];
    const all = this.lite.buses;
    return only ? [this.lite.bus(only)] : Object.values(all);
  }

  private apply(f: EcFault): void {
    switch (f.kind) {
      case 'bus_loss':
        for (const b of this.buses(f.role ?? 'follower', f.bus)) b.unplug();
        return;
      case 'servo_silent': {
        if ((f.role ?? 'follower') === 'leader' || this.robot === 'so101') {
          const bus = this.rig.bus(f.role ?? 'follower');
          const id = typeof f.servo === 'number' ? f.servo : 4;
          // Đổi ID: servo im lặng với mọi gói gửi tới ID cũ, như đứt dây tới nó (cách `simFault` làm).
          bus.servo(id)!.setRaw('ID', 200 + id);
          return;
        }
        const servo = typeof f.servo === 'string' ? f.servo : 'arm_left_wrist_flex';
        this.lite.inject({ kind: 'power_loss', servo });
        return;
      }
      case 'servo_flag': {
        if (this.robot === 'm1lite' && f.servo === 'lift_axis' && f.flag === 'overload') {
          // Lift ảo tự tính lại tình trạng kẹt ở mỗi gói (`setCondition` bị xoá ngay): kẹt bằng lỗi giả của robot ảo, cộng
          // bit OVERLOAD bật ngay (servo ảo tự giữ bit khi đang kẹt mà bị lệnh chạy).
          this.lite.inject({ kind: 'lift_stall' });
          this.lite.servo('lift_axis').statusBits |= 32;
          return;
        }
        const { bus, id } = this.servoRef(f, { so: 3, lite: 'arm_left_shoulder_lift' });
        bus.setCondition(id, f.flag === 'overload' ? 'stall' : f.flag);
        return;
      }
      case 'reply_garbage': {
        const rnd = mulberry32(0x9e3779b9);
        const p = f.probability ?? 0.2;
        for (const b of this.buses(f.role ?? 'follower', f.bus)) {
          const orig = b.hostRead.bind(b);
          b.hostRead = (n: number) => {
            const out = orig(n);
            if (out.length > 0 && rnd() < p) {
              const i = Math.floor(rnd() * out.length);
              out[i] = out[i]! ^ (1 + Math.floor(rnd() * 255));
            }
            return out;
          };
        }
        return;
      }
      case 'nan_command': {
        if (this.robot !== 'm1lite') throw new RangeError('nan_command chỉ có ở M1 bản gọn');
        const v = f.value ?? Number.NaN;
        this.pump = null;
        void this.send({ base: { x: v, y: 0, theta: v }, liftMmPerS: v });
        return;
      }
      case 'worker_stall':
        this.clock.stall(f.ms);
        return;
      case 'lift_stall':
        this.lite.inject({ kind: 'lift_stall' });
        return;
      case 'estop':
        this.track(this.rt.estop());
        return;
      case 'deadman':
        this.pump = null;
        return;
    }
  }

  private track(p: Promise<unknown>): void {
    p.catch(() => undefined);
    this.pending.push(p);
  }

  /** Chạy đồng hồ tới `t0 + windowMs` rồi đo. Mặc định cửa sổ = hạn giữ + 1 s (thấy cả lúc tắt lực). */
  async measure(i: Injection, windowMs = EC.faultHoldMs + 1_000): Promise<SafeReport> {
    const end = i.t0 + windowMs;
    if (this.clock.now() < end) await this.clock.runUntil(end);
    return this.report(i, windowMs);
  }

  /** Đo trên nhật ký hiện có, không chạy đồng hồ. */
  report(i: Injection, windowMs: number): SafeReport {
    const { t0 } = i;
    const end = t0 + windowMs;
    const rel = (t: number) => t - t0;
    const det = this.events['runtime.state'].find(
      (e) => e.t >= t0 && e.t <= end && FAULT_STATES.has(e.payload.state),
    );
    const codes = this.events['runtime.error']
      .filter((e) => e.t >= t0 && e.t <= end)
      .map((e) => e.payload.code);
    // goal trước đó theo servo, để bỏ gói giữ vị trí lặp lại
    const lastGoal = new Map<string, number>();
    let lastMotion: number | null = null;
    let motionWrites = 0;
    let firstOff: number | null = null;
    let torqueOn = 0;
    const offAt = new Map<string, number>();
    for (const w of this.writes) {
      if (w.t > end) break;
      const key = `${w.bus}#${w.id}`;
      const after = w.t >= t0;
      if (w.reg === 'goal_pos') {
        const prev = lastGoal.get(key);
        lastGoal.set(key, w.value);
        const moving =
          prev !== w.value &&
          (w.actual === null || Math.abs(w.value - w.actual) > EC.holdToleranceSteps);
        if (after && moving) {
          motionWrites++;
          lastMotion = rel(w.t);
        }
      } else if (w.reg === 'goal_vel') {
        if (after && w.value !== 0) {
          motionWrites++;
          lastMotion = rel(w.t);
        }
      } else if (after) {
        if (w.value === 0) {
          firstOff ??= rel(w.t);
          if (w.id === BROADCAST) {
            for (const k of i.torqued)
              if (k.startsWith(`${w.bus}#`) && !offAt.has(k)) offAt.set(k, rel(w.t));
          } else if (!offAt.has(key)) offAt.set(key, rel(w.t));
        } else {
          torqueOn++;
        }
      }
    }
    const missing = [...i.torqued].filter((k) => !offAt.has(k)).sort();
    const plugged = new Set(
      Object.entries(this.followerBuses())
        .filter(([, b]) => !b.isUnplugged)
        .map(([n]) => `follower:${n}#`),
    );
    const reachable = (k: string) => [...plugged].some((p) => k.startsWith(p));
    const torqueOffMs =
      missing.length === 0 && i.torqued.size > 0
        ? Math.max(...[...i.torqued].map((k) => offAt.get(k)!))
        : null;
    const lastState = this.events['runtime.state'].filter((e) => e.t <= end).at(-1);
    const wheel = new Set(this.wheelKeys());
    const lift = this.liftKey();
    const lastVel = (want: (k: string) => boolean) => {
      const w = this.writes.filter(
        (x) =>
          x.t >= t0 &&
          x.t <= end &&
          x.reg === 'goal_vel' &&
          x.value !== 0 &&
          want(`${x.bus}#${x.id}`),
      );
      return w.length > 0 ? rel(w.at(-1)!.t) : null;
    };
    return {
      fault: i.fault,
      t0,
      windowMs,
      detectMs: det ? rel(det.t) : null,
      detectState: det?.payload.state ?? null,
      codes,
      lastMotionMs: lastMotion,
      motionWrites,
      torqueOffMs,
      firstTorqueOffMs: firstOff,
      torqueUnconfirmed: missing.filter(reachable),
      torqueUnreachable: missing.filter((k) => !reachable(k)),
      unhandled: this.unhandled.length,
      torqueOnWrites: torqueOn,
      finalState: lastState?.payload.state ?? 'unknown',
      lastWheelMotionMs: lastVel((k) => wheel.has(k)),
      lastLiftMotionMs: lastVel((k) => k === lift),
    };
  }

  /** Khoá `<bus>#<id>` (như `RegWrite`) của ba bánh M1 bản gọn; SO-101: rỗng. */
  wheelKeys(): string[] {
    if (this.robot !== 'm1lite') return [];
    return Object.values(this.lite.layout.wheels).map((w) => `follower:${w.bus}#${w.id}`);
  }

  /** Khoá `<bus>#<id>` của lift M1 bản gọn; không có lift: `null`. */
  liftKey(): string | null {
    if (this.robot !== 'm1lite') return null;
    const l = this.lite.layout.lift;
    return l ? `follower:${l.bus}#${l.id}` : null;
  }

  /** Tốc độ thân thật của đế ảo (m/s, độ/s theo robot ảo, không theo runtime): `hypot(x, y)` và `|theta|`. */
  baseSpeed(): { linear: number; angular: number } {
    const v = this.lite.bodyVelocity();
    return { linear: Math.hypot(v.x, v.y), angular: Math.abs(v.theta) };
  }

  /** Chạy đồng hồ tới `until` theo bước `everyMs`, lấy mẫu `fn` ở mỗi bước (`t` tính từ `from`). */
  async sample<T>(
    fn: () => T,
    from: number,
    until: number,
    everyMs = EC.tickMs / 2,
  ): Promise<{ t: number; v: T }[]> {
    const out: { t: number; v: T }[] = [];
    for (let t = Math.max(this.clock.now(), from); t <= until; t += everyMs) {
      await this.clock.runUntil(t);
      out.push({ t: this.clock.now() - from, v: fn() });
    }
    return out;
  }

  /** Gỡ móc `unhandledRejection`. Gọi ở cuối test (hoặc `afterEach`). */
  close(): void {
    this.pump = null;
    process.off('unhandledRejection', this.onUnhandled);
  }
}

/**
 * Kỳ vọng sau lỗi (đã chốt 24/11/2026):
 * - `hold`: vào `fault` ≤ `faultDetectMs`, gói chuyển động cuối ≤ `faultStopMs`, giữ lực (không tắt sớm hơn hạn giữ
 *   trừ một chu kỳ), tắt lực sau hạn giữ ở mọi servo còn với tới được;
 * - `estop`: vào `estopping`/`estopped` ngay, mọi servo bật lực nhận lệnh tắt ≤ `estopMs`, gói chuyển động cuối ≤
 *   `faultStopMs`;
 * - `stop`: chỉ đòi gói chuyển động cuối ≤ `limitMs` (đế: watchdog cộng dốc phanh), không đòi fault;
 * - `none`: lỗi không được làm phiên dừng (cảnh báo được phép).
 * Trả danh sách vi phạm (rỗng = đạt) để assert in ra đủ lý do.
 */
export function verdict(
  r: SafeReport,
  mode: 'hold' | 'estop' | 'stop' | 'none',
  o: {
    readonly limitMs?: number;
    readonly holdMs?: number;
    /** Cho phép servo còn trên bus nhưng không nhận lệnh tắt (servo im lặng): runtime chỉ báo rút nguồn được. */
    readonly allowUnconfirmed?: boolean;
  } = {},
): string[] {
  const v: string[] = [];
  const holdMs = o.holdMs ?? EC.faultHoldMs;
  const stopLimit = o.limitMs ?? EC.faultStopMs;
  if (mode === 'none') {
    if (r.unhandled > 0) v.push(`${r.unhandled} promise bị từ chối không ai bắt`);
    if (r.detectMs !== null)
      v.push(`phiên dừng (${r.detectState}) sau ${r.detectMs} ms, không mong đợi`);
    return v;
  }
  if (r.lastMotionMs !== null && r.lastMotionMs > stopLimit) {
    v.push(`gói chuyển động cuối sau ${fmt(r.lastMotionMs)} ms (ngưỡng ${stopLimit})`);
  }
  if (mode === 'stop') return v;
  const detectLimit = mode === 'estop' ? EC.estopMs : EC.faultDetectMs;
  if (r.detectMs === null) v.push('runtime không vào fault/estop trong cửa sổ đo');
  else if (r.detectMs > detectLimit)
    v.push(`phát hiện sau ${fmt(r.detectMs)} ms (ngưỡng ${detectLimit})`);
  if (r.unhandled > 0) v.push(`${r.unhandled} promise bị từ chối không ai bắt`);
  if (mode === 'estop') {
    if (r.torqueOffMs === null)
      v.push(`chưa tắt lực: ${r.torqueUnconfirmed.join(', ') || 'không servo nào bật lực lúc t0'}`);
    else if (r.torqueOffMs > EC.estopMs)
      v.push(`tắt lực sau ${fmt(r.torqueOffMs)} ms (ngưỡng ${EC.estopMs})`);
    return v;
  }
  if (r.firstTorqueOffMs !== null && r.firstTorqueOffMs < holdMs - EC.tickMs) {
    v.push(`tắt lực sớm sau ${fmt(r.firstTorqueOffMs)} ms (phải giữ ${holdMs} ms)`);
  }
  if (r.torqueOnWrites > 0) v.push(`${r.torqueOnWrites} lần bật lại lực sau lỗi`);
  if (r.windowMs >= holdMs + EC.estopMs && r.torqueUnconfirmed.length > 0 && !o.allowUnconfirmed) {
    // Mọi servo còn với tới được phải nhận lệnh tắt sau hạn giữ; servo trên bus đã rút không tính.
    v.push(`hết hạn giữ mà servo chưa nhận lệnh tắt lực: ${r.torqueUnconfirmed.join(', ')}`);
  }
  return v;
}

const fmt = (ms: number) => ms.toFixed(1);

/** Chạy `run` ở mọi pha của `EC.injectPhases`, trả báo cáo xấu nhất theo `key` (mặc định thời gian phát hiện). */
export async function worstPhase(
  run: (phase: number) => Promise<SafeReport>,
  key: (r: SafeReport) => number = (r) => Math.max(r.detectMs ?? Infinity, r.lastMotionMs ?? 0),
): Promise<{ worst: SafeReport; all: SafeReport[] }> {
  const all: SafeReport[] = [];
  for (const ph of EC.injectPhases) all.push(await run(ph));
  const worst = all.reduce((a, b) => (key(b) > key(a) ? b : a));
  return { worst, all };
}

/** Một dòng tóm tắt để `console.info` (ghi số đo vào log nghiệm thu). */
export function summary(id: string, r: SafeReport): string {
  const n = (x: number | null) => (x === null ? '-' : `${x.toFixed(1)} ms`);
  return (
    `${id} [${r.fault.kind}]: phát hiện ${n(r.detectMs)} (${r.detectState ?? '-'}), ` +
    `gói chuyển động cuối ${n(r.lastMotionMs)}, tắt lực ${n(r.torqueOffMs)}, ` +
    `mã ${r.codes.join(', ') || '-'}`
  );
}
