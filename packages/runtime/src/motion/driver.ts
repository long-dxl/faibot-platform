// SPDX-License-Identifier: Apache-2.0
// Lọc an toàn riêng cho khớp không đi qua `SafetyFilter` (bản gọn, tài liệu mục 6.3 và 7.2 "Lọc an toàn"):
// - Đế (`x.vel`, `y.vel`, `theta.vel`): kẹp trần theo độ cao lift (`base.limits`), co cùng tỉ lệ cả ba thành phần;
//   dốc gia tốc (thay đổi mỗi tick co cùng tỉ lệ để giữ hướng); rồi bánh nào bão hoà `maxWheelRaw` thì co tỉ lệ cả thân
//   (tức cả 3 bánh), không cắt riêng bánh. Đế khoá (không khai `base`, phiên policy, chờ thả phím, độ cao ngoài bảng
//   hoặc chưa đọc được): đích 0, về 0 qua dốc phanh của mức trần thấp nhất.
// - Lift (`<name>.height_mm`): đích tuyệt đối; tốc độ từ UI cộng dồn vào đích; dốc `stepMmPerTick` so với đích đã gửi
//   trước áp cho mọi nguồn kể cả policy; kẹp `minMm`/`maxMm` và ±`maxLeadMm` quanh độ cao đọc. Lift chưa về gốc: không
//   gửi khoá lift.
// - Jog khớp tay: đích = goal đã gửi + tốc độ · chu kỳ; phần kẹp mềm, bước tối đa, cửa sổ quanh vị trí đọc do
//   `SafetyFilter` làm như lệnh từ leader.
import type { BaseCapabilities, BaseLimitStep, ContractError } from '@faibotic/contracts';
import type { JointBounds } from '../safety/bounds.ts';
import { wheelSaturationScale, type BodyVelocity } from './omni.ts';
import type { MotionIntent } from './sources.ts';

/** Lý do đế khoá ở tick hiện tại (C5 `MotionStatus.baseLocked`). */
export type BaseLockReason =
  | false
  | 'no_base'
  | 'estop_release'
  | 'policy'
  | 'lift_height'
  | 'lift_not_homed'
  | 'conflict'
  | 'watchdog';

/** Cách phiên dùng đế, lift, jog. */
export interface MotionPlan {
  /** Khoá `x.vel`, `y.vel`, `theta.vel` (theo thứ tự đó) khi follower có trục đế; `null`: không có. */
  readonly baseKeys: readonly [string, string, string] | null;
  /** Đế nhận lệnh UI trong phiên (có trong `JointMap.motion`). */
  readonly baseDriven: boolean;
  /** Khoá lift khi follower có khớp `.height_mm`; `null`: không có. */
  readonly liftKey: string | null;
  /** Lift nhận lệnh UI trong phiên. */
  readonly liftDriven: boolean;
  /** Khoá khớp tay jog được. */
  readonly jogKeys: readonly string[];
  /** Phiên policy: đế 0, lift giữ, dù model xuất gì. */
  readonly policy: boolean;
}

export interface MotionDriverOptions {
  readonly plan: MotionPlan;
  /** `capabilities.base`; vắng: đế khoá (không gửi gì tới trục đế). */
  readonly base: BaseCapabilities | undefined;
  /** Biên lift (mm) đã giao `lift.minMm/maxMm`, `JointSpec.limits`, `commandBounds`; vắng: lift khoá. */
  readonly liftBounds: JointBounds | null;
  readonly liftMaxLeadMm: number;
  readonly liftStepMmPerTick: number;
  /** Follower có khớp lift (trần đế theo độ cao); không có thì dùng mức trần cuối. */
  readonly hasLiftJoint: boolean;
  /** `ArmDevice.liftHomed`; vắng: lift không bao giờ được gửi. */
  readonly liftHomed: (() => boolean) | null;
  readonly periodMs: number;
  /** Đồng hồ đơn điệu của runtime (ms), để biết số đọc độ cao đã cũ chưa. */
  readonly now: () => number;
  /** Số đọc độ cao cũ hơn hạn này (watchdog nguồn) coi như chưa đọc được: đế khoá `lift_height`. */
  readonly heightStaleMs: number;
  /** Phát `hal.base_watchdog` (một lần mỗi lần cắt). */
  readonly onError: (e: ContractError) => void;
}

/** Kết quả một tick của bộ lọc chuyển động. */
export interface MotionTick {
  /** Đích jog của khớp tay, trước `SafetyFilter`. */
  readonly jog: Record<string, number>;
  /** Lệnh đế và lift đã lọc, gửi cùng gói với tay. */
  readonly action: Record<string, number>;
}

const ZERO: BodyVelocity = { x: 0, y: 0, theta: 0 };

/** Dung sai số đọc độ cao dưới biên dưới lift (mm) trước khi coi là số rác và khoá đế `lift_height`. */
const LIFT_READ_TOLERANCE_MM = 5;

/** Mức trần ở độ cao `h` (mm): mức đầu có `h ≤ upToHeightMm`; ngoài bảng: `null`. */
export function ceilingAt(
  limits: readonly BaseLimitStep[],
  h: number | null,
): BaseLimitStep | null {
  if (h === null || !Number.isFinite(h)) return null;
  return limits.find((s) => h <= s.upToHeightMm) ?? null;
}

/** Co vận tốc thân vào trần, cùng tỉ lệ cả ba thành phần. */
export function clampBody(v: BodyVelocity, c: Pick<BaseLimitStep, 'linearMps' | 'angularDps'>) {
  const lin = Math.hypot(v.x, v.y);
  let k = 1;
  if (lin > c.linearMps) k = Math.min(k, c.linearMps / lin);
  if (Math.abs(v.theta) > c.angularDps) k = Math.min(k, c.angularDps / Math.abs(v.theta));
  return { v: k < 1 ? { x: v.x * k, y: v.y * k, theta: v.theta * k } : v, scaled: k < 1 };
}

/** Một bước dốc gia tốc từ `prev` tới `target` trong `dtS` giây; thay đổi co cùng tỉ lệ để giữ hướng. */
export function rampBody(
  prev: BodyVelocity,
  target: BodyVelocity,
  c: Pick<BaseLimitStep, 'linearAccelMps2' | 'angularAccelDps2'>,
  dtS: number,
): BodyVelocity {
  const dx = target.x - prev.x;
  const dy = target.y - prev.y;
  const dth = target.theta - prev.theta;
  const dl = Math.hypot(dx, dy);
  let k = 1;
  if (dl > c.linearAccelMps2 * dtS) k = Math.min(k, (c.linearAccelMps2 * dtS) / dl);
  if (Math.abs(dth) > c.angularAccelDps2 * dtS)
    k = Math.min(k, (c.angularAccelDps2 * dtS) / Math.abs(dth));
  if (k >= 1) return target;
  return { x: prev.x + dx * k, y: prev.y + dy * k, theta: prev.theta + dth * k };
}

/** Bộ lọc chuyển động của một phiên. */
export class MotionDriver {
  private readonly o: MotionDriverOptions;
  /** Vận tốc thân đã gửi gần nhất. */
  private vel: BodyVelocity = ZERO;
  /** Vận tốc thân của tick vừa tính, chờ `commit`. */
  private pendingVel: BodyVelocity | null = null;
  /** Đích lift đang giữ (mm); `null` khi chưa có (chưa về gốc, chưa đọc được). */
  private liftTarget: number | null = null;
  /** Đích lift đã gửi gần nhất; `null`: chưa gửi lần nào từ lúc vào phiên hoặc mất gốc. */
  private liftSent: number | null = null;
  private pendingLift: number | null = null;
  private lastHeight: number | null = null;
  private lastHeightAt = -Infinity;
  private lastSentAction: Record<string, number> = {};
  private wasExpired = false;
  /** Lý do khoá đế của tick gần nhất. */
  lock: BaseLockReason;
  /** Trần đang áp; `null` khi đế khoá. */
  ceiling: BaseLimitStep | null = null;

  constructor(o: MotionDriverOptions) {
    this.o = o;
    this.lock = o.base === undefined || o.plan.baseKeys === null ? 'no_base' : false;
  }

  get plan(): MotionPlan {
    return this.o.plan;
  }

  /** Lift đã về gốc theo thiết bị. */
  liftReady(): boolean {
    return this.o.liftBounds !== null && this.o.liftHomed !== null && this.o.liftHomed();
  }

  /** Bỏ đích lift (sau về gốc giữa phiên): tick sau lấy lại theo độ cao đọc. */
  resetLift(): void {
    this.liftTarget = null;
    this.liftSent = null;
  }

  /** Khoá đế và lift do bộ lọc này gửi (để tách khỏi lệnh tay của policy và của leader). */
  motionKeys(): string[] {
    const p = this.o.plan;
    return [...(p.baseKeys ?? []), ...(p.liftKey ? [p.liftKey] : [])];
  }

  private height(present: Readonly<Record<string, number>> | null): number | null {
    const key = this.o.plan.liftKey;
    if (key === null) return null;
    const h = present?.[key];
    if (h !== undefined && Number.isFinite(h)) {
      this.lastHeight = h;
      this.lastHeightAt = this.o.now();
    }
    return this.lastHeight;
  }

  /**
   * Một tick: `intent` của nguồn UI, `present` số đọc follower (có thể `null` khi mất gói), `lastGoal` goal tay đã gửi.
   * Không tự ghi nhận: gọi `commit()` sau khi gửi thành công.
   */
  tick(
    intent: MotionIntent,
    present: Readonly<Record<string, number>> | null,
    lastGoal: Readonly<Record<string, number>>,
  ): MotionTick {
    const o = this.o;
    const p = o.plan;
    const dtS = o.periodMs / 1000;
    const action: Record<string, number> = {};

    // Watchdog nguồn: còn giữ deadman mà không có lệnh mới → đã cắt về 0. Báo một lần nếu lúc đó đang chạy.
    if (intent.expired && !this.wasExpired) {
      const moving = this.vel.x !== 0 || this.vel.y !== 0 || this.vel.theta !== 0;
      if (moving && !p.policy) {
        o.onError({
          code: 'hal.base_watchdog',
          message: 'quá hạn watchdog nguồn lệnh mà không có lệnh mới; đế về 0 qua dốc phanh',
          detail: { vx: this.vel.x, vy: this.vel.y, vtheta: this.vel.theta },
        });
      }
    }
    this.wasExpired = intent.expired;

    // Jog: chỉ phiên teleop có `motion`.
    const jog: Record<string, number> = {};
    if (!p.policy) {
      for (const k of p.jogKeys) {
        const g = lastGoal[k];
        if (g === undefined || !Number.isFinite(g)) continue;
        const rate = intent.joints[k] ?? 0;
        jog[k] = g + rate * dtS;
      }
    }

    // Lift.
    const h = this.height(present);
    // Số đọc độ cao cũ hơn watchdog nguồn: không dựng đích lift từ nó (giữ nguyên, không gửi).
    const heightFresh = h !== null && o.now() - this.lastHeightAt <= o.heightStaleMs;
    const liftKey = p.liftKey;
    if (liftKey !== null && this.liftReady() && h !== null && heightFresh) {
      const b = o.liftBounds!;
      if (this.liftTarget === null) this.liftTarget = h;
      const rate = p.policy || !p.liftDriven ? 0 : intent.liftMmPerS;
      let target = this.liftTarget + rate * dtS;
      const step = o.liftStepMmPerTick;
      const ref = this.liftSent ?? h;
      target = Math.min(ref + step, Math.max(ref - step, target));
      const lo = Math.max(b.min, h - o.liftMaxLeadMm);
      const hi = Math.min(b.max, h + o.liftMaxLeadMm);
      if (lo <= hi) {
        target = Math.min(hi, Math.max(lo, target));
        // Kẹp vào cửa sổ quanh độ cao đọc có thể kéo đích xa hơn một bước (lift bị chặn): giữ bước ≤ step.
        target = Math.min(ref + step, Math.max(ref - step, target));
        this.liftTarget = target;
        this.pendingLift = target;
        action[liftKey] = target;
      } else {
        this.pendingLift = null;
      }
    } else {
      this.pendingLift = null;
      if (liftKey !== null && !this.liftReady()) {
        this.liftTarget = null;
        this.liftSent = null;
      }
    }

    // Đế.
    this.ceiling = null;
    const base = o.base;
    if (base !== undefined && p.baseKeys !== null) {
      const last = base.limits[base.limits.length - 1]!;
      let lock: BaseLockReason = false;
      let step: BaseLimitStep | null = null;
      if (p.policy) lock = 'policy';
      else if (intent.latched) lock = 'estop_release';
      else if (o.hasLiftJoint && !this.liftReady()) {
        // Lift chưa về gốc hoặc đang về gốc: độ cao đọc không tin được, không tra bảng trần.
        lock = 'lift_not_homed';
      } else {
        // Độ cao dùng để tra trần: lớn hơn của độ cao đọc và đích lift (lift đang lên thì trần đã hạ trước). Số đọc
        // cũ hơn watchdog nguồn coi như chưa đọc được.
        let hh: number | null;
        if (!o.hasLiftJoint) hh = last.upToHeightMm;
        else if (h === null || !heightFresh) hh = null;
        // Số đọc dưới biên dưới quá dung sai (âm, rác phía thấp) không được khớp mức trần nhanh nhất.
        else if (h < (o.liftBounds?.min ?? 0) - LIFT_READ_TOLERANCE_MM) hh = null;
        else hh = Math.max(h, this.liftTarget ?? h);
        step = ceilingAt(base.limits, hh);
        if (step === null) lock = 'lift_height';
        else if (intent.conflicts.includes('base')) lock = 'conflict';
        else if (intent.expired && intent.source === null) lock = 'watchdog';
      }
      this.lock = lock;
      let target: BodyVelocity = ZERO;
      if (step !== null) this.ceiling = step;
      if (lock === false && step !== null && p.baseDriven) target = clampBody(intent.base, step).v;
      // Dốc theo gia tốc của mức đang áp (trần vừa hạ khi lift lên: giảm về trần mới với gia tốc mức mới, không cắt
      // bậc); đế khoá thì phanh theo mức thấp nhất (bảng không tăng nên mức cuối là chặt nhất).
      let v = rampBody(this.vel, target, step ?? last, dtS);
      const k = wheelSaturationScale(v, base, base.maxWheelRaw);
      if (k < 1) v = { x: v.x * k, y: v.y * k, theta: v.theta * k };
      // Khử số rất nhỏ để "dừng" là 0 thật.
      if (Math.hypot(v.x, v.y) < 1e-9 && Math.abs(v.theta) < 1e-7) v = ZERO;
      this.pendingVel = v;
      const [kx, ky, kt] = p.baseKeys;
      action[kx] = v.x;
      action[ky] = v.y;
      action[kt] = v.theta;
    } else {
      this.lock = 'no_base';
      this.pendingVel = null;
    }
    return { jog, action };
  }

  /** Ghi nhận lệnh đế/lift đã gửi thành công. */
  commit(sent: Readonly<Record<string, number>>): void {
    const p = this.o.plan;
    if (this.pendingVel && p.baseKeys && p.baseKeys[0] in sent) this.vel = this.pendingVel;
    if (p.liftKey && this.pendingLift !== null && p.liftKey in sent)
      this.liftSent = this.pendingLift;
    const out: Record<string, number> = {};
    for (const k of this.motionKeys()) {
      const v = sent[k];
      if (v !== undefined) out[k] = v;
    }
    this.lastSentAction = out;
    this.pendingVel = null;
    this.pendingLift = null;
  }

  /** Lệnh đế/lift đã gửi ở lần gửi gần nhất (cho mẫu ghi). */
  lastSent(): Readonly<Record<string, number>> {
    return this.lastSentAction;
  }

  /** Vận tốc thân đã gửi gần nhất. */
  velocity(): BodyVelocity {
    return this.vel;
  }

  /**
   * Lệnh giữ khi vòng dừng vì lỗi (watchdog 200 ms, quá nhiệt): đế 0 ngay (servo bánh phanh theo thanh ghi
   * `Acceleration` của plugin), lift giữ độ cao đọc nếu đã về gốc.
   */
  holdAction(present: Readonly<Record<string, number>> | null): Record<string, number> {
    const p = this.o.plan;
    const out: Record<string, number> = {};
    if (this.o.base !== undefined && p.baseKeys !== null) {
      for (const k of p.baseKeys) out[k] = 0;
    }
    if (p.liftKey !== null && this.liftReady()) {
      const h = this.height(present);
      const b = this.o.liftBounds!;
      const v = h ?? this.liftSent;
      if (v !== null) out[p.liftKey] = Math.min(b.max, Math.max(b.min, v));
    }
    return out;
  }
}
