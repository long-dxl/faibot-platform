// SPDX-License-Identifier: Apache-2.0
// Nguồn lệnh UI giả (C5 `RuntimeMotionApi`) cho Faibot M1 bản gọn trong runtime giả của Platform, khi runtime thật của bản
// gọn chưa gộp. Làm đúng các luật giao diện dựa vào để e2e kiểm được (docs/M1-LITE-lerobot.md mục 6.3 và chú thích C5):
// số thứ tự và hạn sống, watchdog nguồn 250 ms, xung đột chỉ khi hai nguồn cùng giữ lệnh khác 0 cho cùng nhóm, chờ nhả
// sau dừng khẩn hay đặt lại (`runtime.motion_locked`), đế khoá khi plugin không khai `base` hoặc lift chưa về gốc, trần
// theo độ cao lift. Không phải trọng tài về số học: không có động học bánh, chỉ kẹp vận tốc thân và dốc gia tốc đơn
// giản. Runtime thật làm phần này trong `packages/runtime`.
import type {
  ArmCapabilities,
  BaseVelocity,
  ContractError,
  MotionAck,
  MotionCommand,
  MotionConfig,
  MotionSource,
  MotionSpeedLevel,
  MotionStatus,
  RuntimeMotionApi,
} from '@faibotic/contracts';
import { BASE_WATCHDOG_DEFAULT_MS } from '@faibotic/contracts';
import { FALLBACK_MOTION_CONFIG } from './control-host.ts';
import { RpcError } from './rpc-error.ts';

/** Thời gian về gốc lift của robot giả. */
export const FAKE_HOMING_MS = 1200;

type Src = MotionSource;

interface Held {
  readonly cmd: MotionCommand;
  /** Hạn hiệu lực (đồng hồ của bản giả): min(lúc nhận + watchdog, `t` + `ttlMs`). */
  readonly until: number;
}

/** Phần runtime giả cung cấp cho nguồn lệnh. */
export interface MotionHost {
  now(): number;
  emitStatus(s: MotionStatus): void;
  emitError(e: ContractError): void;
  /** Khớp `motion` của phiên teleop hoặc ghi đang chạy; ngoài phiên: `null`. */
  sessionMotion(): readonly string[] | null;
  state(): string;
}

/** Kết quả một tick: vận tốc thân đã kẹp, độ cao lift, tốc độ jog từng khoá. */
export interface MotionTick {
  readonly base: BaseVelocity;
  readonly liftMm: number;
  readonly jog: Readonly<Record<string, number>>;
}

const ZERO: BaseVelocity = { x: 0, y: 0, theta: 0 };

const nz = (c: MotionCommand) => ({
  base: c.base !== undefined && (c.base.x !== 0 || c.base.y !== 0 || c.base.theta !== 0),
  lift: (c.liftMmPerS ?? 0) !== 0,
  joints: Object.entries(c.joints ?? {})
    .filter(([, v]) => v !== 0)
    .map(([k]) => k),
});

export class FakeMotion implements RuntimeMotionApi {
  private config: MotionConfig = FALLBACK_MOTION_CONFIG;
  private caps: ArmCapabilities | null = null;
  private readonly lastSeq: Partial<Record<Src, number>> = {};
  private readonly held = new Map<Src, Held>();
  /** Nguồn còn phải nhả sau dừng khẩn/đặt lại (đang giữ lúc chốt). */
  private readonly mustRelease = new Set<Src>();
  private lift: MotionStatus['lift'] = 'none';
  private heightMm = 0;
  private liftTarget = 0;
  private homingUntil = 0;
  private vel: BaseVelocity = ZERO;
  private conflictBase = false;
  private watchdog = false;
  private liftWarned = false;
  private lastError: ContractError | undefined;
  private lastStatus = '';

  constructor(private readonly host: MotionHost) {}

  /**
   * Robot bản gọn vừa nối (hoặc ngắt: `null`). `hasLift = false` (trạm bàn, không có khớp lift): lift `none` như runtime
   * thật, không phải `locked`.
   */
  attach(caps: ArmCapabilities | null, hasLift = true): void {
    this.caps = caps;
    this.lift = caps === null || !hasLift ? 'none' : caps.lift ? 'not_homed' : 'locked';
    this.heightMm = caps?.lift ? caps.lift.minMm + 120 : 0;
    this.liftTarget = this.heightMm;
    this.vel = ZERO;
    this.held.clear();
    this.publish(true);
  }

  get height(): number {
    return this.heightMm;
  }

  get liftState(): MotionStatus['lift'] {
    return this.lift;
  }

  private watchdogMs(): number {
    return this.caps?.base?.watchdogMs ?? BASE_WATCHDOG_DEFAULT_MS;
  }

  private ceiling(): MotionSpeedLevel | null {
    const b = this.caps?.base;
    if (!b) return null;
    if (!this.caps?.lift) {
      const last = b.limits[b.limits.length - 1]!;
      return { linearMps: last.linearMps, angularDps: last.angularDps };
    }
    const h = Math.max(this.heightMm, this.liftTarget);
    const step = b.limits.find((l) => h <= l.upToHeightMm);
    return step ? { linearMps: step.linearMps, angularDps: step.angularDps } : null;
  }

  private baseLocked(): MotionStatus['baseLocked'] {
    if (!this.caps?.base) return 'no_base';
    if (this.host.state() === 'rollout') return 'policy';
    if (this.mustRelease.size > 0) return 'estop_release';
    if (this.caps.lift && this.lift !== 'ready') return 'lift_not_homed';
    if (this.ceiling() === null) return 'lift_height';
    if (this.conflictBase) return 'conflict';
    if (this.watchdog) return 'watchdog';
    return false;
  }

  /** Lệnh còn hiệu lực đang giữ deadman, theo nguồn. */
  private live(): [Src, MotionCommand][] {
    const now = this.host.now();
    return [...this.held.entries()]
      .filter(([, h]) => h.cmd.deadman && now <= h.until)
      .map(([s, h]) => [s, h.cmd]);
  }

  status(): MotionStatus {
    const live = this.live();
    const active =
      live.length > 0 && this.mustRelease.size === 0 ? live[live.length - 1]![0] : null;
    const jogging = [...new Set(live.flatMap(([, c]) => nz(c).joints))];
    const locked = this.baseLocked();
    return {
      t: this.host.now(),
      baseLocked: locked,
      lastSeq: { ...this.lastSeq },
      lift: this.lift,
      activeSource: active,
      jogging: this.mustRelease.size > 0 ? [] : jogging,
      ceiling: locked === false ? this.ceiling() : null,
      ...(this.lastError ? { lastError: this.lastError } : {}),
    };
  }

  private publish(force = false): void {
    const s = this.status();
    const { t: _t, ...rest } = s;
    const key = JSON.stringify(rest);
    if (!force && key === this.lastStatus) return;
    this.lastStatus = key;
    this.host.emitStatus(s);
  }

  private error(
    code: ContractError['code'],
    message: string,
    detail?: ContractError['detail'],
  ): void {
    const e: ContractError = { code, message, ...(detail ? { detail } : {}) };
    this.lastError = e;
    this.host.emitError(e);
  }

  setMotionCommand(c: MotionCommand): Promise<MotionAck> {
    const now = this.host.now();
    const wd = this.watchdogMs();
    const values = [
      c.base?.x,
      c.base?.y,
      c.base?.theta,
      c.liftMmPerS,
      ...Object.values(c.joints ?? {}),
    ];
    const okShape =
      Number.isSafeInteger(c.seq) &&
      c.seq >= 0 &&
      Number.isFinite(c.t) &&
      c.ttlMs > 0 &&
      c.ttlMs <= wd &&
      values.every((v) => v === undefined || Number.isFinite(v));
    if (!okShape) {
      this.release(c.source);
      return Promise.reject(
        new RpcError('runtime.invalid_argument', 'lệnh chuyển động sai dạng', false, {
          field: 'motion',
        }),
      );
    }
    const motion = this.host.sessionMotion();
    for (const k of Object.keys(c.joints ?? {})) {
      const name = k.replace(/\.pos$/, '');
      if (!k.endsWith('.pos') || (motion !== null && !motion.includes(name))) {
        this.release(c.source);
        return Promise.reject(
          new RpcError('runtime.invalid_argument', `khớp ${k} không lái được bằng jog`, false, {
            field: 'joints',
          }),
        );
      }
    }
    const last = this.lastSeq[c.source];
    if ((last !== undefined && c.seq <= last) || now - c.t > c.ttlMs || Math.abs(c.t - now) > wd) {
      return Promise.resolve({ accepted: false, code: 'runtime.motion_source_stale' });
    }
    this.lastSeq[c.source] = c.seq;
    if (!c.deadman) {
      this.release(c.source);
      this.publish();
      return Promise.resolve({ accepted: true });
    }
    if (this.mustRelease.size > 0) {
      this.publish();
      return Promise.resolve({ accepted: false, code: 'runtime.motion_locked' });
    }
    // Policy và phiên rollout không lái đế, lift (C5): bỏ.
    if (c.source === 'policy' || this.host.state() === 'rollout' || motion === null) {
      this.publish();
      return Promise.resolve({ accepted: false });
    }
    this.held.set(c.source, { cmd: c, until: Math.min(now + wd, c.t + c.ttlMs) });
    this.watchdog = false;
    if (nz(c).lift && this.lift !== 'ready' && !this.liftWarned) {
      this.liftWarned = true;
      this.error('hal.lift_not_homed', 'lift chưa về gốc');
    }
    const conflict = this.conflict();
    this.publish();
    if (conflict)
      return Promise.resolve({ accepted: false, code: 'runtime.motion_source_conflict' });
    return Promise.resolve({ accepted: true });
  }

  private release(src: Src): void {
    this.held.delete(src);
    this.mustRelease.delete(src);
    this.liftWarned = false;
    this.conflict();
  }

  /** Nhóm xung đột: hai nguồn cùng giữ và cùng có lệnh khác 0 cho cùng nhóm. Trả `true` khi có. */
  private conflict(): boolean {
    const live = this.live();
    let any = false;
    let base = false;
    if (live.length > 1) {
      const [a, b] = live.map(([, c]) => nz(c));
      base = a!.base && b!.base;
      any = base || (a!.lift && b!.lift) || a!.joints.some((j) => b!.joints.includes(j));
    }
    if (any && !this.conflictBase && base) {
      this.error('runtime.motion_source_conflict', 'bàn phím và gamepad cùng lái đế');
    } else if (any && !base && !this.conflictAny) {
      this.error('runtime.motion_source_conflict', 'bàn phím và gamepad cùng lái một nhóm');
    }
    this.conflictBase = base;
    this.conflictAny = any;
    return any;
  }

  private conflictAny = false;

  setMotionConfig(c: MotionConfig): Promise<void> {
    const keys: string[] = [
      ...(Object.values(c.keymap) as string[]),
      ...(c.jog ?? []).map((b) => b.key),
    ];
    const bad =
      new Set(keys).size !== keys.length ||
      c.speedLevels.length === 0 ||
      !(c.resendMs > 0) ||
      c.resendMs > this.watchdogMs() / 3 ||
      (c.jog !== undefined && !(c.jogUnitsPerS !== undefined && c.jogUnitsPerS > 0));
    if (bad) {
      return Promise.reject(
        new RpcError('runtime.invalid_argument', 'cấu hình nguồn lệnh sai', false, {
          field: 'config',
        }),
      );
    }
    this.config = c;
    return Promise.resolve();
  }

  getMotionConfig(): Promise<MotionConfig> {
    return Promise.resolve(this.config);
  }

  getMotion(): Promise<MotionStatus> {
    return Promise.resolve(this.status());
  }

  homeLift(): Promise<void> {
    const st = this.host.state();
    if (st !== 'idle' && st !== 'teleop') {
      return Promise.reject(new RpcError('runtime.invalid_state', `đang ${st}`));
    }
    if (!this.caps?.lift) {
      return Promise.reject(
        new RpcError('runtime.invalid_argument', 'robot không khai lift', false, { field: 'lift' }),
      );
    }
    this.lift = 'homing';
    this.homingUntil = this.host.now() + FAKE_HOMING_MS;
    this.publish();
    return Promise.resolve();
  }

  /**
   * Dừng khẩn, đặt lại, fault: đế về 0; nguồn đang giữ phải nhả (gửi `deadman: false` sau mốc này, hoặc lệnh giữ cuối
   * hết hạn) mới lái lại. Dừng khẩn và fault làm lift mất gốc.
   */
  latch(loseHome: boolean): void {
    for (const [s] of this.live()) this.mustRelease.add(s);
    this.vel = ZERO;
    if (loseHome && this.caps?.lift) {
      this.lift = 'not_homed';
      this.liftTarget = this.heightMm;
    }
    this.publish();
  }

  /** Một tick vòng giả (`dtMs`). */
  tick(dtMs: number): MotionTick {
    const now = this.host.now();
    const dt = dtMs / 1000;
    if (this.lift === 'homing' && now >= this.homingUntil) {
      this.lift = 'ready';
      this.heightMm = this.caps?.lift?.minMm ?? 0;
      this.liftTarget = this.heightMm;
    }
    // Hết hạn: nguồn coi như nhả (cả khi đang chờ nhả); nguồn vừa hết hạn mà đang giữ: watchdog.
    for (const [s, h] of [...this.held]) {
      if (now <= h.until) continue;
      this.held.delete(s);
      this.mustRelease.delete(s);
      if (h.cmd.deadman && !this.watchdog) {
        this.watchdog = true;
        this.error('hal.base_watchdog', `mất lệnh ${this.watchdogMs()} ms, đế đã dừng`, {
          source: s,
        });
      }
    }
    this.conflict();
    const live = this.mustRelease.size > 0 || this.host.sessionMotion() === null ? [] : this.live();
    const cmd = live.length > 0 ? live[live.length - 1]![1] : null;
    // Đế: kẹp theo trần, co cùng tỉ lệ cả ba thành phần, dốc gia tốc.
    let want = ZERO;
    const ceil = this.baseLocked() === false ? this.ceiling() : null;
    if (cmd?.base && ceil) {
      const lin = Math.hypot(cmd.base.x, cmd.base.y);
      const ang = Math.abs(cmd.base.theta);
      const k = Math.min(
        1,
        lin > 0 ? ceil.linearMps / lin : 1,
        ang > 0 ? ceil.angularDps / ang : 1,
      );
      want = { x: cmd.base.x * k, y: cmd.base.y * k, theta: cmd.base.theta * k };
    }
    const step = this.caps?.base?.limits[0];
    const la = (step?.linearAccelMps2 ?? 1) * dt;
    const aa = (step?.angularAccelDps2 ?? 180) * dt;
    const ramp = (v: number, w: number, a: number) =>
      Math.abs(w - v) <= a ? w : v + Math.sign(w - v) * a;
    this.vel = {
      x: ramp(this.vel.x, want.x, la),
      y: ramp(this.vel.y, want.y, la),
      theta: ramp(this.vel.theta, want.theta, aa),
    };
    // Lift: tốc độ → đích tuyệt đối, kẹp biên, không vượt độ cao đọc quá maxLeadMm, bước mỗi tick.
    const L = this.caps?.lift;
    const liftCmd = this.conflictAny ? 0 : (cmd?.liftMmPerS ?? 0);
    if (L && this.lift === 'ready' && liftCmd !== 0) {
      const t = this.liftTarget + liftCmd * dt;
      const lead = Math.min(this.heightMm + L.maxLeadMm, Math.max(this.heightMm - L.maxLeadMm, t));
      this.liftTarget = Math.min(L.maxMm, Math.max(L.minMm, lead));
    }
    if (L && this.lift === 'ready') {
      const d = this.liftTarget - this.heightMm;
      this.heightMm += Math.sign(d) * Math.min(Math.abs(d), L.stepMmPerTick);
    }
    this.publish();
    return {
      base: this.vel,
      liftMm: this.heightMm,
      jog: this.conflictAny ? {} : (cmd?.joints ?? {}),
    };
  }
}
