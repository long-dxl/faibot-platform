// SPDX-License-Identifier: Apache-2.0
// Servo quay nhiều vòng của M1 bản gọn ảo (bánh, lift). Cùng bảng thanh ghi và giao thức với `VirtualServo`, khác ở
// cơ khí: trục không có chặn trong một vòng, vị trí tuyệt đối là số thực (bước) không giới hạn, `Present_Position`
// là vị trí đó trừ `Homing_Offset` rồi gói về 0–4095 như encoder 12 bit (host tự đếm vòng).
// - `Operating_Mode` 1 (vận tốc, `OperatingMode.VELOCITY` của LeRobot): khi bật torque, vận tốc tiến về
//   `Goal_Velocity` (bước/s, sign-magnitude bit 15), kẹp ±`maxSpeed`; `Acceleration` (41) khác 0 thì đổi vận tốc
//   với gia tốc `Acceleration · 100` bước/s² [ước, theo đơn vị 100 bước/s² trong tài liệu Feetech, chưa đo], 0 thì
//   đổi tức thì. Tắt torque: trục dừng ngay (không mô phỏng trôi theo quán tính).
// - `Operating_Mode` 0 (vị trí): động học bậc 1 về `Goal_Position` trong vòng hiện tại, như `VirtualServo`.
// - Chặn cứng tuỳ chọn (`stops`, bước tuyệt đối, cho lift): tới chặn thì dừng; còn bị lệnh đẩy vào chặn thì
//   `Present_Load` ±1000 ‰, sau 1 s thêm bit OVERLOAD (32).
// - Kẹt (`stalled`): trục không quay; bị lệnh chạy thì `Present_Load` ±1000 ‰ ngay, bit OVERLOAD sau 1 s.
// Tham số tốc độ là ước lượng, chưa đo trên servo thật.
import { VirtualServo, type VirtualServoOptions } from '../vbus/servo.ts';

const RES = 4096;
const OVERLOAD_BIT = 32;
const MAX_RAW = 32767;
/** Trần tốc độ mặc định (bước/s) [ước: STS3215 khoảng 45 vòng/phút ở 12 V, chưa đo]. */
export const M1_LITE_SIM_MAX_SPEED = 3400;
/** Gắng sức liên tục bao lâu (ms) thì servo bật bit OVERLOAD [ước, chưa đo; servo thật theo `Protection_Time`]. */
export const M1_LITE_SIM_OVERLOAD_MS = 1000;
/** Đơn vị thanh ghi `Acceleration` (bước/s² mỗi đơn vị) [ước, chưa đo]. */
export const M1_LITE_SIM_ACCEL_UNIT = 100;

/** Tuỳ chọn servo nhiều vòng. */
export interface MultiTurnServoOptions extends VirtualServoOptions {
  /** Vị trí tuyệt đối ban đầu (bước). */
  readonly abs: number;
  /** Chặn cứng (bước tuyệt đối); vắng: quay tự do. */
  readonly limits?: { readonly lo: number; readonly hi: number };
  /** Trần tốc độ (bước/s); mặc định `M1_LITE_SIM_MAX_SPEED`. */
  readonly maxSpeedSteps?: number;
}

/** Servo nhiều vòng (bánh, lift). */
export class MultiTurnServo extends VirtualServo {
  private absPos: number;
  private vel = 0;
  private t: number | null = null;
  private readonly lim: { readonly lo: number; readonly hi: number } | null;
  private readonly cap: number;
  private readonly tau: number;
  /** Bit OVERLOAD và tải đang do servo này đặt (để không xoá bit của lỗi giả khác). */
  private loaded = false;
  /** Thời điểm bắt đầu gắng sức mà không quay được (ms); `null` khi không. */
  private blockedSince: number | null = null;

  constructor(o: MultiTurnServoOptions) {
    super({ ...o, actual: 2048 });
    this.lim = o.limits ?? null;
    this.cap = o.maxSpeedSteps ?? M1_LITE_SIM_MAX_SPEED;
    this.tau = o.tauMs ?? 60;
    this.absPos = this.clamp(o.abs);
    this.fix();
    this.set('Goal_Position', this.get('Present_Position'));
    this.flash.set(this.mem.subarray(0, this.flash.length));
  }

  /** Vị trí tuyệt đối (bước, số thực). */
  get abs(): number {
    return this.absPos;
  }

  /** Vận tốc trục hiện tại (bước/s). */
  get shaftVelocity(): number {
    return this.vel;
  }

  override get actualPosition(): number {
    return this.absPos;
  }

  /** Đặt vị trí tuyệt đối (người đẩy, test), vận tốc về 0. */
  override setActual(pos: number, nowMs?: number): void {
    if (nowMs !== undefined) this.update(nowMs);
    this.absPos = this.clamp(pos);
    this.vel = 0;
    this.fix();
  }

  /** Đang ở chặn dưới / trên. */
  get atLimit(): 'lo' | 'hi' | null {
    return this.limitAt(this.absPos);
  }

  override update(nowMs: number): void {
    super.update(nowMs);
    if (this.t === null || nowMs <= this.t) {
      this.t ??= nowMs;
      this.fix();
      return;
    }
    const total = nowMs - this.t;
    const tPrev = this.t;
    const before = this.absPos;
    this.t = nowMs;
    const on = this.getRaw('Torque_Enable') !== 0 && !this.stalled;
    if (!on) {
      this.vel = 0;
    } else if (this.getRaw('Operating_Mode') === 1) {
      this.runVelocity(total);
    } else {
      this.runPosition(total);
    }
    // bắt đầu gắng sức ở giữa quãng: kẹt từ đầu quãng; tới chặn ở lúc chạm (theo vận tốc đích, bỏ qua dốc)
    if (this.blockedSince === null && this.pushing() !== 0) {
      if (this.stalled) this.blockedSince = tPrev;
      else if (this.atLimit !== null && this.atLimit !== this.limitAt(before)) {
        const v = Math.abs(this.getRaw('Operating_Mode') === 1 ? this.goalVelocity() : this.cap);
        const hit = v > 0 ? tPrev + (Math.abs(this.absPos - before) / v) * 1000 : nowMs;
        this.blockedSince = Math.min(nowMs, hit);
      }
    }
    this.fix();
  }

  private limitAt(pos: number): 'lo' | 'hi' | null {
    if (!this.lim) return null;
    if (pos <= this.lim.lo) return 'lo';
    if (pos >= this.lim.hi) return 'hi';
    return null;
  }

  override refresh(): void {
    super.refresh();
    this.fix();
  }

  override powerCycle(): void {
    super.powerCycle();
    this.vel = 0;
    this.fix();
    this.set('Goal_Position', this.get('Present_Position'));
  }

  /** Vận tốc đích (bước/s) theo thanh ghi, đã kẹp trần. */
  private goalVelocity(): number {
    const v = this.get('Goal_Velocity');
    return Math.max(-this.cap, Math.min(this.cap, v));
  }

  private runVelocity(total: number): void {
    const target = this.goalVelocity();
    const a = this.getRaw('Acceleration') * M1_LITE_SIM_ACCEL_UNIT;
    const dt = total / 1000;
    let v0 = this.vel;
    let dist: number;
    if (a <= 0 || v0 === target) {
      v0 = target;
      dist = target * dt;
    } else {
      const tr = Math.abs(target - v0) / a;
      const sgn = Math.sign(target - v0);
      if (tr >= dt) {
        const v1 = v0 + sgn * a * dt;
        dist = ((v0 + v1) / 2) * dt;
        v0 = v1;
      } else {
        dist = ((v0 + target) / 2) * tr + target * (dt - tr);
        v0 = target;
      }
    }
    const next = this.clamp(this.absPos + dist);
    // tới chặn: trục đứng, vận tốc 0
    this.vel = next !== this.absPos + dist ? 0 : v0;
    this.absPos = next;
  }

  private runPosition(total: number): void {
    // đích trong vòng hiện tại: cùng số vòng với vị trí đang có
    const target = this.absPos - this.get('Present_Position') + this.get('Goal_Position');
    let dt = total;
    const before = this.absPos;
    while (dt > 1e-9) {
      const h = Math.min(1, dt);
      let step = (target - this.absPos) * (1 - Math.exp(-h / this.tau));
      const lim = (this.cap * h) / 1000;
      if (Math.abs(step) > lim) step = Math.sign(step) * lim;
      this.absPos = this.clamp(this.absPos + step);
      dt -= h;
    }
    this.vel = ((this.absPos - before) * 1000) / total;
  }

  private clamp(v: number): number {
    return this.lim ? Math.max(this.lim.lo, Math.min(this.lim.hi, v)) : v;
  }

  /** Lệnh đang đẩy trục (vận tốc khác 0 hay vị trí khác goal) theo chiều `dir`. */
  private pushing(): number {
    if (this.getRaw('Torque_Enable') === 0) return 0;
    if (this.getRaw('Operating_Mode') === 1) return Math.sign(this.goalVelocity());
    const d = this.get('Goal_Position') - this.get('Present_Position');
    return Math.abs(d) > 1 ? Math.sign(d) : 0;
  }

  private fix(): void {
    if (this.absPos === undefined) return;
    const present = ((Math.round(this.absPos - this.get('Homing_Offset')) % RES) + RES) % RES;
    this.set('Present_Position', present);
    this.set('Present_Velocity', Math.max(-MAX_RAW, Math.min(MAX_RAW, Math.round(this.vel))));
    const dir = this.pushing();
    this.setRaw('Moving', dir !== 0 && !this.stalled ? 1 : 0);
    const atStop = (dir > 0 && this.atLimit === 'hi') || (dir < 0 && this.atLimit === 'lo');
    // kẹt hay tì vào chặn: chỉ khi đang bị lệnh chạy (đứng yên với lệnh 0 thì servo không gắng sức); tải báo ngay,
    // bit OVERLOAD sau `M1_LITE_SIM_OVERLOAD_MS` gắng sức liên tục (bảo vệ quá tải của servo)
    const blocked = dir !== 0 && (this.stalled || atStop);
    const now = this.t ?? 0;
    if (blocked) {
      this.blockedSince ??= now;
      this.set('Present_Load', dir > 0 ? 1000 : -1000);
      if (now - this.blockedSince >= M1_LITE_SIM_OVERLOAD_MS) this.statusBits |= OVERLOAD_BIT;
    } else {
      this.blockedSince = null;
      if (this.loaded) {
        this.statusBits &= ~OVERLOAD_BIT;
        this.set('Present_Load', 0);
      }
    }
    this.loaded = blocked;
  }
}
