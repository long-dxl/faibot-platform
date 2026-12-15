// SPDX-License-Identifier: Apache-2.0
// VirtualM1: Faibot M1 v0.5 ảo (P-L, tay AM-ARM200 6+1) trên ba `VirtualStsBus` như robot (`spec.SERVO_BUS`):
// `left` (BUS_L: tay trái ID 1–6, yaw 21), `right` (BUS_R: tay phải ID 7–12, yaw 22), `base` (BUS_B: bánh xe 13–15,
// lift 16); hoặc một bus `main` gộp cả 18 ID (`buses: 'bench'`, như bàn thử một cổng của SDK). Mỗi bus là một
// `SerialPeer` (C1): bọc bằng `FakeSerialTransport` rồi đưa cho plugin `faibot_m1` như cổng USB thật.
// Bản ghép đôi P-A (lịch sử, `paired`) thêm servo B ID 17–20 cho vai, khuỷu (nằm trên bus tay của nó).
//
// Mô hình cơ khí: mỗi servo là động học bậc 1 của `VirtualServo`. Hai servo của cặp ghép đôi P-A (vai, khuỷu) gắn vào
// cùng một góc khớp, servo B lắp đối xứng (quay ngược chiều). Trước mỗi gói lệnh, góc khớp của cặp được tính lại:
// hai servo cùng giữ lực thì lấy trung bình (hai servo kéo nhau), một servo giữ lực thì theo servo đó, không servo
// nào giữ lực thì giữ nguyên; rồi đặt lại vị trí cơ học của cả hai. Servo của cặp báo Present_Load theo sai số
// goal − vị trí (bão hoà), và trục xoắn đàn hồi khi hai servo kéo ngược nhau: goal servo B sai (sai dấu, quên đảo)
// lộ ra thành chênh tải và lệch vị trí, không bị bus ảo che (xem `mechanics`). Lift: xem `lift.ts`. Bánh xe chạy
// `Operating_Mode` 1 (MODE_WHEEL), không có mô hình lái đế.
//
// Lỗi giả (bật tắt được, `inject` trả bộ điều khiển có `clear`): năm lỗi của PLAN §3.15 mục E (lệch cặp dần, một
// servo im lặng, servo báo quá tải, bánh xe đang bật torque lúc kết nối, tay ngoài giới hạn mềm lúc bật torque)
// và một lỗi thêm cho đường bật torque của HAL (servo bỏ lỡ một SYNC_WRITE). Lỗi trên đường truyền (mất gói, sai
// checksum...) đi qua `bus.faults` của `VirtualStsBus`.
import { ManualClock, type Clock } from '../clock.ts';
import { VirtualStsBus, type VbusRequest, type VirtualStsBusOptions } from '../vbus/bus.ts';
import { INST } from '../vbus/protocol.ts';
import type { VirtualServo } from '../vbus/servo.ts';
import { M1LiftServo } from './lift.ts';
import {
  M1_SIM_WHEELS,
  M1_STEPS_PER_REV,
  m1JointToSteps,
  m1SimPairs,
  m1SimServo,
  m1SimServos,
  m1StepsToJoint,
  STS3095_MODEL_NUMBER_SIM,
  STS3215_MODEL_NUMBER,
  type M1SimServo,
} from './servos.ts';
import { M1_TREE_JOINTS, M1_TREE_POSES } from './tree.gen.ts';

const DEG = Math.PI / 180;
const STEPS_PER_DEG = M1_STEPS_PER_REV / 360;
const OVERLOAD_BIT = 32;

/** Lỗi giả của M1 ảo. */
export type M1Fault =
  /** Servo B của cặp trượt dần so với servo chính (`degPerS`, dừng ở `maxDeg` nếu có): lệch cặp tăng theo thời gian. */
  | {
      readonly kind: 'pair_drift';
      readonly joint: string;
      readonly degPerS: number;
      readonly maxDeg?: number;
    }
  /** Servo không trả lời và không nhận lệnh nào (kể cả quảng bá), vẫn gắn cơ khí vào khớp. */
  | { readonly kind: 'silent'; readonly servo: string }
  /** Servo báo quá tải: bit OVERLOAD (32) trong byte lỗi (tắt được bằng `errorBit: false`), Present_Load ‰. */
  | {
      readonly kind: 'overload';
      readonly servo: string;
      readonly loadPermille?: number;
      readonly errorBit?: boolean;
    }
  /** Bánh xe đang bật torque (mặc định cả ba), như đế vừa chạy SDK khác trước khi Studio kết nối. */
  | { readonly kind: 'wheel_torque_on'; readonly wheels?: readonly string[] }
  /** Đặt khớp ra ngoài giới hạn mềm của `tree.gen.ts` (`value` theo rad, %, m; mặc định biên dưới − 10°). */
  | { readonly kind: 'outside_soft_limits'; readonly joint: string; readonly value?: number }
  /** Servo bỏ lỡ `count` gói SYNC_WRITE tiếp theo (mặc định 1), chỉ tính gói ghi `address` nếu có: ghi hỏng giữa chừng. */
  | {
      readonly kind: 'sync_write_skip';
      readonly servo: string;
      readonly address?: number;
      readonly count?: number;
    };

/** Bộ điều khiển một lỗi giả đang bật. */
export interface M1FaultHandle {
  readonly fault: M1Fault;
  /** `false` sau `clear` (hoặc khi `sync_write_skip` đã dùng hết lượt). */
  readonly active: boolean;
  /** Tắt lỗi: servo trả lời lại, bỏ bit lỗi và tải, lệch cặp về 0, bánh xe tắt torque, khớp về trong giới hạn. */
  clear(): void;
}

/** Một gói ghi đã tới một servo. */
export interface M1WriteRecord {
  readonly atMs: number;
  readonly instruction: number;
  readonly address: number;
  readonly data: readonly number[];
}

/** Tên tư thế của `tree.gen.ts` (`home`, `ready`, `straight`, `reach`, `rest`); tên lạ thì `RangeError`. */
export type M1PoseName = string;

/** Tuỳ chọn tạo M1 ảo. */
export interface VirtualM1Options {
  /** Đồng hồ; mặc định đồng hồ giả. */
  readonly clock?: Clock;
  /** Bản ghép đôi P-A (lịch sử): thêm servo B ID 17–20 cho vai, khuỷu. Mặc định `false` (P-L). */
  readonly paired?: boolean;
  /** Cách nối bus: `split` (mặc định) ba bus `left`, `right`, `base`; `bench` một bus `main`. */
  readonly buses?: 'split' | 'bench';
  /** Seed cho RNG của bus (lỗi giả theo xác suất, chia đoạn). Mặc định 1. */
  readonly seed?: number;
  /** Tư thế đầu: tên tư thế của `tree.gen.ts` hoặc giá trị theo khớp (rad, %, m). Mặc định `'home'`. */
  readonly pose?: M1PoseName | Readonly<Record<string, number>>;
  /**
   * Độ lệch lắp ráp: raw ứng với góc 0 theo tên servo khớp quay (kể cả servo B). Mặc định 2048 (đúng
   * `default_calibration` của SDK).
   */
  readonly zeros?: Readonly<Record<string, number>>;
  /** Chặn cơ khí ngoài giới hạn mềm (độ) của khớp quay; mặc định 20. */
  readonly stopMarginDeg?: number;
  /**
   * Độ đàn hồi của cặp ghép đôi (độ): encoder mỗi servo lệch khỏi khớp tới chừng này khi tải bão hoà. Mặc định 2
   * (hai goal kéo ngược nhau thì lệch đọc được tới 4°, quá ngưỡng 3° của SDK) [ước lượng, chưa đo].
   */
  readonly pairComplianceDeg?: number;
  /** Sai số goal − vị trí (độ) làm tải servo của cặp bão hoà 1000 ‰. Mặc định 10 [ước lượng, chưa đo]. */
  readonly pairLoadSaturationDeg?: number;
  /** Lỗi giả bật ngay lúc tạo. */
  readonly faults?: readonly M1Fault[];
  /** Tuỳ chọn chuyển cho bus ảo (lỗi trên đường truyền, chia đoạn, động học, `timing`...). `wireLimit` mặc định 4096. */
  readonly bus?: Omit<VirtualStsBusOptions, 'ids' | 'clock' | 'servo' | 'onRequest'>;
  /** Gọi với mỗi gói lệnh (bus nhận gói), sau khi M1 ảo cập nhật cơ khí và lỗi giả. */
  readonly onRequest?: (req: VbusRequest, bus: VirtualStsBus) => void;
}

/** Bus ảo có móc sau mỗi lần host ghi (trả lại servo vừa bỏ lỡ SYNC_WRITE). */
class M1StsBus extends VirtualStsBus {
  private readonly after: () => void;
  constructor(o: VirtualStsBusOptions, after: () => void) {
    super(o);
    this.after = after;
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
  readonly fault: M1Fault;
  active: boolean;
  /** `pair_drift`: thời điểm bật; `sync_write_skip`: lượt còn lại. */
  n: number;
}

/** Faibot M1 ảo. */
export class VirtualM1 {
  readonly clock: Clock;
  /** Bus ảo theo tên (`left`, `right`, `base`; chế độ bàn thử: `main`). */
  readonly buses: Readonly<Record<string, VirtualStsBus>>;
  /** Tên bus theo thứ tự. */
  readonly busNames: readonly string[];
  /** Bảng servo theo cách lắp (P-L 18, P-A 22). */
  readonly servoTable: readonly M1SimServo[];
  /** Khớp ghép đôi -> servo B (P-L: rỗng). */
  readonly pairs: Readonly<Record<string, string>>;
  /** Tên bus của từng servo. */
  private readonly busName = new Map<string, string>();
  /** Độ lệch lắp ráp theo tên servo khớp quay. */
  readonly zeros: Readonly<Record<string, number>>;
  private readonly all: readonly VirtualServo[];
  private readonly byName = new Map<string, VirtualServo>();
  private readonly faultsOn: ActiveFault[] = [];
  /** Servo tạm rút khỏi bus cho đúng một gói SYNC_WRITE. */
  private readonly skipping = new Set<string>();
  private readonly writes = new Map<string, M1WriteRecord[]>();
  private readonly onRequest: VirtualM1Options['onRequest'];
  /** Độ lệch đàn hồi hiện tại (rad, khung khớp) của từng servo cặp ghép đôi. */
  private readonly defl = new Map<string, number>();
  private readonly complianceRad: number;
  private readonly loadSatRad: number;

  constructor(o: VirtualM1Options = {}) {
    this.clock = o.clock ?? new ManualClock();
    this.onRequest = o.onRequest;
    this.complianceRad = (o.pairComplianceDeg ?? 2) * DEG;
    this.loadSatRad = Math.max(1e-6, (o.pairLoadSaturationDeg ?? 10) * DEG);
    this.servoTable = m1SimServos(o.paired === true);
    this.pairs = m1SimPairs(o.paired === true);
    const bench = o.buses === 'bench';
    for (const s of this.servoTable) this.busName.set(s.name, bench ? 'main' : s.bus);
    const zeros: Record<string, number> = {};
    for (const s of this.servoTable) {
      if (s.role === 'wheel' || isGripper(s) || s.joint === 'lift') continue;
      zeros[s.name] = o.zeros?.[s.name] ?? 2048;
    }
    for (const k of Object.keys(o.zeros ?? {}))
      if (!(k in zeros)) throw new RangeError(`không có servo khớp quay ${k}`);
    this.zeros = zeros;
    const pose = resolvePose(o.pose ?? 'home');
    const margin = (o.stopMarginDeg ?? 20) * DEG;
    const byId = new Map(this.servoTable.map((s) => [s.id, s]));
    this.busNames = bench ? ['main'] : ['left', 'right', 'base'];
    const buses: Record<string, VirtualStsBus> = {};
    for (const name of this.busNames) {
      const bus: VirtualStsBus = new M1StsBus(
        {
          wireLimit: 4096,
          ...(o.seed !== undefined ? { seed: o.seed } : {}),
          ...o.bus,
          ids: this.servoTable.filter((s) => this.busName.get(s.name) === name).map((s) => s.id),
          clock: this.clock,
          servo: (id) => {
            const s = byId.get(id)!;
            if (s.role === 'wheel' || s.joint === 'lift') return { actual: 2048 };
            return {
              actual: m1JointToSteps(s, pose[s.joint!]!, zeros[s.name]),
              stops: stopsOf(s, zeros[s.name], margin),
            };
          },
          onRequest: (req) => this.beforeRequest(req, name),
        },
        () => this.restoreSkipped(),
      );
      buses[name] = bus;
    }
    this.buses = buses;
    // thay servo 16 bằng servo lift (số có dấu 15 bit)
    const liftBus = this.busOf('lift').servos;
    const li = liftBus.findIndex((x) => x.id === 16);
    const lift = new M1LiftServo({
      ...o.bus?.dynamics,
      id: 16,
      raw: m1JointToSteps(m1SimServo('lift'), pose['lift']!),
    });
    lift.update(this.clock.now());
    liftBus[li] = lift;
    const servos = this.busNames.flatMap((n) => this.buses[n]!.servos);
    for (const s of this.servoTable) {
      const v = servos.find((x) => x.id === s.id)!;
      v.setRaw(
        'Model_Number',
        s.model === 'sts3095' ? STS3095_MODEL_NUMBER_SIM : STS3215_MODEL_NUMBER,
      );
      if (s.role === 'wheel') v.setRaw('Operating_Mode', 1);
      v.flash.set(v.mem.subarray(0, v.flash.length));
      this.byName.set(s.name, v);
      this.writes.set(s.name, []);
    }
    this.all = [...servos].sort((a, b) => a.id - b.id);
    for (const f of o.faults ?? []) this.inject(f);
  }

  /** Bus ảo theo tên; tên lạ thì `RangeError`. */
  bus(name: string): VirtualStsBus {
    const b = this.buses[name];
    if (!b) throw new RangeError(`không có bus ${name}`);
    return b;
  }

  /** Bus ảo chứa servo (tên SDK). */
  busOf(servo: string): VirtualStsBus {
    const n = this.busName.get(servo);
    if (n === undefined) throw new RangeError(`không có servo ${servo}`);
    return this.buses[n]!;
  }

  /** Rút cáp mọi bus (cổng mất như rút USB). */
  unplug(): void {
    for (const n of this.busNames) this.buses[n]!.unplug();
  }

  /** Cắm lại mọi bus. */
  replug(): void {
    for (const n of this.busNames) this.buses[n]!.replug();
  }

  /** Servo ảo theo tên SDK (cả servo đang im lặng). */
  servo(name: string): VirtualServo {
    const s = this.byName.get(name);
    if (!s) throw new RangeError(`không có servo ${name}`);
    s.update(this.clock.now());
    return s;
  }

  /** Mọi servo theo ID. */
  servos(): VirtualServo[] {
    const t = this.clock.now();
    for (const s of this.all) s.update(t);
    return [...this.all];
  }

  /**
   * Giá trị cơ học của 15 khớp (rad, %, m; khoá theo tên `tree.gen.ts`), sau khi tính lại cặp ghép đôi tới
   * hiện tại. Khớp ghép đôi lấy theo servo chính. Dùng cho twin và để test so với số HAL đọc qua bus.
   */
  joints(): Record<string, number> {
    this.mechanics(this.clock.now());
    const out: Record<string, number> = {};
    for (const j of M1_TREE_JOINTS) {
      const s = m1SimServo(j.name);
      out[j.name] = m1StepsToJoint(s, this.byName.get(s.name)!.actualPosition, this.zeros[s.name]);
    }
    return out;
  }

  /**
   * Người cầm đặt tay tới tư thế (tên tư thế hoặc giá trị theo khớp; khớp vắng giữ nguyên). Servo ghép đôi đặt cả
   * hai; vẫn trong chặn cơ khí. Lift đặt được ở đây (mô phỏng xe nâng đã ở sẵn độ cao đó).
   */
  setPose(pose: M1PoseName | Readonly<Record<string, number>>): void {
    const q = typeof pose === 'string' ? resolvePose(pose) : pose;
    const t = this.clock.now();
    for (const [j, v] of Object.entries(q)) {
      if (!M1_TREE_JOINTS.some((x) => x.name === j)) throw new RangeError(`không có khớp ${j}`);
      for (const s of this.servoTable.filter((x) => x.joint === j)) {
        const extra = s.role === 'pair_b' ? this.driftSteps(j, t) : 0;
        this.byName.get(s.name)!.setActual(m1JointToSteps(s, v, this.zeros[s.name]) + extra, t);
        this.defl.delete(s.name);
      }
    }
  }

  /** Gói ghi (WRITE, REG_WRITE, SYNC_WRITE, kể cả quảng bá) đã tới servo này, theo thứ tự. */
  writesTo(name: string): readonly M1WriteRecord[] {
    const w = this.writes.get(name);
    if (!w) throw new RangeError(`không có servo ${name}`);
    return w;
  }

  /** Lỗi giả đang bật. */
  get activeFaults(): readonly M1Fault[] {
    return this.faultsOn.filter((f) => f.active).map((f) => f.fault);
  }

  /** Bật một lỗi giả. */
  inject(fault: M1Fault): M1FaultHandle {
    validate(fault, this.pairs);
    if ('servo' in fault && !this.byName.has(fault.servo))
      throw new RangeError(`không có servo ${fault.servo}`);
    const t = this.clock.now();
    this.mechanics(t);
    const rec: ActiveFault = { fault, active: true, n: 0 };
    switch (fault.kind) {
      case 'pair_drift':
        rec.n = t;
        break;
      case 'sync_write_skip':
        rec.n = fault.count ?? 1;
        break;
      case 'wheel_torque_on':
        for (const w of fault.wheels ?? M1_SIM_WHEELS) this.servo(w).setRaw('Torque_Enable', 1);
        break;
      case 'outside_soft_limits': {
        const lim = limitOf(fault.joint);
        this.setPose({ [fault.joint]: fault.value ?? lim[0] - softMarginOutside(fault.joint) });
        break;
      }
      default:
        break;
    }
    this.faultsOn.push(rec);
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

  private clearOne(rec: ActiveFault): void {
    if (!rec.active) return;
    const before = this.joints();
    rec.active = false;
    const f = rec.fault;
    switch (f.kind) {
      case 'overload': {
        const s = this.byName.get(f.servo)!;
        if (
          !this.faultsOn.some(
            (x) => x.active && x.fault.kind === 'overload' && x.fault.servo === f.servo,
          )
        ) {
          s.statusBits &= ~OVERLOAD_BIT;
          s.set('Present_Load', 0);
        }
        break;
      }
      case 'wheel_torque_on':
        for (const w of f.wheels ?? M1_SIM_WHEELS) this.servo(w).setRaw('Torque_Enable', 0);
        break;
      case 'outside_soft_limits': {
        const [lo, hi] = limitOf(f.joint);
        this.setPose({ [f.joint]: Math.min(hi, Math.max(lo, before[f.joint]!)) });
        break;
      }
      case 'pair_drift':
        // trượt sửa xong: servo B về đúng góc khớp của servo chính
        this.setPose({ [f.joint]: before[f.joint]! });
        break;
      default:
        break;
    }
    const i = this.faultsOn.indexOf(rec);
    if (i >= 0) this.faultsOn.splice(i, 1);
    this.applyFaults();
  }

  /** Độ trượt (bước) của servo B của `joint` tại `t`. */
  private driftSteps(joint: string, t: number): number {
    let deg = 0;
    for (const f of this.faultsOn) {
      if (!f.active || f.fault.kind !== 'pair_drift' || f.fault.joint !== joint) continue;
      let d = (f.fault.degPerS * (t - f.n)) / 1000;
      if (f.fault.maxDeg !== undefined) d = Math.sign(d) * Math.min(Math.abs(d), f.fault.maxDeg);
      deg += d;
    }
    return deg * STEPS_PER_DEG;
  }

  /**
   * Tính lại cơ khí của các cặp ghép đôi tới `t`. Mô hình cặp nối cứng có độ đàn hồi nhỏ:
   * - Góc khớp `q`: mỗi servo giữ lực tự tiến về goal của nó (động học bậc 1), khớp lấy trung bình các servo
   *   đang giữ lực (hai goal kéo ngược nhau thì khớp dừng giữa); không servo nào giữ lực thì khớp đứng yên.
   * - Tải: servo giữ lực có Present_Load (‰) tỉ lệ với sai số goal − vị trí theo encoder của chính nó, bão hoà
   *   ±1000 ở `pairLoadSaturationDeg`; servo không giữ lực tải 0.
   * - Đàn hồi: encoder mỗi servo lệch khỏi khớp `(tải − tải trung bình của cặp)/1000 · pairComplianceDeg`: chỉ
   *   phần hai servo kéo ngược nhau làm xoắn. Hai goal nhất quán thì tải hai servo bằng nhau, không lệch; goal sai
   *   (sai dấu, quên đảo) thì tải trái dấu, bão hoà, lệch vị trí tới 2 · `pairComplianceDeg`.
   * - Giới hạn mô hình: không có quán tính, ma sát, tải trọng lực; servo đơn (không ghép) luôn tải 0; độ đàn hồi
   *   và độ dốc tải là ước lượng, chưa đo trên M1 thật.
   */
  private mechanics(t: number): void {
    for (const s of this.all) s.update(t);
    for (const [joint, bName] of Object.entries(this.pairs)) {
      const pair = [
        { name: joint, v: this.byName.get(joint)!, spec: m1SimServo(joint), drift: 0 },
        {
          name: bName,
          v: this.byName.get(bName)!,
          spec: m1SimServo(bName),
          drift: this.driftSteps(joint, t),
        },
      ];
      const pos = pair.map(
        (x) =>
          m1StepsToJoint(x.spec, x.v.actualPosition - x.drift, this.zeros[x.name]) -
          (this.defl.get(x.name) ?? 0),
      );
      const driving = pair.map((x) => drives(x.v));
      const n = driving.filter(Boolean).length;
      const q = n === 0 ? pos[0]! : pos.reduce((acc, p, i) => acc + (driving[i] ? p : 0), 0) / n;
      const loads = pair.map((x, i) => {
        if (!driving[i]) return 0;
        const goal = m1StepsToJoint(x.spec, x.v.get('Goal_Position'), this.zeros[x.name]);
        // sai số theo encoder của chính servo (gồm trượt của servo B, đổi về khung khớp)
        const driftJ = m1StepsToJoint(x.spec, x.drift, 0) - m1StepsToJoint(x.spec, 0, 0);
        return Math.max(-1000, Math.min(1000, ((goal - (q + driftJ)) / this.loadSatRad) * 1000));
      });
      // chỉ phần hai servo kéo ngược nhau làm xoắn trục; cùng kéo một chiều thì khớp quay, không lệch
      const mean = n === 0 ? 0 : loads.reduce((a, l, i) => a + (driving[i] ? l : 0), 0) / n;
      pair.forEach((x, i) => {
        const load = loads[i]!;
        const d = driving[i] ? ((load - mean) / 1000) * this.complianceRad : 0;
        this.defl.set(x.name, d);
        x.v.setActual(m1JointToSteps(x.spec, q + d, this.zeros[x.name]) + x.drift, t);
        // Present_Load theo chiều quay của servo (servo B ngược chiều khớp)
        x.v.set('Present_Load', Math.round(x.spec.role === 'pair_b' ? -load : load));
      });
    }
    this.applyLoadFaults();
  }

  /** Lỗi `overload`: bit lỗi và tải đè lên tải của mô hình. */
  private applyLoadFaults(): void {
    for (const f of this.faultsOn) {
      if (!f.active || f.fault.kind !== 'overload') continue;
      const s = this.byName.get(f.fault.servo)!;
      if (f.fault.errorBit !== false) s.statusBits |= OVERLOAD_BIT;
      s.set('Present_Load', f.fault.loadPermille ?? 900);
    }
  }

  /** Đặt lại tình trạng do lỗi giả (bit, tải, servo vắng mặt trên bus). */
  private applyFaults(): void {
    const absent = new Set<string>(this.skipping);
    for (const f of this.faultsOn) {
      if (!f.active) continue;
      if (f.fault.kind === 'silent') absent.add(f.fault.servo);
    }
    this.applyLoadFaults();
    for (const bn of this.busNames) {
      const want = this.all.filter((s) => {
        const n = nameOf(s);
        return this.busName.get(n) === bn && !absent.has(n);
      });
      const arr = this.buses[bn]!.servos;
      if (arr.length !== want.length || arr.some((s, i) => s !== want[i])) {
        arr.splice(0, arr.length, ...want);
      }
    }
  }

  private restoreSkipped(): void {
    if (this.skipping.size === 0) return;
    this.skipping.clear();
    this.applyFaults();
  }

  private beforeRequest(req: VbusRequest, busName: string): void {
    this.skipping.clear();
    this.mechanics(req.atMs);
    if (req.instruction === INST.SYNC_WRITE && req.params.length >= 2) {
      const address = req.params[0]!;
      const len = req.params[1]!;
      for (const f of this.faultsOn) {
        if (!f.active || f.fault.kind !== 'sync_write_skip') continue;
        if (f.fault.address !== undefined && f.fault.address !== address) continue;
        const id = m1SimServo(f.fault.servo).id;
        if (!syncTargets(req.params, len).includes(id)) continue;
        this.skipping.add(f.fault.servo);
        if (--f.n <= 0) f.active = false;
      }
      for (let i = this.faultsOn.length - 1; i >= 0; i--)
        if (!this.faultsOn[i]!.active) this.faultsOn.splice(i, 1);
    }
    this.applyFaults();
    const bus = this.buses[busName]!;
    this.logWrites(req, bus);
    this.onRequest?.(req, bus);
  }

  private logWrites(req: VbusRequest, bus: VirtualStsBus): void {
    const present = new Set(bus.servos.map((s) => s.id));
    const add = (id: number, address: number, data: ArrayLike<number>) => {
      if (!present.has(id)) return;
      const s = this.servoTable.find((x) => x.id === id);
      if (!s) return;
      this.writes.get(s.name)!.push({
        atMs: req.atMs,
        instruction: req.instruction,
        address,
        data: [...Array.from(data)],
      });
    };
    const p = req.params;
    if (req.instruction === INST.WRITE || req.instruction === INST.REG_WRITE) {
      if (p.length < 2) return;
      const ids = req.id === 0xfe ? [...present] : [req.id];
      for (const id of ids) add(id, p[0]!, p.subarray(1));
    } else if (req.instruction === INST.SYNC_WRITE && req.id === 0xfe && p.length >= 2) {
      const len = p[1]!;
      for (let k = 2; k + len < p.length; k += len + 1) {
        add(p[k]!, p[0]!, p.subarray(k + 1, k + 1 + len));
      }
    }
  }
}

// ---------- hàm phụ ----------

function isGripper(s: M1SimServo): boolean {
  return s.joint?.endsWith('_gripper') ?? false;
}

function nameOf(v: VirtualServo): string {
  return m1SimServos(true).find((s) => s.id === v.id)?.name ?? '';
}

/** Servo đang giữ lực (bật torque, không kẹt). */
function drives(s: VirtualServo): boolean {
  return s.getRaw('Torque_Enable') !== 0 && !s.stalled;
}

function limitOf(joint: string): readonly [number, number] {
  const j = M1_TREE_JOINTS.find((x) => x.name === joint);
  if (!j) throw new RangeError(`không có khớp ${joint}`);
  return j.limitSoft;
}

/** Khoảng ra ngoài biên mặc định của lỗi `outside_soft_limits`: 10° khớp quay, 10 % kẹp, 0,02 m lift. */
function softMarginOutside(joint: string): number {
  if (joint === 'lift') return 0.02;
  if (joint.endsWith('_gripper')) return 10;
  return 10 * DEG;
}

/** Chặn cơ khí (bước) của một servo khớp quay hoặc kẹp, rộng hơn giới hạn mềm `margin`, trong [0, 4095]. */
function stopsOf(
  s: M1SimServo,
  zero: number | undefined,
  margin: number,
): { lo: number; hi: number } {
  const [lo, hi] = limitOf(s.joint!);
  const pad = isGripper(s) ? 20 : margin;
  const a = m1JointToSteps(s, lo - pad, zero);
  const b = m1JointToSteps(s, hi + pad, zero);
  return { lo: Math.max(0, Math.min(a, b)), hi: Math.min(4095, Math.max(a, b)) };
}

function resolvePose(p: M1PoseName | Readonly<Record<string, number>>): Record<string, number> {
  const base = M1_TREE_POSES['home']!;
  if (typeof p === 'string') {
    const named = M1_TREE_POSES[p];
    if (!named) throw new RangeError(`không có tư thế ${p}`);
    return { ...named };
  }
  for (const k of Object.keys(p))
    if (!M1_TREE_JOINTS.some((x) => x.name === k)) throw new RangeError(`không có khớp ${k}`);
  return { ...base, ...p };
}

function syncTargets(params: Uint8Array, len: number): number[] {
  const out: number[] = [];
  for (let k = 2; k + len < params.length; k += len + 1) out.push(params[k]!);
  return out;
}

function validate(f: M1Fault, pairs: Readonly<Record<string, string>>): void {
  switch (f.kind) {
    case 'pair_drift':
      if (!(f.joint in pairs)) throw new RangeError(`${f.joint} không phải khớp ghép đôi`);
      if (!Number.isFinite(f.degPerS)) throw new RangeError('degPerS phải là số hữu hạn');
      return;
    case 'silent':
    case 'overload':
    case 'sync_write_skip':
      m1SimServo(f.servo);
      return;
    case 'wheel_torque_on':
      for (const w of f.wheels ?? []) {
        if (m1SimServo(w).role !== 'wheel') throw new RangeError(`${w} không phải bánh xe`);
      }
      return;
    case 'outside_soft_limits':
      limitOf(f.joint);
      return;
  }
}
