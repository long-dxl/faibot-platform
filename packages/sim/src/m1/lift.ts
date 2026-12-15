// SPDX-License-Identifier: Apache-2.0
// Servo lift ảo (ID 16): giả định chế độ bước nhiều vòng của SDK (`spec.py:63`, [chưa kiểm]): Present_Position là số
// có dấu 15 bit (sign-magnitude, bit 15), không gói về 0–4095 như servo khớp. Lift chỉ chuyển động khi chính servo
// đang bật torque (core khoá lift nên không bao giờ bật); khi đó tiến về Goal_Position theo động học bậc 1, trần
// tốc độ theo `LIFT_SPEED_MAX` của SDK. Homing_Offset và Min/Max_Position_Limit không áp cho lift.
// Chặn cứng ở hai đầu hành trình (0 m và 0,45 m, 0 và 19.557 bước): goal vượt chặn khi đang bật torque thì lift dừng tại
// chặn, Present_Load 1000 ‰ và bit OVERLOAD (32) trong byte lỗi tới khi goal về trong hành trình hoặc tắt torque.
import { VirtualServo, type VirtualServoOptions } from '../vbus/servo.ts';
import {
  M1_LIFT_RANGE_M,
  M1_LIFT_RAW_ZERO_M,
  M1_LIFT_SPEED_MAX,
  M1_LIFT_STEPS_PER_M,
} from './servos.ts';

const MAX_RAW = 32767;
/** Chặn cứng (bước có dấu) ở hai đầu `spec.LIFT_RANGE` (0 m và 0,45 m). */
const STOP = {
  lo: (M1_LIFT_RANGE_M[0] - M1_LIFT_RAW_ZERO_M) * M1_LIFT_STEPS_PER_M,
  hi: (M1_LIFT_RANGE_M[1] - M1_LIFT_RAW_ZERO_M) * M1_LIFT_STEPS_PER_M,
};
const OVERLOAD_BIT = 32;

/** Servo lift ảo. */
export class M1LiftServo extends VirtualServo {
  private pos: number;
  private tLast: number | null = null;
  private vel = 0;
  private readonly tau: number;
  private readonly cap: number;
  /** Bit OVERLOAD đang do chặn cứng đặt (để không xoá bit của lỗi giả khác). */
  private atStop = false;

  constructor(o: VirtualServoOptions & { readonly raw: number }) {
    super({ ...o, actual: 2048 });
    this.tau = o.tauMs ?? 60;
    this.cap = M1_LIFT_SPEED_MAX * M1_LIFT_STEPS_PER_M;
    this.pos = clampStop(o.raw);
    this.fix();
    this.set('Goal_Position', Math.round(this.pos));
    this.flash.set(this.mem.subarray(0, this.flash.length));
  }

  /** Vị trí lift (bước có dấu, số thực). */
  override get actualPosition(): number {
    return this.pos;
  }

  /** Đặt vị trí lift (bước có dấu). */
  override setActual(pos: number, nowMs?: number): void {
    if (nowMs !== undefined) this.update(nowMs);
    this.pos = clampStop(pos);
    this.vel = 0;
    this.fix();
  }

  override update(nowMs: number): void {
    super.update(nowMs);
    if (this.tLast === null || nowMs <= this.tLast) {
      this.tLast ??= nowMs;
      this.fix();
      return;
    }
    const total = nowMs - this.tLast;
    this.tLast = nowMs;
    const before = this.pos;
    if (this.getRaw('Torque_Enable') !== 0 && !this.stalled) {
      const target = this.get('Goal_Position');
      let dt = total;
      while (dt > 1e-9) {
        const h = Math.min(1, dt);
        let step = (target - this.pos) * (1 - Math.exp(-h / this.tau));
        const lim = (this.cap * h) / 1000;
        if (Math.abs(step) > lim) step = Math.sign(step) * lim;
        this.pos = clampStop(this.pos + step);
        dt -= h;
      }
    }
    this.vel = ((this.pos - before) * 1000) / total;
    this.fix();
  }

  override refresh(): void {
    super.refresh();
    this.fix();
  }

  override powerCycle(): void {
    super.powerCycle();
    this.vel = 0;
    this.fix();
    this.set('Goal_Position', Math.round(this.pos));
  }

  private fix(): void {
    this.set('Present_Position', Math.round(this.pos));
    this.set('Present_Velocity', Math.max(-MAX_RAW, Math.min(MAX_RAW, Math.round(this.vel))));
    const moving =
      this.getRaw('Torque_Enable') !== 0 && Math.abs(this.get('Goal_Position') - this.pos) > 1;
    this.setRaw('Moving', moving ? 1 : 0);
    const goal = this.get('Goal_Position');
    const pushing =
      this.getRaw('Torque_Enable') !== 0 &&
      ((goal > STOP.hi && this.pos >= STOP.hi) || (goal < STOP.lo && this.pos <= STOP.lo));
    if (pushing) {
      this.statusBits |= OVERLOAD_BIT;
      this.set('Present_Load', goal > 0 ? 1000 : -1000);
    } else if (this.atStop) {
      this.statusBits &= ~OVERLOAD_BIT;
      this.set('Present_Load', 0);
    }
    this.atStop = pushing;
  }
}

function clampStop(v: number): number {
  return Math.max(STOP.lo, Math.min(STOP.hi, v));
}
