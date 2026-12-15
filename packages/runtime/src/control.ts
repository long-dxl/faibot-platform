// SPDX-License-Identifier: Apache-2.0
// Một phiên có vòng 30 Hz (teleop, record, rollout). Mỗi tick: đọc leader và follower song song (mỗi
// tay một bus), tính lệnh, qua lớp an toàn, gửi follower. Mọi thao tác bus đi qua mutex của tay và có
// thời hạn, nên bus treo không làm vòng treo; watchdog bắt trường hợp không có lệnh mới.
import type { ArmDevice, ArmRole, ContractError, TickStats } from '@faibotic/contracts';
import type { MotionDriver } from './motion/driver.ts';
import type { MotionIntent } from './motion/sources.ts';
import { wallTime, type Clock } from './clock.ts';
import { isDeviceFault } from './device.ts';
import { failure, isFatalLinkError, toContractError } from './errors.ts';
import { applyJointMap, type CompiledJointMap } from './jointmap.ts';
import type { Mutex } from './mutex.ts';
import type { SafetyFilter } from './safety/filter.ts';
import { ServoMonitor, type ServoTrip } from './safety/servo.ts';
import { Watchdog } from './safety/watchdog.ts';
import { TickLoop, type LoopWindowStats, type ThrottleSignal, type TickInfo } from './scheduler.ts';
import { percentile } from './stats.ts';
import type { ActionSource, RecordTap, RuntimeEmit } from './types.ts';

/** Tay mà vòng lặp dùng. */
export interface LoopArm {
  readonly role: ArmRole;
  readonly device: ArmDevice;
  readonly mutex: Mutex;
}

/**
 * Nguồn lệnh: ghép từ leader (teleop/record; `leader`/`second` là `null` khi bảng không dùng leader đó, cả hai `null`
 * khi bảng chỉ có `motion`) hoặc policy (rollout).
 */
export type CommandSource =
  | {
      readonly kind: 'leader';
      readonly leader: LoopArm | null;
      readonly second?: LoopArm | null;
      readonly map: CompiledJointMap;
    }
  | { readonly kind: 'policy'; readonly source: ActionSource };

/** Phần chuyển động (đế, lift, jog) của một phiên bản gọn. */
export interface LoopMotion {
  readonly driver: MotionDriver;
  /** Ý định của nguồn UI ở tick này. */
  readonly intent: () => MotionIntent;
  /** Sau mỗi tick (cập nhật trạng thái cho UI). */
  readonly afterTick?: () => void;
}

export interface ControlLoopOptions {
  readonly clock: Clock;
  readonly fps: number;
  readonly follower: LoopArm;
  readonly command: CommandSource;
  readonly safety: SafetyFilter;
  readonly emit: RuntimeEmit;
  readonly ioTimeoutMs: number;
  /** Hạn chờ trả lời của bus trong vòng nóng (ms); mốc trip sớm của watchdog tính theo giá trị này. */
  readonly hotIoTimeoutMs: number;
  /** Thời hạn mỗi lần hỏi nguồn lệnh policy (ms); quá hạn thì tick đó không có lệnh mới. */
  readonly sourceTimeoutMs: number;
  readonly uiHz: number;
  readonly statsWindowMs: number;
  readonly jitterLimitMs: number;
  readonly jumpLimitMs: number;
  /** Vòng tự dừng vì lỗi (watchdog, mất thiết bị); gọi đúng một lần. */
  readonly onFault: (e: ContractError) => void;
  readonly onThrottle: (s: ThrottleSignal) => void;
  /** Vị trí follower đọc lúc vào phiên: số đọc "trước" cho khung ghi đầu tiên nếu tick đó mất gói. */
  readonly initialPresent?: Readonly<Record<string, number>>;
  /** Đế, lift, jog (bản gọn); vắng: không có. */
  readonly motion?: LoopMotion | null;
  /** Motor follower mà OVERLOAD chỉ cảnh báo (`ArmCapabilities.stallWarnOnly`). */
  readonly stallWarnOnly?: readonly string[];
  /** Phát trạng thái leader thứ hai (C5 `runtime.second_leader.joints`). */
  readonly emitSecond?: (values: Readonly<Record<string, number>>, t: number) => void;
}

type Io<T> =
  | { readonly ok: true; readonly value: T }
  | {
      readonly ok: false;
      readonly reason: 'busy' | 'timeout' | 'error' | 'skipped';
      readonly error?: ContractError;
    };

const SKIPPED: Io<never> = { ok: false, reason: 'skipped' };

/** Số đọc của một tay cùng byte lỗi của chính gói trả lời đó (`lastStatus` ngay sau `readState`, không IO). */
interface Reading {
  readonly state: Record<string, number>;
  readonly status: Readonly<Record<string, number>>;
}

const readWithStatus = async (d: ArmDevice): Promise<Reading> => {
  const state = await d.readState();
  return { state, status: d.lastStatus() };
};

/** Vòng điều khiển của một phiên. */
export class ControlLoop {
  private readonly o: ControlLoopOptions;
  private readonly loop: TickLoop;
  private readonly watchdog: Watchdog;
  /**
   * Hạn phản hồi follower: được nạp mỗi lần đọc follower thành công. Lệnh vẫn đi mà không đọc được follower (servo
   * im lặng, đứt dây tới một servo, rác liên tục) quá hạn watchdog thì trip giữ vị trí: không được lái tay mù.
   */
  private readonly feedback: Watchdog;
  /** Lỗi đọc follower gần nhất (không chí mạng), để báo đúng nguyên nhân khi mất phản hồi. */
  private lastReadError: ContractError | null = null;
  private readonly uiEvery: number;
  private faulted = false;
  /** Sau khi vòng dừng hẳn: mọi thao tác còn xếp hàng trên mutex bỏ qua, không chạm thiết bị. */
  private ended = false;
  private winOps = 0;
  private winErr = 0;
  private winLatency: number[] = [];
  /** Lệnh giữ vị trí khi watchdog trip (cho test và log). */
  holdSentAt: number | null = null;
  /** Lần hỏi policy trước chưa xong: không hỏi chồng. */
  private sourcePending = false;
  private readonly periodMsValue: number;
  /** Nơi nhận mốc tick và mẫu của phiên `record`; `null` khi không ghi. */
  private tap: RecordTap | null = null;
  /** Số đọc follower thành công gần nhất (để mẫu ghi dùng lại khi tick mất gói). */
  private lastPresent: Readonly<Record<string, number>> | null;
  /** Theo dõi byte lỗi servo (WP-210): follower có thể trip `bus.overheat`, leader chỉ cảnh báo. */
  readonly followerServo: ServoMonitor;
  readonly leaderServo: ServoMonitor | null;
  readonly secondServo: ServoMonitor | null;
  /** Leader thứ hai đã báo rớt (báo một lần tới khi đọc lại được). */
  private secondLost = false;
  /** Đang tạm dừng (về gốc lift giữa phiên): tick không IO, watchdog không chạy. */
  private paused = false;

  constructor(o: ControlLoopOptions) {
    this.o = o;
    const periodMs = 1000 / o.fps;
    this.periodMsValue = periodMs;
    this.lastPresent = o.initialPresent ?? null;
    this.followerServo = new ServoMonitor(o.follower.role, true, new Set(o.stallWarnOnly ?? []));
    this.leaderServo =
      o.command.kind === 'leader' && o.command.leader
        ? new ServoMonitor(o.command.leader.role, false)
        : null;
    this.secondServo =
      o.command.kind === 'leader' && o.command.second
        ? new ServoMonitor(o.command.second.role, false)
        : null;
    this.uiEvery = Math.max(1, Math.ceil(o.fps / o.uiHz));
    this.watchdog = new Watchdog(o.safety.safety.watchdogMs, o.clock.now());
    this.feedback = new Watchdog(o.safety.safety.watchdogMs, o.clock.now());
    this.loop = new TickLoop({
      clock: o.clock,
      fps: o.fps,
      windowMs: o.statsWindowMs,
      jitterLimitMs: o.jitterLimitMs,
      jumpLimitMs: o.jumpLimitMs,
      onTick: (info) => this.tick(info, periodMs),
      onWindow: (s) => this.window(s),
      onThrottle: (s) => this.o.onThrottle(s),
      onError: (e) => this.fault(toContractError(e)),
    });
  }

  get periodMs(): number {
    return this.loop.periodMs;
  }

  /** Bắt đầu vòng và timer watchdog độc lập. */
  start(): void {
    this.watchdog.feed(this.o.clock.now());
    this.feedback.feed(this.o.clock.now());
    this.loop.start();
    void this.watchdogTimer();
  }

  /** Hạn chờ một tick đang chạy dở khi dừng: một chu kỳ cộng ba lần thời hạn thao tác. */
  private get stopDeadlineMs(): number {
    return this.periodMsValue + 3 * Math.max(this.o.ioTimeoutMs, this.o.sourceTimeoutMs);
  }

  /** Chờ `p` tối đa `ms`; trả `true` nếu xong kịp. */
  private async within(p: Promise<unknown>, ms: number): Promise<boolean> {
    const clock = this.o.clock;
    return Promise.race([p.then(() => true), clock.sleepUntil(clock.now() + ms).then(() => false)]);
  }

  /**
   * Dừng vòng; chờ tick đang chạy xong nhưng không quá `stopDeadlineMs` (tick treo thì bỏ, mọi thao
   * tác bus sau đó bị từ chối).
   */
  async stop(): Promise<void> {
    await this.within(this.loop.stop(), this.stopDeadlineMs);
    // Đế đang chạy: servo bánh chế độ vận tốc giữ Goal_Velocity cuối nếu không ai gửi 0. Sau khi vòng dừng, gửi
    // lệnh giữ của bộ lọc chuyển động (đế 0, lift giữ) một lần, trừ khi phiên đã lỗi (trip đã gửi hoặc follower mất).
    const motionHold = this.faulted ? {} : (this.o.motion?.driver.holdAction(null) ?? {});
    if (Object.keys(motionHold).length > 0) {
      const w = await this.io(this.o.follower, (d) => d.sendAction(motionHold), true);
      if (w.ok) this.o.motion?.driver.commit(motionHold);
    }
    this.ended = true;
  }

  /**
   * Dừng khẩn: từ chối ngay mọi thao tác bus chưa chạy (kể cả lệnh đang xếp hàng trên mutex), rồi dừng
   * vòng. Thao tác đang chạy dở vẫn xong (không cắt giữa gói tin). Luôn trả về trong `stopDeadlineMs`.
   */
  async halt(): Promise<void> {
    this.faulted = true;
    this.ended = true;
    await this.within(this.loop.stop(), this.stopDeadlineMs);
  }

  /**
   * Watchdog chạy độc lập với vòng tick, nửa chu kỳ một lần: vòng tick treo (nguồn lệnh treo, lỗi
   * lập trình) vẫn bị bắt. Trip sớm đủ để lệnh giữ vị trí (tối đa một thời hạn ghi) xong trước mốc.
   */
  private async watchdogTimer(): Promise<void> {
    const clock = this.o.clock;
    const step = this.periodMsValue / 2;
    while (!this.faulted && !this.ended) {
      await clock.sleepUntil(clock.now() + step);
      if (this.faulted || this.ended) return;
      if (this.paused) continue;
      if (this.watchdog.expired(clock.now(), step + this.o.ioTimeoutMs)) {
        await this.trip(
          {
            code: 'runtime.watchdog',
            message: `không có lệnh mới tới follower trong ${this.watchdog.timeout} ms`,
          },
          null,
          false,
        );
        return;
      }
    }
  }

  /** Hỏi policy có thời hạn; treo hoặc quá hạn thì `null` (không có lệnh mới, watchdog lo phần sau). */
  private async askSource(
    source: ActionSource,
    obs: Parameters<ActionSource>[0],
  ): Promise<Record<string, number> | null> {
    if (this.sourcePending) return null;
    this.sourcePending = true;
    const p = Promise.resolve()
      .then(() => source(obs))
      .finally(() => {
        this.sourcePending = false;
      });
    const clock = this.o.clock;
    const r = await Promise.race([
      p.then(
        (v) => ({ v }),
        (e: unknown) => ({ e }),
      ),
      clock.sleepUntil(clock.now() + this.o.sourceTimeoutMs).then(() => null),
    ]);
    if (r === null) return null;
    if ('e' in r) throw r.e;
    return r.v;
  }

  /** Đổi watchdog khi `setSafety` giữa phiên. */
  setWatchdogMs(ms: number): void {
    this.watchdog.setTimeout(ms);
    this.feedback.setTimeout(ms);
  }

  /**
   * Gắn hoặc gỡ nơi nhận của phiên `record` (đồng bộ). Gỡ giữa tick thì tick đó không có mẫu; mốc đầu tick đã
   * gửi thì recorder bỏ (hợp đồng `record-link`).
   */
  setRecordTap(tap: RecordTap | null): void {
    this.tap = tap;
  }

  private async io<T>(
    arm: LoopArm,
    fn: (d: ArmDevice) => Promise<T>,
    wait = false,
  ): Promise<Io<T>> {
    const guarded = (): Promise<T> => {
      if (this.ended) return Promise.reject(new Error('phiên đã kết thúc'));
      return fn(arm.device);
    };
    const p = wait ? arm.mutex.run(guarded) : arm.mutex.tryRun(guarded);
    this.winOps++;
    if (p === null) {
      this.winErr++;
      return { ok: false, reason: 'busy' };
    }
    const settled = p.then(
      (value): Io<T> => ({ ok: true, value }),
      (e: unknown): Io<T> => {
        const error = toContractError(e);
        // Bus bị chốt dừng khẩn: vòng đang dừng, thao tác này coi như bỏ lượt, không phải lỗi thiết bị.
        if (error.code === 'bus.halted') return { ok: false, reason: 'skipped' };
        return { ok: false, reason: 'error', error };
      },
    );
    const clock = this.o.clock;
    const timeout = clock
      .sleepUntil(clock.now() + this.o.ioTimeoutMs)
      .then((): Io<T> => ({ ok: false, reason: 'timeout' }));
    const r = await Promise.race([settled, timeout]);
    if (!r.ok) this.winErr++;
    return r;
  }

  private emitJoints(role: ArmRole, values: Readonly<Record<string, number>>): void {
    this.o.emit('runtime.joints', { role, t: wallTime(this.o.clock), values: { ...values } });
  }

  /**
   * Tạm dừng vòng để chạy `fn` độc chiếm bus follower (về gốc lift giữa `teleop`): gửi đế 0 trước, tick trong lúc dừng
   * không IO; watchdog 200 ms không xét lúc tạm dừng có chủ đích, thay bằng hạn `maxMs` của cả lần tạm dừng. Quá hạn
   * (thiết bị treo, không tự báo lỗi): phiên lỗi `hal.lift_homing_timeout` (không gửi lệnh giữ: bus đang bị chiếm), ném
   * lỗi đó. Xong thì nạp lại watchdog và đặt lại đích lift. Lỗi của `fn` ném lại.
   */
  async pauseFor<T>(fn: (d: ArmDevice) => Promise<T>, maxMs: number): Promise<T> {
    this.paused = true;
    const clock = this.o.clock;
    try {
      const m = this.o.motion;
      const run = this.o.follower.mutex.run(async () => {
        if (this.ended) throw new Error('phiên đã kết thúc');
        if (m) {
          const zero: Record<string, number> = {};
          for (const k of m.driver.plan.baseKeys ?? []) zero[k] = 0;
          if (Object.keys(zero).length > 0) {
            await this.o.follower.device.sendAction(zero);
            m.driver.commit(zero);
          }
        }
        return fn(this.o.follower.device);
      });
      run.catch(() => undefined);
      const TIMEOUT = Symbol('timeout');
      const r = await Promise.race([
        run,
        clock.sleepUntil(clock.now() + maxMs).then(() => TIMEOUT),
      ]);
      if (r === TIMEOUT) {
        const err = failure('hal.lift_homing_timeout', `tạm dừng vòng quá ${maxMs} ms`, {
          timeoutMs: maxMs,
          paused: true,
        });
        // Thao tác treo vẫn giữ bus: mọi thao tác xếp hàng sau đó bị từ chối, không chạm thiết bị.
        this.ended = true;
        this.fault(err.error);
        throw err;
      }
      return r as T;
    } finally {
      this.o.motion?.driver.resetLift();
      this.watchdog.feed(clock.now());
      this.feedback.feed(clock.now());
      this.paused = false;
    }
  }

  private async tick(info: TickInfo, periodMs: number): Promise<void> {
    if (this.faulted || this.paused) return;
    const clock = this.o.clock;
    const t0 = clock.now();

    // Tick dậy quá muộn (máy ngủ, tab đóng băng): không có lệnh mới đã quá hạn watchdog.
    if (this.watchdog.expired(t0)) {
      await this.trip(
        { code: 'runtime.watchdog', message: 'không có lệnh mới quá hạn watchdog' },
        null,
        false,
      );
      return;
    }
    if (this.feedback.expired(t0)) {
      await this.trip(this.feedbackError(t0), null, false);
      return;
    }

    // Mốc đầu tick cho recorder, trước mọi IO bus của tick (recorder xin khung camera ≤ t ngay).
    const tickT = clock.timeOrigin + info.start;
    this.tap?.tick(info.index, tickT);

    const cmd = this.o.command;
    const primary = cmd.kind === 'leader' ? cmd.leader : null;
    const second = cmd.kind === 'leader' ? (cmd.second ?? null) : null;
    const [lr, sr, fr] = await Promise.all([
      primary ? this.io(primary, readWithStatus) : Promise.resolve(SKIPPED),
      second ? this.io(second, readWithStatus) : Promise.resolve(SKIPPED),
      this.io(this.o.follower, readWithStatus),
    ]);
    if (this.faulted) return;
    const present = fr.ok ? fr.value.state : null;
    if (fr.ok) {
      this.feedback.feed(t0);
      this.lastReadError = null;
    } else if (fr.error) this.lastReadError = fr.error;
    const leaderState = lr.ok ? lr.value.state : null;
    const secondState = sr.ok ? sr.value.state : null;
    if (present) this.lastPresent = present;
    const ui = info.index % this.uiEvery === 0;
    if (ui && present) this.emitJoints(this.o.follower.role, present);
    if (ui && leaderState && primary) this.emitJoints(primary.role, leaderState);
    if (ui && secondState) this.o.emitSecond?.({ ...secondState }, wallTime(clock));

    // Mất thiết bị, hoặc thiết bị tự chốt lỗi (lệch cặp, tự tắt torque): `fault` ngay ở tick này. Lỗi của
    // follower thì không gửi lệnh giữ vị trí (servo đã tắt torque không được ra lệnh lại).
    if (!fr.ok && fr.error && (isFatalLinkError(fr.error) || isDeviceFault(fr.error))) {
      await this.trip(fr.error, present, true);
      return;
    }
    if (!lr.ok && lr.error && (isFatalLinkError(lr.error) || isDeviceFault(lr.error))) {
      await this.trip(lr.error, present, false);
      return;
    }
    // Leader thứ hai rớt: không dừng phiên; tay nó lái giữ goal cuối (bỏ dòng của nó), báo một lần.
    if (!sr.ok && sr.error && (isFatalLinkError(sr.error) || isDeviceFault(sr.error))) {
      if (!this.secondLost) {
        this.secondLost = true;
        this.o.emit('runtime.error', {
          ...sr.error,
          detail: { ...sr.error.detail, role: 'second_leader', action: 'hold' },
        });
      }
    } else if (sr.ok) this.secondLost = false;

    // Byte lỗi servo (WP-210): chỉ lần đọc thành công mới được tính. Leader chỉ cảnh báo.
    if (lr.ok && this.leaderServo) this.watchServo(this.leaderServo, lr.value.status, t0);
    if (sr.ok && this.secondServo) this.watchServo(this.secondServo, sr.value.status, t0);
    if (fr.ok) {
      // Trip sớm như watchdog: quyết định kế tiếp ở tick sau, cộng một lần đọc và một lần ghi lệnh giữ.
      const horizon = periodMs + 2 * this.o.hotIoTimeoutMs;
      const bad = this.watchServo(this.followerServo, fr.value.status, t0, horizon);
      if (bad) {
        const what = bad.code === 'bus.overheat' ? 'quá nhiệt' : 'quá tải';
        await this.trip(
          {
            code: bad.code,
            message: `servo ${bad.motor} của follower báo ${what} liên tục ${Math.round(bad.sinceMs)} ms`,
            detail: {
              role: this.o.follower.role,
              motor: bad.motor,
              sinceMs: Math.round(bad.sinceMs),
              reads: bad.reads,
            },
          },
          present,
          false,
        );
        return;
      }
    }

    let target: Record<string, number> | null = null;
    /** Có nguồn lệnh tay (leader hoặc policy): watchdog 200 ms chỉ được nạp khi nguồn đó có lệnh mới. */
    let armSource = true;
    if (cmd.kind === 'leader') {
      armSource = cmd.map.rules.length > 0;
      if (!armSource) target = {};
      else if (!cmd.map.needsPrimary || leaderState)
        target = applyJointMap(cmd.map, leaderState, secondState);
    } else {
      target = await this.askSource(cmd.source, {
        index: info.index,
        t: wallTime(clock),
        follower: present,
      });
    }
    if (this.faulted) return;

    // Đế, lift, jog (bản gọn): lệnh tay của policy hay leader không bao giờ chạm trục đế và lift (ML.13).
    const motion = this.o.motion ?? null;
    let motionAction: Record<string, number> = {};
    let armTarget: Record<string, number> | null = target;
    if (motion) {
      const mt = motion.driver.tick(motion.intent(), present, this.o.safety.lastGoal());
      motionAction = mt.action;
      const drop = new Set(motion.driver.motionKeys());
      const arm: Record<string, number> = {};
      for (const [k, v] of Object.entries(target ?? {})) if (!drop.has(k)) arm[k] = v;
      Object.assign(arm, mt.jog);
      armTarget = target === null && Object.keys(mt.jog).length === 0 ? null : arm;
    }

    let sent = false;
    const safe = armTarget ? this.o.safety.filter(armTarget, present) : null;
    const action = { ...(safe?.action ?? {}), ...motionAction };
    if (Object.keys(action).length > 0) {
      const w = await this.io(this.o.follower, (d) => d.sendAction(action));
      if (w.ok) {
        if (safe) this.o.safety.commit(safe.action);
        motion?.driver.commit(action);
        sent = true;
        const now = clock.now();
        if (target !== null || !armSource) this.watchdog.feed(now);
        if (cmd.kind === 'leader' && armSource && target !== null) this.winLatency.push(now - t0);
      } else if (w.error && (isFatalLinkError(w.error) || isDeviceFault(w.error))) {
        await this.trip(w.error, present, true);
        return;
      }
    }
    if (this.faulted) return;
    motion?.afterTick?.();

    // Đúng một mẫu mỗi tick lúc `record` (PLAN 3.7 điểm 1): mất gói thì bên ghi dùng lại số đọc trước / goal cuối.
    this.tap?.sample({
      tick: info.index,
      t: tickT,
      present,
      lastPresent: this.lastPresent,
      sent,
      goal: motion
        ? { ...this.o.safety.lastGoal(), ...motion.driver.lastSent() }
        : this.o.safety.lastGoal(),
    });

    // Trip sớm để việc giữ vị trí xong trước mốc watchdog: nếu đợi tới tick sau thì muộn nhất là
    // hạn tick sau + một lần đọc hết hạn nóng + một lần ghi lệnh giữ (PLAN 3.6 mục 7). Ở 30 Hz, hạn nóng
    // 12 ms: chịu được 3 tick liền không có lệnh.
    const now = clock.now();
    const horizon = t0 + periodMs + 2 * this.o.hotIoTimeoutMs - now;
    if (this.watchdog.expired(now, horizon)) {
      await this.trip(
        {
          code: 'runtime.watchdog',
          message: `không có lệnh mới tới follower trong ${this.watchdog.timeout} ms`,
        },
        present,
        false,
      );
      return;
    }
    // Cùng mốc cho phản hồi: lệnh đi được mà không đọc được follower thì không lái tiếp quá hạn watchdog.
    if (this.feedback.expired(now, horizon))
      await this.trip(this.feedbackError(now), present, false);
  }

  /**
   * Lỗi khi mất phản hồi follower: mã của lần đọc hỏng gần nhất (thường `bus.timeout` kèm `detail.missing` là ID servo
   * im lặng), hoặc `bus.timeout` nếu lần đọc chỉ quá hạn; `detail.reason = 'no_feedback'`.
   */
  private feedbackError(now: number): ContractError {
    const e = this.lastReadError;
    const ms = Math.round(now - this.feedback.lastFedAt);
    return {
      code: e?.code ?? 'bus.timeout',
      message: `không đọc được follower ${ms} ms (${e?.message ?? 'quá hạn'}); đã giữ vị trí`,
      detail: {
        ...e?.detail,
        role: this.o.follower.role,
        reason: 'no_feedback',
        sinceMs: ms,
      },
    };
  }

  /** Cho một lần đọc vào bộ theo dõi, phát `runtime.servo` khi cảnh báo đổi; trả yêu cầu trip nếu có. */
  private watchServo(
    m: ServoMonitor,
    status: Readonly<Record<string, number>>,
    now: number,
    horizonMs = 0,
  ): ServoTrip | null {
    const r = m.observe(status, now, wallTime(this.o.clock), horizonMs);
    for (const w of r.warnings) this.o.emit('runtime.servo', w);
    return r.trip;
  }

  /**
   * Watchdog, mất thiết bị hoặc quá nhiệt kéo dài: gửi lệnh giữ vị trí (goal = vị trí hiện tại, hoặc goal cuối nếu không
   * đọc được) nếu follower còn với tới, báo lỗi, dừng vòng. Torque giữ nguyên (tắt torque làm tay rơi);
   * follower mất kết nối thì servo tự giữ goal cuối đã nhận, vốn chỉ cách goal trước một bước đã giới hạn.
   * `noHold`: follower mất kết nối hoặc tự chốt lỗi (`isDeviceFault`), không gửi gì thêm tới nó.
   */
  private async trip(
    error: ContractError,
    present: Readonly<Record<string, number>> | null,
    noHold: boolean,
  ): Promise<void> {
    if (this.faulted) return;
    this.faulted = true;
    if (!noHold) {
      const hold = present ?? this.o.safety.lastGoal();
      const keys = Object.keys(this.o.safety.lastGoal());
      const action: Record<string, number> = {};
      for (const k of keys) {
        const v = hold[k];
        if (v !== undefined) action[k] = v;
      }
      // Đế 0 (không bao giờ "giữ" vận tốc đọc được), lift giữ độ cao đọc.
      const motionHold = this.o.motion?.driver.holdAction(present) ?? {};
      if (Object.keys(action).length > 0 || Object.keys(motionHold).length > 0) {
        const safe = this.o.safety.filter(action, present);
        const all = { ...safe.action, ...motionHold };
        const w = await this.io(this.o.follower, (d) => d.sendAction(all), true);
        if (w.ok) {
          this.o.safety.commit(safe.action);
          this.o.motion?.driver.commit(motionHold);
          this.holdSentAt = this.o.clock.now();
        }
      }
    }
    this.fault(error);
  }

  private fault(error: ContractError): void {
    this.faulted = true;
    void this.loop.stop().then(() => {
      this.ended = true;
    });
    this.o.onFault(error);
  }

  private window(s: LoopWindowStats): void {
    const stats: TickStats = {
      hz: s.hz,
      jitterP95Ms: s.jitterP95Ms,
      busErrorRate: this.winOps === 0 ? 0 : this.winErr / this.winOps,
      latencyP95Ms:
        this.o.command.kind === 'leader' && this.winLatency.length > 0
          ? percentile(this.winLatency, 0.95)
          : null,
      missedDeadlines: s.missedDeadlines,
    };
    this.winOps = 0;
    this.winErr = 0;
    this.winLatency = [];
    this.o.emit('runtime.tick', stats);
  }
}
