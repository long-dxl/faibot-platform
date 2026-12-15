// SPDX-License-Identifier: Apache-2.0
// VirtualM1Lite: Faibot M1 v0.5 bản gọn ảo (`faibot_m1_lite`) dựng từ file cấu hình servo `faibot-m1-lite-servos/1`:
// một `VirtualStsBus` mỗi bus trong file, chung đồng hồ; tay 12 servo (thêm servo B khi file ghép đôi), 3 bánh, lift.
// Mỗi bus là một `SerialPeer` (C1): bọc bằng `FakeSerialTransport` rồi đưa cho plugin như cổng USB thật.
//
// Mô hình cơ khí (tham số là ước lượng, chưa đo trên robot):
// - Servo tay: `VirtualServo` (động học bậc 1, chặn cơ khí). Góc khớp tính theo độ quanh `zeros` (mặc định 2048),
//   servo B quay theo dấu `sign`. Cặp ghép đôi nối cứng: một servo giữ lực thì servo kia theo, hai servo cùng giữ thì
//   khớp lấy trung bình (không mô phỏng tải, xoắn; giám sát cặp có test riêng ở plugin cũ).
// - Bánh: servo nhiều vòng chế độ vận tốc (`servos.ts`). Tư thế đế (x, y, θ) tích phân từ quãng quay thật của ba
//   bánh theo động học omni của LeKiwi (`base.ts`), bước 2 ms, nghiệm đúng khi vận tốc thân hằng.
// - Lift: servo nhiều vòng chế độ vận tốc, encoder 0–4095 quấn vòng (host đếm vòng), chặn cứng hai đầu, công tắc dưới
//   ấn khi độ cao ≤ `switchHeightMm` (đưa cho plugin qua `homeSwitch`).
//
// Lỗi giả (bật tắt được, `inject` trả bộ điều khiển có `clear`): bánh kẹt, lift kẹt, lỡ gói đọc vị trí lift, mất nguồn
// một servo hay cả một bus (servo im lặng với mọi gói kể cả quảng bá; có nguồn lại thì SRAM về mặc định, torque tắt).
// Lỗi trên đường truyền (mất gói, sai checksum...) đi qua `bus` của từng `VirtualStsBus`.
import type { BaseCapabilities, LeRobotCalibration, LiftCapabilities } from '@faibotic/contracts';
import { ManualClock, type Clock } from '../clock.ts';
import { VirtualStsBus, type VbusRequest, type VirtualStsBusOptions } from '../vbus/bus.ts';
import { INST } from '../vbus/protocol.ts';
import { VSTS_TABLE } from '../vbus/table.ts';
import type { VirtualServo } from '../vbus/servo.ts';
import {
  integratePose,
  OmniBase,
  type M1LiteBasePose,
  type M1LiteBodyVelocity,
  type M1LiteSimBaseGeometry,
} from './base.ts';
import {
  m1LiteSimServos,
  M1_LITE_SIM_ARM_JOINTS,
  M1_LITE_SIM_LAYOUT_SAMPLES,
  M1_LITE_SIM_LIFT,
  M1_LITE_SIM_MODEL_NUMBERS,
  M1_LITE_SIM_WHEELS,
  parseM1LiteSimLayout,
  type M1LiteSimLayout,
  type M1LiteSimServo,
} from './layout.ts';
import { MultiTurnServo } from './servos.ts';

const REV = 4096;
const STEPS_PER_DEG = REV / 360;
/** Bước tích phân tư thế đế (ms). */
const BASE_STEP_MS = 2;

/**
 * Đế của cấu hình test (số giả, **không phải số robot**: robot chưa cấp hình học, trần, gia tốc phanh, câu R-2). Góc
 * lắp 150°, 270°, 30° (bánh trái, sau, phải), bán kính bánh 5 cm, đế 12,5 cm, trần 3000 bước/s, `Acceleration` 40.
 */
export const M1_LITE_SIM_BASE: BaseCapabilities = Object.freeze({
  wheelRadiusM: 0.05,
  baseRadiusM: 0.125,
  wheels: Object.freeze([
    Object.freeze({ servo: 'base_left_wheel', angleDeg: 150 }),
    Object.freeze({ servo: 'base_back_wheel', angleDeg: 270 }),
    Object.freeze({ servo: 'base_right_wheel', angleDeg: 30 }),
  ]) as unknown as BaseCapabilities['wheels'],
  maxWheelRaw: 3000,
  limits: Object.freeze([
    Object.freeze({
      upToHeightMm: 500,
      linearMps: 0.2,
      angularDps: 60,
      linearAccelMps2: 0.5,
      angularAccelDps2: 90,
    }),
  ]) as unknown as BaseCapabilities['limits'],
  accelerationReg: 40,
});

/** Tham số cơ khí lift của robot ảo (cùng tên trường với tuỳ chọn lift của plugin). */
export interface M1LiteSimLiftParams {
  /** mm mỗi vòng servo. */
  readonly leadMmPerRev: number;
  /** `1`: vị trí servo tăng khi lift lên. */
  readonly direction: 1 | -1;
  /** Độ cao tại công tắc dưới (mm); công tắc ấn khi độ cao ≤ số này. */
  readonly switchHeightMm: number;
  /** Chặn cứng (mm): dưới công tắc một chút và trên giới hạn mềm. */
  readonly hardStopsMm: { readonly lo: number; readonly hi: number };
}

/**
 * Lift của cấu hình test (số giả, **không phải số robot**, câu R-1): lead 131 mm/vòng như AlohaMini2, công tắc ở 0 mm,
 * chặn cứng −3 mm và 520 mm. Cùng số với tuỳ chọn lift dùng trong test HAL.
 */
export const M1_LITE_SIM_LIFT_PARAMS: M1LiteSimLiftParams = Object.freeze({
  leadMmPerRev: 131,
  direction: 1,
  switchHeightMm: 0,
  hardStopsMm: Object.freeze({ lo: -3, hi: 520 }),
});

/** Khai báo `capabilities.lift` của cấu hình test. */
export const M1_LITE_SIM_LIFT_CAPS: LiftCapabilities = Object.freeze({
  minMm: 0,
  maxMm: 500,
  maxLeadMm: 50,
  stepMmPerTick: 5,
  homingTimeoutMs: 40_000,
});

/**
 * Tuỳ chọn điều khiển lift của cấu hình test (vòng P, về gốc), thêm vào `M1_LITE_SIM_LIFT_PARAMS` để thành tuỳ chọn
 * lift của plugin (cộng `caps` và `homeSwitch`).
 */
export const M1_LITE_SIM_LIFT_CONTROL = Object.freeze({
  maxSpeedMmS: 100,
  kpPerS: 4,
  homingSpeedMmS: 20,
  torqueLimit: 600,
});

/** Biên cơ khí của khớp tay quanh `zeros` (độ). `wrist_roll` quay đủ vòng. */
export const M1_LITE_SIM_JOINT_STOPS_DEG: Readonly<
  Record<string, { readonly lo: number; readonly hi: number } | null>
> = Object.freeze({
  shoulder_pan: { lo: -110, hi: 110 },
  shoulder_lift: { lo: -100, hi: 100 },
  elbow_flex: { lo: -100, hi: 100 },
  wrist_flex: { lo: -100, hi: 100 },
  wrist_roll: null,
  gripper: { lo: -5, hi: 120 },
});

/** Lỗi giả của M1 bản gọn ảo. */
export type M1LiteSimFault =
  /** Bánh kẹt: không quay; bị lệnh chạy thì tải ±1000 ‰ và bit OVERLOAD (chẩn đoán HAL thấy `bus.stall`). */
  | { readonly kind: 'wheel_stall'; readonly wheel: string }
  /** Lift kẹt (ví dụ kẹt lúc về gốc): không chạy; bị lệnh chạy thì bit OVERLOAD như bánh kẹt. */
  | { readonly kind: 'lift_stall' }
  /** Lift không trả lời `count` gói đọc vị trí tiếp theo (READ hay SYNC_READ chạm `Present_Position`); vắng: tới khi `clear`. */
  | { readonly kind: 'lift_read_drop'; readonly count?: number }
  /** Mất nguồn cả một bus: mọi servo trên bus im lặng, không giữ lực; `clear` có nguồn lại (torque tắt). */
  | { readonly kind: 'power_loss'; readonly bus: string }
  /** Mất nguồn một servo (tên như plugin). */
  | { readonly kind: 'power_loss'; readonly servo: string };

/** Bộ điều khiển một lỗi giả đang bật. */
export interface M1LiteFaultHandle {
  readonly fault: M1LiteSimFault;
  /** `false` sau `clear` (hoặc khi `lift_read_drop` đã dùng hết lượt). */
  readonly active: boolean;
  clear(): void;
}

/** Chuyển động "người cầm" của robot ảo (chỉ khớp tay đang tắt torque). */
export type M1LiteSimMotion =
  | { readonly kind: 'hold' }
  /** Quét đồng thời mọi khớp tay (trừ `wrist_roll`): giữa → biên dưới → biên trên → giữa (bước ghi biên của calibrate). */
  | { readonly kind: 'sweep'; readonly ms?: number };

/** Tuỳ chọn tạo M1 bản gọn ảo. */
export interface VirtualM1LiteOptions {
  /**
   * File cấu hình (JSON đã `parse`) hay tên mẫu `'single'`, `'paired'`, `'tram_ban'` (trạm bàn: chỉ hai tay, không
   * bánh, không lift); mặc định `'single'` như plugin.
   */
  readonly layout?: unknown;
  readonly clock?: Clock;
  /** Seed cho RNG của các bus. Mặc định 1. */
  readonly seed?: number;
  /** Góc khớp tay ban đầu (độ quanh `zeros`); khớp vắng: 0. */
  readonly pose?: Readonly<Record<string, number>>;
  /** Raw ứng với góc 0 theo tên servo tay (kể cả `<khớp>_b`); mặc định 2048. */
  readonly zeros?: Readonly<Record<string, number>>;
  /** Hình học đế; mặc định `M1_LITE_SIM_BASE`. */
  readonly base?: M1LiteSimBaseGeometry;
  /** Tư thế đế ban đầu; mặc định gốc. */
  readonly basePose?: M1LiteBasePose;
  /** Cơ khí lift; mặc định `M1_LITE_SIM_LIFT_PARAMS`. */
  readonly lift?: M1LiteSimLiftParams;
  /** Độ cao lift ban đầu (mm); mặc định 150. */
  readonly liftHeightMm?: number;
  /** Vị trí tuyệt đối (bước) của lift ở độ cao 0; mặc định 3·4096 + 1234 (để bộ đếm của host phải gỡ vòng). */
  readonly liftZeroAbs?: number;
  /** Lỗi giả bật ngay lúc tạo. */
  readonly faults?: readonly M1LiteSimFault[];
  /** Tuỳ chọn chung cho mọi bus ảo (lỗi đường truyền, chia đoạn, `timing`...). `wireLimit` mặc định 4096. */
  readonly bus?: Omit<VirtualStsBusOptions, 'ids' | 'clock' | 'servo' | 'onRequest'>;
  /** Gọi với mỗi gói lệnh (sau khi robot ảo cập nhật cơ khí và lỗi giả). */
  readonly onRequest?: (bus: string, req: VbusRequest) => void;
}

/** Bus ảo có móc sau mỗi lần host ghi (trả lại servo vừa bỏ lỡ một gói đọc). */
class LiteStsBus extends VirtualStsBus {
  constructor(
    o: VirtualStsBusOptions,
    private readonly after: () => void,
  ) {
    super(o);
  }
  override hostWrite(bytes: Uint8Array): void {
    try {
      super.hostWrite(bytes);
    } finally {
      this.after();
    }
  }
}

interface ActiveFault {
  readonly fault: M1LiteSimFault;
  active: boolean;
  /** `lift_read_drop`: lượt còn lại. */
  left: number;
}

const POS = VSTS_TABLE.Present_Position.address;

/** Faibot M1 bản gọn ảo. */
export class VirtualM1Lite {
  readonly clock: Clock;
  readonly layout: M1LiteSimLayout;
  /** Bus ảo theo tên trong file cấu hình. */
  readonly buses: Readonly<Record<string, VirtualStsBus>>;
  /** Raw ứng với góc 0 của servo tay. */
  readonly zeros: Readonly<Record<string, number>>;
  readonly omni: OmniBase;
  readonly liftParams: M1LiteSimLiftParams;
  private readonly specs: readonly M1LiteSimServo[];
  private readonly byName = new Map<string, VirtualServo>();
  /** Servo theo bus, đủ cả servo đang im lặng. */
  private readonly allByBus = new Map<string, VirtualServo[]>();
  private readonly faultsOn: ActiveFault[] = [];
  private readonly skipping = new Set<string>();
  private readonly onRequest: VirtualM1LiteOptions['onRequest'];
  private readonly liftZeroAbs: number;
  private pose: M1LiteBasePose;
  private tMech: number;
  private motion: M1LiteSimMotion = { kind: 'hold' };
  private motionStart = 0;
  private readonly wheelOrder: readonly string[];
  /** Vị trí tuyệt đối của ba bánh ở lần tích phân tư thế gần nhất. */
  private wheelAbs: number[] = [];

  constructor(o: VirtualM1LiteOptions = {}) {
    this.clock = o.clock ?? new ManualClock();
    const raw =
      o.layout === undefined
        ? M1_LITE_SIM_LAYOUT_SAMPLES.single
        : o.layout === 'single' || o.layout === 'paired' || o.layout === 'tram_ban'
          ? M1_LITE_SIM_LAYOUT_SAMPLES[o.layout]
          : o.layout;
    this.layout = parseM1LiteSimLayout(raw);
    this.specs = m1LiteSimServos(this.layout);
    this.onRequest = o.onRequest;
    this.liftParams = o.lift ?? M1_LITE_SIM_LIFT_PARAMS;
    this.liftZeroAbs = o.liftZeroAbs ?? 3 * REV + 1234;
    const geo = o.base ?? M1_LITE_SIM_BASE;
    this.omni = new OmniBase(geo);
    // trạm bàn: không bánh, đế đứng yên
    this.wheelOrder = this.layout.lift === null ? [] : geo.wheels.map((w) => w.servo);
    for (const w of this.wheelOrder) {
      if (!(M1_LITE_SIM_WHEELS as readonly string[]).includes(w))
        throw new RangeError(`hình học đế có bánh lạ ${w}`);
    }
    this.pose = o.basePose ?? { x: 0, y: 0, thetaDeg: 0 };

    const zeros: Record<string, number> = {};
    for (const s of this.specs) {
      if (s.role === 'arm' || s.role === 'pair_b') zeros[s.name] = o.zeros?.[s.name] ?? 2048;
    }
    for (const k of Object.keys(o.zeros ?? {}))
      if (!(k in zeros)) throw new RangeError(`không có servo tay ${k}`);
    this.zeros = zeros;
    for (const k of Object.keys(o.pose ?? {}))
      if (!M1_LITE_SIM_ARM_JOINTS.includes(k)) throw new RangeError(`không có khớp ${k}`);

    const t0 = this.clock.now();
    this.tMech = t0;
    const buses: Record<string, VirtualStsBus> = {};
    this.layout.buses.forEach((bus, bi) => {
      const mine = this.specs.filter((s) => s.bus === bus);
      const byId = new Map(mine.map((s) => [s.id, s]));
      const b = new LiteStsBus(
        {
          wireLimit: 4096,
          seed: (o.seed ?? 1) * 7 + bi,
          ...o.bus,
          ids: mine.map((s) => s.id),
          clock: this.clock,
          servo: (id) => {
            const s = byId.get(id)!;
            if (s.role !== 'arm' && s.role !== 'pair_b') return {};
            return {
              actual: this.jointToRaw(s, o.pose?.[s.joint!] ?? 0),
              ...(this.stopsOf(s) ? { stops: this.stopsOf(s)! } : {}),
            };
          },
          onRequest: (req) => this.beforeRequest(bus, req),
        },
        () => this.restoreSkipped(),
      );
      const arr = b.servos;
      for (const s of mine) {
        const i = arr.findIndex((v) => v.id === s.id);
        if (s.role === 'wheel') {
          arr[i] = new MultiTurnServo({ ...o.bus?.dynamics, id: s.id, abs: 2048 });
        } else if (s.role === 'lift') {
          const lp = this.liftParams;
          const a = this.liftAbsOf(lp.hardStopsMm.lo);
          const z = this.liftAbsOf(lp.hardStopsMm.hi);
          arr[i] = new MultiTurnServo({
            ...o.bus?.dynamics,
            id: s.id,
            abs: this.liftAbsOf(o.liftHeightMm ?? 150),
            limits: { lo: Math.min(a, z), hi: Math.max(a, z) },
          });
        }
        const v = arr[i]!;
        v.update(t0);
        v.setRaw('Model_Number', M1_LITE_SIM_MODEL_NUMBERS[s.model]!);
        v.flash.set(v.mem.subarray(0, v.flash.length));
        this.byName.set(s.name, v);
      }
      this.allByBus.set(bus, [...arr]);
      buses[bus] = b;
    });
    this.buses = buses;
    this.wheelAbs = this.wheelOrder.map((w) => (this.byName.get(w) as MultiTurnServo).abs);
    for (const f of o.faults ?? []) this.inject(f);
  }

  // ---------- đọc trạng thái ----------

  /** Bus ảo theo tên. */
  bus(name: string): VirtualStsBus {
    const b = this.buses[name];
    if (!b) throw new RangeError(`không có bus ${name}`);
    return b;
  }

  /** Servo ảo theo tên như plugin (cả servo đang im lặng), đã cập nhật tới hiện tại. */
  servo(name: string): VirtualServo {
    const s = this.byName.get(name);
    if (!s) throw new RangeError(`không có servo ${name}`);
    this.mechanics(this.clock.now());
    return s;
  }

  /** Mô tả servo vật lý theo thứ tự plugin. */
  get servoSpecs(): readonly M1LiteSimServo[] {
    return this.specs;
  }

  /** Góc 12 khớp tay (độ quanh `zeros`, theo servo A), sau khi cập nhật cơ khí. */
  joints(): Record<string, number> {
    this.mechanics(this.clock.now());
    const out: Record<string, number> = {};
    for (const j of M1_LITE_SIM_ARM_JOINTS) {
      const s = this.spec(j);
      out[j] = this.rawToJoint(s, this.byName.get(j)!.actualPosition);
    }
    return out;
  }

  /** Tư thế đế hiện tại. */
  basePose(): M1LiteBasePose {
    this.mechanics(this.clock.now());
    return { ...this.pose };
  }

  /** Đặt tư thế đế (đặt robot ở chỗ khác). */
  setBasePose(p: M1LiteBasePose): void {
    this.mechanics(this.clock.now());
    this.pose = { ...p };
  }

  /** Vận tốc thân thực tế (theo vận tốc ba bánh hiện tại). */
  bodyVelocity(): M1LiteBodyVelocity {
    this.mechanics(this.clock.now());
    if (this.wheelOrder.length === 0) return { x: 0, y: 0, theta: 0 };
    return this.omni.wheelRawToBody(
      this.wheelOrder.map((w) => (this.byName.get(w) as MultiTurnServo).shaftVelocity) as [
        number,
        number,
        number,
      ],
    );
  }

  /** Có đế và lift (`false`: trạm bàn). */
  get mobile(): boolean {
    return this.layout.lift !== null;
  }

  /** Độ cao lift thật (mm); trạm bàn: `NaN`. */
  liftHeightMm(): number {
    if (!this.mobile) return Number.NaN;
    this.mechanics(this.clock.now());
    const lift = this.byName.get(M1_LITE_SIM_LIFT) as MultiTurnServo;
    const lp = this.liftParams;
    return ((lift.abs - this.liftZeroAbs) * lp.direction * lp.leadMmPerRev) / REV;
  }

  /** Đặt độ cao lift (người nâng, test). */
  setLiftHeightMm(mm: number): void {
    if (!this.mobile) throw new RangeError('trạm bàn không có lift');
    this.mechanics(this.clock.now());
    (this.byName.get(M1_LITE_SIM_LIFT) as MultiTurnServo).setActual(this.liftAbsOf(mm));
  }

  /** Công tắc dưới đang ấn. */
  homeSwitchPressed(): boolean {
    if (!this.mobile) return false;
    return this.liftHeightMm() <= this.liftParams.switchHeightMm;
  }

  /** Hàm đọc công tắc dưới, đưa thẳng vào `homeSwitch` của tuỳ chọn lift của plugin. */
  readonly homeSwitch = (): Promise<boolean> => Promise.resolve(this.homeSwitchPressed());

  /**
   * Calibration "đúng" theo quy trình LeRobot khi tay ở góc 0 lúc đặt gốc và quét đủ biên cơ khí: servo tay
   * `homing_offset = zero − 2047`, biên theo `M1_LITE_SIM_JOINT_STOPS_DEG` (servo B theo dấu), `wrist_roll` 0–4095;
   * bánh offset 0, 0–4095; không có lift.
   */
  calibration(): LeRobotCalibration {
    const out: Record<string, LeRobotCalibration[string]> = {};
    for (const s of this.specs) {
      if (s.role === 'lift') continue;
      if (s.role === 'wheel') {
        out[s.name] = { id: s.id, drive_mode: 0, homing_offset: 0, range_min: 0, range_max: 4095 };
        continue;
      }
      const off = this.zeros[s.name]! - 2047;
      const st = this.stopsOf(s);
      out[s.name] = {
        id: s.id,
        drive_mode: 0,
        homing_offset: off,
        range_min: st ? st.lo - off : 0,
        range_max: st ? st.hi - off : 4095,
      };
    }
    return out;
  }

  // ---------- người cầm ----------

  /** Đặt góc khớp tay (độ; khớp vắng giữ nguyên), chỉ khớp mà mọi servo đang tắt torque; trả khớp đã đặt. */
  setJoints(q: Readonly<Record<string, number>>, force = false): string[] {
    const t = this.clock.now();
    this.mechanics(t);
    const done: string[] = [];
    for (const [j, v] of Object.entries(q)) {
      if (!M1_LITE_SIM_ARM_JOINTS.includes(j)) throw new RangeError(`không có khớp ${j}`);
      if (!Number.isFinite(v)) throw new RangeError(`góc ${j} không hữu hạn`);
      const servos = this.specs.filter((s) => s.joint === j);
      if (!force && servos.some((s) => this.byName.get(s.name)!.getRaw('Torque_Enable') !== 0))
        continue;
      for (const s of servos) this.byName.get(s.name)!.setActual(this.jointToRaw(s, v), t);
      done.push(j);
    }
    return done;
  }

  /** Chạy một chuyển động người cầm (dừng chuyển động đang chạy). */
  play(m: M1LiteSimMotion): void {
    this.motion = m;
    this.motionStart = this.clock.now();
  }

  /** Chuyển động đang chạy và đã xong chưa. */
  get currentMotion(): { readonly motion: M1LiteSimMotion; readonly done: boolean } {
    const m = this.motion;
    const done = m.kind === 'hold' || this.clock.now() - this.motionStart >= (m.ms ?? 4000);
    return { motion: m, done };
  }

  // ---------- lỗi giả ----------

  /** Lỗi giả đang bật. */
  get activeFaults(): readonly M1LiteSimFault[] {
    return this.faultsOn.filter((f) => f.active).map((f) => f.fault);
  }

  /** Bật một lỗi giả. */
  inject(fault: M1LiteSimFault): M1LiteFaultHandle {
    this.validate(fault);
    this.mechanics(this.clock.now());
    const rec: ActiveFault = {
      fault,
      active: true,
      left: fault.kind === 'lift_read_drop' ? (fault.count ?? Infinity) : 0,
    };
    this.faultsOn.push(rec);
    if (fault.kind === 'power_loss') {
      // mất nguồn: servo thôi giữ lực, SRAM mất
      for (const s of this.powerTargets(fault)) s.powerCycle();
    }
    this.applyFaults();
    return {
      fault,
      get active() {
        return rec.active;
      },
      clear: () => this.clearOne(rec),
    };
  }

  /** Tắt mọi lỗi giả. */
  clearFaults(): void {
    for (const f of [...this.faultsOn]) this.clearOne(f);
  }

  // ---------- bên trong ----------

  private spec(name: string): M1LiteSimServo {
    const s = this.specs.find((x) => x.name === name);
    if (!s) throw new RangeError(`không có servo ${name}`);
    return s;
  }

  private jointToRaw(s: M1LiteSimServo, deg: number): number {
    return this.zeros[s.name]! + s.sign * deg * STEPS_PER_DEG;
  }

  private rawToJoint(s: M1LiteSimServo, raw: number): number {
    return (s.sign * (raw - this.zeros[s.name]!)) / STEPS_PER_DEG;
  }

  /** Chặn cơ khí (bước nguyên) của servo tay; `null` khi quay đủ vòng. */
  private stopsOf(s: M1LiteSimServo): { lo: number; hi: number } | null {
    if (s.joint === null) return null;
    const short = s.joint.replace(/^arm_(left|right)_/, '');
    const st = M1_LITE_SIM_JOINT_STOPS_DEG[short];
    if (!st) return null;
    const a = Math.round(this.jointToRaw(s, st.lo));
    const b = Math.round(this.jointToRaw(s, st.hi));
    return { lo: Math.max(0, Math.min(a, b)), hi: Math.min(4095, Math.max(a, b)) };
  }

  private liftAbsOf(mm: number): number {
    const lp = this.liftParams;
    return this.liftZeroAbs + (lp.direction * mm * REV) / lp.leadMmPerRev;
  }

  private validate(f: M1LiteSimFault): void {
    if (
      !this.mobile &&
      (f.kind === 'wheel_stall' || f.kind === 'lift_stall' || f.kind === 'lift_read_drop')
    ) {
      throw new RangeError(`trạm bàn không có bánh, lift: không đặt được lỗi ${f.kind}`);
    }
    switch (f.kind) {
      case 'wheel_stall':
        if (!(M1_LITE_SIM_WHEELS as readonly string[]).includes(f.wheel))
          throw new RangeError(`${f.wheel} không phải bánh`);
        return;
      case 'lift_read_drop':
        if (f.count !== undefined && !(Number.isInteger(f.count) && f.count > 0))
          throw new RangeError('count phải là số nguyên dương');
        return;
      case 'power_loss':
        if ('bus' in f) this.bus(f.bus);
        else this.spec(f.servo);
        return;
      default:
        return;
    }
  }

  private powerTargets(f: Extract<M1LiteSimFault, { kind: 'power_loss' }>): VirtualServo[] {
    if ('bus' in f) return this.allByBus.get(f.bus)!;
    return [this.byName.get(f.servo)!];
  }

  private clearOne(rec: ActiveFault): void {
    if (!rec.active && !this.faultsOn.includes(rec)) return;
    this.mechanics(this.clock.now());
    rec.active = false;
    const i = this.faultsOn.indexOf(rec);
    if (i >= 0) this.faultsOn.splice(i, 1);
    const f = rec.fault;
    if (f.kind === 'power_loss') {
      // có nguồn lại: EEPROM nạp từ bản lưu, SRAM mặc định (torque tắt), trừ servo còn mất nguồn vì lỗi khác
      const still = new Set(this.unpowered());
      for (const s of this.powerTargets(f)) if (!still.has(s)) s.powerCycle();
    }
    this.applyFaults();
  }

  /** Servo đang mất nguồn. */
  private unpowered(): VirtualServo[] {
    const out: VirtualServo[] = [];
    for (const f of this.faultsOn) {
      if (f.active && f.fault.kind === 'power_loss') out.push(...this.powerTargets(f.fault));
    }
    return out;
  }

  /** Đặt lại tình trạng do lỗi giả (kẹt, servo vắng mặt trên bus). */
  private applyFaults(): void {
    const stalled = new Set<string>();
    for (const f of this.faultsOn) {
      if (!f.active) continue;
      if (f.fault.kind === 'wheel_stall') stalled.add(f.fault.wheel);
      if (f.fault.kind === 'lift_stall') stalled.add(M1_LITE_SIM_LIFT);
    }
    for (const s of this.specs) {
      if (s.role !== 'wheel' && s.role !== 'lift') continue;
      const v = this.byName.get(s.name)!;
      v.stalled = stalled.has(s.name);
      v.refresh();
    }
    const absent = new Set<VirtualServo>(this.unpowered());
    for (const n of this.skipping) absent.add(this.byName.get(n)!);
    for (const [bus, all] of this.allByBus) {
      const want = all.filter((s) => !absent.has(s));
      const arr = this.buses[bus]!.servos;
      if (arr.length !== want.length || arr.some((s, i) => s !== want[i]))
        arr.splice(0, arr.length, ...want);
    }
  }

  private restoreSkipped(): void {
    if (this.skipping.size === 0) return;
    this.skipping.clear();
    this.applyFaults();
  }

  private beforeRequest(bus: string, req: VbusRequest): void {
    this.skipping.clear();
    this.mechanics(req.atMs);
    if (this.layout.lift !== null && bus === this.layout.lift.bus && this.readsLiftPosition(req)) {
      for (const f of this.faultsOn) {
        if (!f.active || f.fault.kind !== 'lift_read_drop') continue;
        this.skipping.add(M1_LITE_SIM_LIFT);
        if (--f.left <= 0) f.active = false;
      }
      for (let i = this.faultsOn.length - 1; i >= 0; i--)
        if (!this.faultsOn[i]!.active) this.faultsOn.splice(i, 1);
    }
    this.applyFaults();
    this.onRequest?.(bus, req);
  }

  /** Gói đọc chạm `Present_Position` của lift. */
  private readsLiftPosition(req: VbusRequest): boolean {
    const id = this.layout.lift?.id ?? -1;
    const p = req.params;
    const covers = (addr: number, len: number) => addr <= POS + 1 && addr + len > POS;
    if (req.instruction === INST.READ)
      return req.id === id && p.length === 2 && covers(p[0]!, p[1]!);
    if (req.instruction === INST.SYNC_READ)
      return p.length >= 2 && covers(p[0]!, p[1]!) && Array.from(p.subarray(2)).includes(id);
    return false;
  }

  /**
   * Tính lại cơ khí tới `t`: người cầm, bánh (bước 2 ms, tư thế đế theo quãng quay thật của từng bánh), mọi servo
   * khác, cặp ghép đôi.
   */
  private mechanics(t: number): void {
    if (t > this.tMech) {
      const wheels = this.wheelOrder.map((w) => this.byName.get(w) as MultiTurnServo);
      const idle = wheels.every((w) => !moving(w));
      let tk = this.tMech;
      while (tk < t) {
        const next = idle ? t : Math.min(t, tk + BASE_STEP_MS);
        const dt = next - tk;
        // quãng quay thật của từng bánh từ lần tích phân trước (kể cả khi bánh đã được cập nhật từ ngoài)
        const raw = wheels.map((w, i) => {
          w.update(next);
          const d = w.abs - this.wheelAbs[i]!;
          this.wheelAbs[i] = w.abs;
          return (d * 1000) / dt;
        }) as [number, number, number];
        if (raw.some((r) => r !== 0)) {
          this.pose = integratePose(this.pose, this.omni.wheelRawToBody(raw), dt / 1000);
        }
        tk = next;
      }
      this.tMech = t;
    }
    this.applyHand(t);
    for (const all of this.allByBus.values()) for (const s of all) s.update(t);
    this.couplePairs(t);
  }

  /** Cặp ghép đôi nối cứng: một servo giữ lực thì servo kia theo; cả hai giữ thì khớp lấy trung bình. */
  private couplePairs(t: number): void {
    for (const b of this.specs) {
      if (b.role !== 'pair_b') continue;
      const a = this.spec(b.joint!);
      const va = this.byName.get(a.name)!;
      const vb = this.byName.get(b.name)!;
      const qa = this.rawToJoint(a, va.actualPosition);
      const qb = this.rawToJoint(b, vb.actualPosition);
      const da = drives(va);
      const db = drives(vb);
      let q: number;
      if (da && db) q = (qa + qb) / 2;
      else if (da) q = qa;
      else if (db) q = qb;
      else continue;
      if (Math.abs(qa - q) > 1e-9) va.setActual(this.jointToRaw(a, q), t);
      if (Math.abs(qb - q) > 1e-9) vb.setActual(this.jointToRaw(b, q), t);
    }
  }

  private applyHand(t: number): void {
    const m = this.motion;
    if (m.kind === 'hold') return;
    const ms = m.ms ?? 4000;
    const u = Math.min(1, (t - this.motionStart) / ms);
    if (u < 0) return;
    const q: Record<string, number> = {};
    for (const j of M1_LITE_SIM_ARM_JOINTS) {
      const short = j.replace(/^arm_(left|right)_/, '');
      const st = M1_LITE_SIM_JOINT_STOPS_DEG[short];
      if (!st) continue;
      const c = (st.lo + st.hi) / 2;
      q[j] =
        u < 0.25
          ? c + (st.lo - c) * (u / 0.25)
          : u < 0.75
            ? st.lo + (st.hi - st.lo) * ((u - 0.25) / 0.5)
            : st.hi + (c - st.hi) * ((u - 0.75) / 0.25);
    }
    // chỉ khớp tắt torque; servo vắng mặt (mất nguồn) vẫn đẩy được bằng tay
    for (const [j, v] of Object.entries(q)) {
      const servos = this.specs.filter((s) => s.joint === j);
      if (servos.some((s) => this.byName.get(s.name)!.getRaw('Torque_Enable') !== 0)) continue;
      for (const s of servos) this.byName.get(s.name)!.setActual(this.jointToRaw(s, v));
    }
    if (u >= 1) this.motion = { kind: 'hold' };
  }
}

/** Servo đang giữ lực (bật torque, không kẹt). */
function drives(s: VirtualServo): boolean {
  return s.getRaw('Torque_Enable') !== 0 && !s.stalled;
}

/** Bánh còn có thể quay trong quãng tới (đang quay, hay có lệnh). */
function moving(w: MultiTurnServo): boolean {
  if (w.shaftVelocity !== 0) return true;
  if (w.getRaw('Torque_Enable') === 0 || w.stalled) return false;
  if (w.getRaw('Operating_Mode') === 1) return w.get('Goal_Velocity') !== 0;
  return w.getRaw('Moving') !== 0 || w.get('Goal_Position') !== w.get('Present_Position');
}
