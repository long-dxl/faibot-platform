// SPDX-License-Identifier: Apache-2.0
// Tay giả 7 khớp trên hai bus (WP-106): kiểm lớp HAL/ArmPlugin không gắn cứng với SO-101 (6 khớp, một bus).
// Bus `base` có 4 servo ID 1–4, bus `wrist` có 3 servo ID 1–3: ID trùng nhau giữa hai bus, nên HAL phải
// định tuyến theo bus chứ không theo ID. Mỗi bus là một `VirtualStsBus` riêng (một `SerialPeer`), chung đồng hồ.
// Không có mô hình động học: vị trí cơ học do test đặt (`setActual`), có chặn cơ khí để ghi biên độ có hạn.
import type { LeRobotCalibration } from '@faibotic/contracts';
import { ManualClock, type Clock } from '../clock.ts';
import { mulberry32 } from '../tabletop/scene.ts';
import { VirtualStsBus, type VbusRequest, type VirtualStsBusOptions } from '../vbus/bus.ts';
import type { VirtualServo } from '../vbus/servo.ts';

/** Tên hai bus của tay giả. */
export type Fake7Bus = 'base' | 'wrist';

/** Một khớp của tay giả: tên, bus, ID trên bus đó. */
export interface Fake7Joint {
  readonly name: string;
  readonly bus: Fake7Bus;
  readonly id: number;
}

/** Bố trí khớp của tay giả, theo thứ tự khớp. Plugin `fake7_*` của HAL khai cùng bố trí (có test đối chiếu). */
export const FAKE7_LAYOUT: readonly Fake7Joint[] = [
  { name: 'joint_1', bus: 'base', id: 1 },
  { name: 'joint_2', bus: 'base', id: 2 },
  { name: 'joint_3', bus: 'base', id: 3 },
  { name: 'joint_4', bus: 'base', id: 4 },
  { name: 'joint_5', bus: 'wrist', id: 1 },
  { name: 'joint_6', bus: 'wrist', id: 2 },
  { name: 'gripper', bus: 'wrist', id: 3 },
];

/** Biên cơ khí (bước encoder) quanh vị trí giữa của mỗi khớp giả. */
const STOP_HALF_SPAN = 900;

/** Tuỳ chọn tạo tay giả 7 khớp. */
export interface VirtualFake7Options {
  /** Đồng hồ chung của hai bus; mặc định đồng hồ giả. */
  readonly clock?: Clock;
  /** Seed cho vị trí giữa của từng khớp và RNG của hai bus (lỗi giả). Mặc định 1. */
  readonly seed?: number;
  /** Tuỳ chọn riêng của từng bus (lỗi giả, chia đoạn, va gói, `timing`...). */
  readonly bus?: Partial<
    Record<Fake7Bus, Omit<VirtualStsBusOptions, 'ids' | 'clock' | 'servo' | 'onRequest' | 'seed'>>
  >;
  /** Gọi với mỗi gói lệnh hợp lệ trên một bus. */
  readonly onRequest?: (bus: Fake7Bus, req: VbusRequest) => void;
}

/** Tay giả 7 khớp, hai bus ảo. */
export class VirtualFake7 {
  readonly clock: Clock;
  readonly buses: Readonly<Record<Fake7Bus, VirtualStsBus>>;
  /** Vị trí cơ học giữa biên (bước) của từng khớp, rút theo seed trong ±150 quanh 2048. */
  readonly center: Readonly<Record<string, number>>;

  constructor(o: VirtualFake7Options = {}) {
    this.clock = o.clock ?? new ManualClock();
    const seed = o.seed ?? 1;
    const rng = mulberry32((seed >>> 0) * 7 + 3);
    const center: Record<string, number> = {};
    for (const j of FAKE7_LAYOUT) center[j.name] = 2048 + Math.round((rng() - 0.5) * 300);
    this.center = center;
    const make = (bus: Fake7Bus, k: number) => {
      const joints = FAKE7_LAYOUT.filter((j) => j.bus === bus);
      const byId = new Map(joints.map((j) => [j.id, j]));
      return new VirtualStsBus({
        ...o.bus?.[bus],
        ids: joints.map((j) => j.id),
        seed: seed * 2 + k,
        clock: this.clock,
        servo: (id) => {
          const c = center[byId.get(id)!.name]!;
          return { actual: c, stops: { lo: c - STOP_HALF_SPAN, hi: c + STOP_HALF_SPAN } };
        },
        ...(o.onRequest ? { onRequest: (req: VbusRequest) => o.onRequest!(bus, req) } : {}),
      });
    };
    this.buses = { base: make('base', 0), wrist: make('wrist', 1) };
  }

  /** Servo của một khớp theo tên. */
  servo(name: string): VirtualServo {
    const j = FAKE7_LAYOUT.find((x) => x.name === name);
    const s = j ? this.buses[j.bus].servo(j.id) : undefined;
    if (!s) throw new RangeError(`không có khớp ${name}`);
    return s;
  }

  /** Mọi servo theo thứ tự khớp. */
  servos(): VirtualServo[] {
    return FAKE7_LAYOUT.map((j) => this.servo(j.name));
  }

  /** Người cầm xoay khớp tới vị trí cơ học `pos` (bước), trong biên cơ khí. */
  setActual(name: string, pos: number): void {
    this.servo(name).setActual(pos, this.clock.now());
  }

  /**
   * Calibration "đúng" của tay giả: offset đưa vị trí giữa về 2047, biên bằng biên cơ khí sau offset
   * (như calibrate kiểu LeRobot khi đặt tay ở giữa rồi quét hết biên). `gripper` cùng cách.
   */
  calibration(): LeRobotCalibration {
    const out: Record<string, LeRobotCalibration[string]> = {};
    for (const j of FAKE7_LAYOUT) {
      const c = this.center[j.name]!;
      const homing = c - 2047;
      out[j.name] = {
        id: j.id,
        drive_mode: 0,
        homing_offset: homing,
        range_min: c - STOP_HALF_SPAN - homing,
        range_max: c + STOP_HALF_SPAN - homing,
      };
    }
    return out;
  }

  /** Ghi calibration thẳng vào thanh ghi servo và bản lưu EEPROM (như tay đã calibrate từ trước). */
  writeCalibration(c: LeRobotCalibration): void {
    for (const [name, m] of Object.entries(c)) {
      const s = this.servo(name);
      s.set('Homing_Offset', m.homing_offset);
      s.setRaw('Min_Position_Limit', m.range_min);
      s.setRaw('Max_Position_Limit', m.range_max);
      s.flash.set(s.mem.subarray(0, s.flash.length));
      s.refresh();
    }
  }
}
