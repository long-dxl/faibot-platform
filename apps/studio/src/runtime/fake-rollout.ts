// SPDX-License-Identifier: Apache-2.0
// Phần C5 rollout (`RuntimeRolloutApi`, PLAN 3.12 mục 1) của `FakeRuntime` (bản giả, chỉ dựng khi
// `VITE_STUDIO_RUNTIME=fake`): nạp policy theo đủ pha (`session`, `warmup`, `self_test`, `ready`) với chữ ký đọc
// từ Cache Storage mà main đã tải (không gọi mạng), chạy rollout với hàng đợi action giả lập (cụm `chunkSize`, xin
// cụm mới khi còn `lowWaterSteps`). Không có cổng policy hay cổng camera: dùng để thử màn Chạy và lớp an toàn
// trên twin, không đo được trễ suy luận thật.
import type {
  ContractError,
  PolicyLoadRequest,
  PolicySpec,
  PolicyStatus,
  RolloutStatus,
  RuntimeRolloutApi,
  SessionState,
} from '@faibotic/contracts';
import { POLICY_OPEN_TIMEOUT_MS } from './control-timeouts.ts';
import { RpcError } from './rpc-error.ts';
import type { ControlEvents } from './session.ts';

type Emit = <K extends keyof ControlEvents>(event: K, payload: ControlEvents[K]) => void;

/** Đồng hồ và hẹn giờ của bản giả. */
export interface RolloutTimers {
  now(): number;
  every(ms: number, fn: () => void): () => void;
}

/** Phần `FakeRuntime` mà rollout cần. */
export interface RolloutHost {
  state(): SessionState;
  /** Kiểm follower và vào `rollout` như `startTeleop`; ném lỗi có mã khi không vào được. */
  enter(fps: number): void;
}

/** Đọc chữ ký policy đã có trong cache (main tải); không có thì ném `policy.load_failed` `not_cached`. */
export type SpecReader = (repo: string, revision: string) => Promise<PolicySpec>;

const SHA = /^[0-9a-f]{40}$/;
/** Thời gian mỗi pha nạp giả (ms). */
const PHASE_MS = 150;
/** Trễ giả của một lần xin cụm (ms). */
const INFER_MS = 60;
/** Chu kỳ kiểm hạn nạp (ms). */
const DEADLINE_CHECK_MS = 250;
/** Phát `runtime.rollout` tối đa 2 Hz. */
const STATUS_MS = 500;

/** Rollout giả của `FakeRuntime`. */
export class FakeRollout implements RuntimeRolloutApi {
  private policy: PolicyStatus;
  private status: RolloutStatus | null = null;
  private loading: { cancel: () => void } | null = null;
  private run: { stop: () => void; lastEmit: number } | null = null;

  constructor(
    private readonly emit: Emit,
    private readonly timers: RolloutTimers,
    private readonly host: RolloutHost,
    private readonly readSpec: SpecReader,
    /** Hạn nạp như runtime thật (`openTimeoutMs` của cổng policy): quá hạn thì huỷ, báo `policy.timeout`. */
    private readonly openTimeoutMs: number = POLICY_OPEN_TIMEOUT_MS,
  ) {
    this.policy = this.empty();
  }

  private empty(): PolicyStatus {
    return { phase: 'empty', t: this.timers.now(), repo: null, revision: null };
  }

  private setPolicy(p: PolicyStatus): void {
    this.policy = p;
    this.emit('runtime.policy', p);
  }

  /** Spec đã nạp (khi `ready`). */
  get spec(): PolicySpec | null {
    return this.policy.phase === 'ready' ? (this.policy.spec ?? null) : null;
  }

  /** Đang chạy (pha `priming` hoặc `running`). */
  get active(): boolean {
    return this.run !== null;
  }

  async loadPolicy(p: PolicyLoadRequest): Promise<PolicyStatus> {
    if (this.host.state() !== 'idle') {
      throw new RpcError('runtime.invalid_state', `loadPolicy chỉ khi idle (${this.host.state()})`);
    }
    if (!SHA.test(p.revision)) {
      throw new RpcError('runtime.invalid_argument', 'revision phải là mã commit 40 hex');
    }
    const cur = this.policy;
    if (cur.repo === p.repo && cur.revision === p.revision && cur.phase !== 'failed') return cur;
    if (cur.phase !== 'empty' && cur.phase !== 'failed') {
      throw new RpcError('policy.busy', 'đã nạp model khác; unloadPolicy trước');
    }
    let cancelled = false;
    let timedOut = false;
    // Huỷ (`unloadPolicy`) trả lời ngay, kể cả khi đang chờ đọc chữ ký.
    let abort: (e: RpcError) => void = () => undefined;
    const aborted = new Promise<never>((_, reject) => (abort = reject));
    aborted.catch(() => undefined);
    this.loading = {
      cancel: () => {
        cancelled = true;
        abort(new RpcError('policy.aborted', 'đã huỷ nạp'));
      },
    };
    const base = { repo: p.repo, revision: p.revision };
    const halted = (): void => {
      if (cancelled) throw new RpcError('policy.aborted', 'đã huỷ nạp');
      if (timedOut) throw new RpcError('policy.timeout', 'đã quá hạn nạp');
    };
    const step = async (phase: PolicyStatus['phase']): Promise<void> => {
      halted();
      this.setPolicy({ phase, t: this.timers.now(), ...base });
      await new Promise<void>((resolve) => {
        const stop = this.timers.every(PHASE_MS, () => {
          stop();
          resolve();
        });
      });
      halted();
    };
    const work = async (): Promise<PolicyStatus> => {
      await step('session');
      const spec = await this.readSpec(p.repo, p.revision);
      await step('warmup');
      await step('self_test');
      halted();
      const ready: PolicyStatus = {
        phase: 'ready',
        t: this.timers.now(),
        ...base,
        spec,
        selfTest: { p95Ms: INFER_MS, warmupMs: PHASE_MS, runs: 3, thresholdMs: 1000 / spec.fps },
      };
      this.setPolicy(ready);
      return ready;
    };
    // Hạn nạp như cổng policy thật: quá hạn thì bỏ lần nạp và báo `policy.timeout` (kèm `cmd`, `timeoutMs`).
    const t0 = this.timers.now();
    const limit = this.openTimeoutMs;
    let stopDeadline: () => void = () => undefined;
    const deadline = new Promise<never>((_, reject) => {
      stopDeadline = this.timers.every(DEADLINE_CHECK_MS, () => {
        if (this.timers.now() - t0 < limit) return;
        stopDeadline();
        timedOut = true;
        reject(
          new RpcError('policy.timeout', `open quá ${limit} ms`, true, {
            cmd: 'open',
            timeoutMs: limit,
          }),
        );
      });
    });
    deadline.catch(() => undefined);
    try {
      const running = work();
      running.catch(() => undefined);
      return await Promise.race([running, deadline, aborted]);
    } catch (e) {
      if (cancelled) {
        this.policy = this.empty();
        throw e;
      }
      const err: ContractError =
        e instanceof RpcError
          ? { code: e.code, message: e.message, ...(e.detail ? { detail: e.detail } : {}) }
          : { code: 'policy.load_failed', message: String(e) };
      this.setPolicy({ phase: 'failed', t: this.timers.now(), ...base, error: err });
      throw new RpcError(err.code, err.message, err.code === 'policy.timeout', err.detail);
    } finally {
      stopDeadline();
      this.loading = null;
    }
  }

  unloadPolicy(): Promise<void> {
    if (this.run !== null) return Promise.reject(new RpcError('runtime.busy', 'đang rollout'));
    this.loading?.cancel();
    this.loading = null;
    this.setPolicy(this.empty());
    return Promise.resolve();
  }

  getPolicy(): Promise<PolicyStatus> {
    return Promise.resolve(this.policy);
  }

  getRollout(): Promise<RolloutStatus | null> {
    return Promise.resolve(this.status);
  }

  startRollout(p: { readonly task?: string }): Promise<RolloutStatus> {
    if (this.host.state() !== 'idle') {
      throw new RpcError(
        'runtime.invalid_state',
        `startRollout chỉ từ idle (${this.host.state()})`,
      );
    }
    const spec = this.spec;
    if (spec === null) throw new RpcError('policy.not_loaded', 'chưa nạp policy');
    if (spec.needsTask && (p.task ?? '').trim() === '') {
      throw new RpcError('runtime.invalid_argument', 'policy cần task');
    }
    this.host.enter(spec.fps);
    const t0 = this.timers.now();
    const period = 1000 / spec.fps;
    const lowWater = Math.max(spec.chunkSize - spec.nActionSteps, Math.ceil(INFER_MS / period) + 2);
    let s: RolloutStatus = {
      phase: 'priming',
      t: t0,
      tick: 0,
      queue: 0,
      minQueue: null,
      starvedTicks: 0,
      actionTicks: 0,
      primingTicks: 0,
      lowWaterSteps: lowWater,
      inferences: 1,
      chunks: 0,
      droppedSteps: 0,
      staleChunks: 0,
      failures: 0,
      inferP95Ms: null,
      lastError: null,
    };
    this.status = s;
    this.emit('runtime.rollout', s);
    let lastTick = 0;
    let pendingUntil = t0 + INFER_MS;
    const stop = this.timers.every(period, () => {
      const now = this.timers.now();
      const tick = Math.floor((now - t0) / period);
      const steps = Math.max(0, tick - lastTick);
      lastTick = tick;
      let { queue, minQueue, actionTicks, primingTicks, chunks, inferences } = s;
      for (let i = 0; i < steps; i++) {
        if (s.phase === 'priming' && chunks === 0) primingTicks++;
        else if (queue > 0) {
          queue--;
          actionTicks++;
        }
      }
      if (pendingUntil !== 0 && now >= pendingUntil) {
        queue = Math.min(spec.chunkSize, queue + spec.chunkSize);
        chunks++;
        pendingUntil = 0;
      }
      if (chunks > 0) minQueue = minQueue === null ? queue : Math.min(minQueue, queue);
      if (pendingUntil === 0 && queue <= lowWater) {
        pendingUntil = now + INFER_MS;
        inferences++;
      }
      const phase = chunks > 0 ? 'running' : 'priming';
      const changed = phase !== s.phase;
      s = {
        ...s,
        phase,
        t: now,
        tick,
        queue,
        minQueue,
        actionTicks,
        primingTicks,
        chunks,
        inferences,
        inferP95Ms: chunks > 0 ? INFER_MS : null,
      };
      this.status = s;
      if (changed || now - (this.run?.lastEmit ?? 0) >= STATUS_MS) {
        if (this.run) this.run.lastEmit = now;
        this.emit('runtime.rollout', s);
      }
    });
    this.run = { stop, lastEmit: t0 };
    return Promise.resolve(s);
  }

  /** Runtime rời `rollout` (dừng, fault, dừng khẩn): đóng lượt, phát trạng thái cuối. */
  close(error: ContractError | null = null): void {
    const r = this.run;
    if (r === null) return;
    r.stop();
    this.run = null;
    if (this.status !== null) {
      this.status = { ...this.status, phase: 'closed', t: this.timers.now(), lastError: error };
      this.emit('runtime.rollout', this.status);
    }
  }
}
