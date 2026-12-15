// SPDX-License-Identifier: Apache-2.0
// Chế độ rollout (WP-504): nối `PolicyRuntime` (C11) vào vòng 30 Hz qua hàng đợi action duy nhất của runtime.
// Bộ này chỉ là một `ActionSource` của `ControlLoop`: mỗi tick trả đúng một lệnh lấy từ hàng đợi (đồng bộ,
// không chờ policy), còn suy luận chạy nền khi hàng đợi xuống tới ngưỡng. Lệnh trả về vẫn đi qua lớp an toàn
// của vòng (giới hạn bước, kẹp biên, watchdog, quá nhiệt, dừng khẩn) như lệnh từ leader; ở đây không có đường
// nào ghi thẳng xuống thiết bị.
//
// Hàng đợi cạn (policy chậm hoặc lỗi) thì tick đó không có lệnh mới: servo giữ goal cuối, watchdog của vòng
// trip sau `watchdogMs` và runtime vào `fault` (giữ vị trí rồi tắt torque theo hạn giữ). Policy lỗi liên tiếp
// quá `maxConsecutiveFailures`, hoặc lỗi không làm lại được, thì tick kế tiếp ném lỗi `policy.*` để vòng vào
// `fault` với đúng mã đó thay vì chờ watchdog. Lỗi ảnh camera (nguồn ảnh báo lỗi, ảnh sai, hoặc lấy ảnh quá
// hạn) là mất cảm biến: tick kế tiếp ném `camera.*` ngay lần đầu, không chạy tiếp các bước đã suy luận (dừng
// loại 1, IEC 60204-1).
import type {
  ActionChunk,
  ContractError,
  RolloutPhase,
  RolloutStatus,
  ImageRgb8,
  Observation,
  PolicyCameraSpec,
  PolicyRuntime,
  PolicySpec,
} from '@faibotic/contracts';
import {
  POLICY_CHUNK_INFER_TIMEOUT_FRACTION,
  POLICY_CHUNK_INFER_TIMEOUT_MAX_MS,
  POLICY_INFER_TIMEOUT_MS,
} from '@faibotic/contracts';
import { wallTime, type Clock } from '../clock.ts';
import { RuntimeFailure, failure, toContractError } from '../errors.ts';
import { percentile } from '../stats.ts';
import type { ActionSource } from '../types.ts';
import { ActionQueue } from './queue.ts';

/** Yêu cầu khung ảnh cho một lần suy luận. */
export interface RolloutImageRequest {
  readonly tick: number;
  /** Mốc của quan sát (`timeOrigin + now`, ms): lấy khung mới nhất có mốc ≤ giá trị này. */
  readonly tMs: number;
  readonly cameras: readonly PolicyCameraSpec[];
  readonly signal: AbortSignal;
}

/**
 * Nguồn ảnh của rollout: trả đủ mọi camera trong `cameras`, đã resize đúng cỡ và đổi sang RGB8 (C11). Ở
 * control.worker, điểm ghép nối tới camera.worker; trong test là camera giả.
 */
export type RolloutImageSource = (
  req: RolloutImageRequest,
) => Promise<Readonly<Record<string, ImageRgb8>>>;

/** Tuỳ chọn rollout. Các số mặc định là ngưỡng tạm, chưa đo trên kit. */
export interface RolloutOptions {
  readonly policy: PolicyRuntime;
  /** Bắt buộc khi `PolicySpec.cameras` không rỗng. */
  readonly images?: RolloutImageSource;
  /** Câu lệnh của episode; bắt buộc khi `PolicySpec.needsTask`. */
  readonly task?: string;
  /**
   * Xin cụm mới khi số bước còn lại (tính cả tick hiện tại) ≤ ngưỡng này. Bỏ trống thì tự tính:
   * `max(chunkSize − nActionSteps, ceil(trễ suy luận lớn nhất gần đây / chu kỳ) + 2)`, kẹp trong
   * `[1, chunkSize − 1]`. Policy trong trình duyệt (`kind = 'onnx-web'`) thêm sàn `ceil(H / chu kỳ) + 2`: lần
   * suy luận nào xong trong hạn `H` cũng tới trước khi hàng đợi cạn (ADR 0013, sửa 25/11).
   */
  readonly lowWaterSteps?: number;
  /**
   * Hạn mỗi lần suy luận `H`, gồm lấy ảnh (ms); quá hạn thì huỷ (`signal`) và tính là lỗi `policy.timeout`.
   * Bỏ trống thì `rolloutInferTimeoutMs(spec, policy.kind)`: 1000 ms cho bridge, policy giả; theo chu kỳ cụm
   * cho policy trong trình duyệt. Không phải hạn lệnh điều khiển hay watchdog.
   */
  readonly inferTimeoutMs?: number;
  /**
   * Hạn chờ cụm đầu tiên (ms), mặc định 3000. Trong lúc chờ, follower giữ vị trí đọc được ở tick đầu (lệnh
   * vẫn qua lớp an toàn); quá hạn thì ném `policy.timeout`, vòng vào `fault`.
   */
  readonly firstChunkTimeoutMs?: number;
  /** Số lần suy luận lỗi liên tiếp tối đa trước khi dừng rollout bằng lỗi đó. Mặc định 3. */
  readonly maxConsecutiveFailures?: number;
  /** Nhận trạng thái khi pha đổi, tối đa `ROLLOUT_EVENT_HZ` lúc chạy, và một lần cuối khi đóng (`runtime.rollout`). */
  readonly onStatus?: (s: RolloutStats) => void;
}

/**
 * Trạng thái một lượt rollout: đúng `RolloutStatus` của hợp đồng (C5 rollout) cộng số đếm riêng của runtime.
 * Thêm trường thì đề xuất vào hợp đồng trước.
 */
export interface RolloutStats extends RolloutStatus {
  /**
   * Số lần policy trả `policy.busy` ngay sau khi chính rollout huỷ một lần suy luận quá hạn (phía policy còn
   * chạy nốt lần bị huỷ). Không tính vào `failures` hay số lỗi liên tiếp; nếu policy không bao giờ rảnh lại thì
   * hàng đợi cạn và watchdog vẫn đưa vào `fault`.
   */
  readonly busyAfterCancel: number;
}

/** Tần số tối đa của `runtime.rollout` lúc `priming`, `running` (Hz). */
export const ROLLOUT_EVENT_HZ = 2;

/**
 * Trần cỡ ảnh mỗi camera mà policy được khai (ngưỡng tạm, Full HD RGB8 ≈ 6,2 MB): mỗi lần xin cụm, ảnh đi qua
 * cổng camera và cổng policy; model khai cỡ lớn hơn bị từ chối lúc nạp (`policy.unsupported_model`,
 * `reason: image_too_large`).
 */
export const MAX_IMAGE_BYTES = 1920 * 1080 * 3;

/** Các giá trị mặc định (ngưỡng tạm). `inferTimeoutMs`: `H` của policy bridge, policy giả, policy từng bước. */
export const ROLLOUT_DEFAULTS = {
  inferTimeoutMs: POLICY_INFER_TIMEOUT_MS,
  firstChunkTimeoutMs: 3000,
  maxConsecutiveFailures: 3,
} as const;

const LATENCY_WINDOW = 50;

/**
 * Hạn mỗi lần suy luận `H` (ms) theo loại policy (ADR 0013, sửa 25/11). Policy dạng cụm chạy trong trình duyệt
 * (`onnx-web`, ACT bằng WebGPU hoặc wasm): `clamp(chunkSize / fps × 0,5, 1000, 2000)`, làm tròn xuống ms; ACT
 * SO-101 100 bước ở 30 Hz là 1666 ms. Policy qua bridge (`remote`) và policy giả giữ 1000 ms. Cụm ngắn
 * (≤ 2 s, kể cả policy từng bước) ra đúng 1000 ms. Cùng công thức với `chunkInferTimeoutMs` của
 * `@faibotic/policy` (ngưỡng tự kiểm), có test đối chiếu.
 */
export function rolloutInferTimeoutMs(
  spec: Pick<PolicySpec, 'chunkSize' | 'fps'>,
  kind: PolicyRuntime['kind'],
): number {
  if (kind !== 'onnx-web') return POLICY_INFER_TIMEOUT_MS;
  const half = Math.floor((spec.chunkSize / spec.fps) * 1000 * POLICY_CHUNK_INFER_TIMEOUT_FRACTION);
  if (!Number.isFinite(half)) return POLICY_INFER_TIMEOUT_MS;
  return Math.min(POLICY_CHUNK_INFER_TIMEOUT_MAX_MS, Math.max(POLICY_INFER_TIMEOUT_MS, half));
}

/** Lỗi dừng rollout ngay lần đầu. Mọi mã `camera.*` cũng vậy (xem `isFatal`). */
const FATAL: ReadonlySet<string> = new Set([
  'camera.disconnected',
  'policy.disposed',
  'policy.not_loaded',
  'policy.unsupported_model',
  'policy.shape_mismatch',
  'policy.disconnected',
  'policy.unauthorized',
  'policy.webgpu_unavailable',
]);

const isFatal = (code: string): boolean => FATAL.has(code) || code.startsWith('camera.');

/** Lỗi của nguồn ảnh đổi sang mã `camera.*` (giữ mã nếu đã là `camera.*`), để rollout dừng ngay. */
function cameraError(e: unknown): ContractError {
  const ce = toContractError(e);
  if (ce.code.startsWith('camera.')) return ce;
  return failure('camera.disconnected', `nguồn ảnh lỗi: ${ce.message}`, { cause: ce.code }).error;
}

/** Kiểm chữ ký policy so với follower và vòng; sai thì ném `policy.unsupported_model` hoặc `runtime.invalid_argument`. */
export function checkRolloutSpec(
  spec: PolicySpec,
  /** Khớp của follower; `null` khi chưa biết follower (kiểm lúc nạp): bỏ phần so tên khớp. */
  followerKeys: readonly string[] | null,
  /** Nguồn ảnh và `task` của lượt; `null` khi chỉ kiểm chữ ký (lúc nạp). */
  o: Pick<RolloutOptions, 'images' | 'task'> | null,
): void {
  const bad = (message: string, detail: Readonly<Record<string, string | number | boolean>>) =>
    failure('policy.unsupported_model', message, detail);
  if (!(Number.isFinite(spec.fps) && spec.fps > 0 && spec.fps <= 200)) {
    throw bad(`fps của policy không hợp lệ: ${spec.fps}`, { fps: spec.fps });
  }
  if (!(Number.isInteger(spec.chunkSize) && spec.chunkSize >= 1)) {
    throw bad(`chunkSize không hợp lệ: ${spec.chunkSize}`, {
      chunkSize: spec.chunkSize,
    });
  }
  if (!(
    Number.isInteger(spec.nActionSteps) &&
    spec.nActionSteps >= 1 &&
    spec.nActionSteps <= spec.chunkSize
  )) {
    throw bad(`nActionSteps không hợp lệ: ${spec.nActionSteps}`, {
      nActionSteps: spec.nActionSteps,
    });
  }
  const keys = new Set(followerKeys ?? [...spec.actionNames, ...spec.stateNames]);
  const missingA = spec.actionNames.filter((n) => !keys.has(n));
  if (spec.actionNames.length === 0 || missingA.length > 0) {
    throw bad('action của policy không khớp khớp của follower', {
      missing: missingA.join(','),
    });
  }
  if (new Set(spec.actionNames).size !== spec.actionNames.length) {
    throw bad('action của policy có tên trùng', {
      names: spec.actionNames.join(','),
    });
  }
  const missingS = spec.stateNames.filter((n) => !keys.has(n));
  if (missingS.length > 0) {
    throw bad('state của policy không khớp khớp của follower', {
      missing: missingS.join(','),
    });
  }
  for (const c of spec.cameras) {
    if (
      !(Number.isInteger(c.width) && Number.isInteger(c.height) && c.width > 0 && c.height > 0) ||
      c.width * c.height * 3 > MAX_IMAGE_BYTES
    ) {
      throw bad(`ảnh camera ${c.name} ${c.width}x${c.height} vượt trần ${MAX_IMAGE_BYTES} byte`, {
        reason: 'image_too_large',
        camera: c.name,
        width: c.width,
        height: c.height,
        maxBytes: MAX_IMAGE_BYTES,
      });
    }
  }
  if (o === null) return;
  if (spec.cameras.length > 0 && o.images === undefined) {
    throw failure('runtime.invalid_argument', 'policy cần ảnh nhưng chưa có nguồn camera', {
      cameras: spec.cameras.map((c) => c.name).join(','),
    });
  }
  if (spec.needsTask && !(o.task !== undefined && o.task.trim() !== '')) {
    throw failure('runtime.invalid_argument', 'policy cần câu lệnh (task)');
  }
}

/** Một lượt rollout: hàng đợi action và việc xin cụm nền. Dựng bằng `Runtime.startPolicyRollout`. */
export class PolicyRollout {
  readonly spec: PolicySpec;
  private readonly o: RolloutOptions;
  private readonly clock: Clock;
  private readonly periodMs: number;
  private readonly queue: ActionQueue;
  /** Hạn mỗi lần suy luận `H` đang áp (ms). */
  readonly inferTimeoutMs: number;
  /** Policy trong trình duyệt: `lowWaterSteps` có sàn theo `H`. */
  private readonly deadlineFloor: boolean;
  private readonly firstChunkTimeoutMs: number;
  private readonly maxFailures: number;
  private phaseValue: RolloutPhase = 'priming';
  /** Mốc của tick 0 (ms, theo `obs.t`). */
  private t0: number | null = null;
  private tick = -1;
  private hold: Record<string, number> | null = null;
  private primingSince = 0;
  private lastState: Readonly<Record<string, number>> | null = null;
  private inflight: AbortController | null = null;
  private pendingChunk: ActionChunk | null = null;
  private fatal: ContractError | null = null;
  private consecutiveFailures = 0;
  /** Sau một lần lỗi, chờ tới mốc này mới xin lại (để `cancel` kịp tới policy, tránh `policy.busy`). */
  private retryAt = -Infinity;
  /** Lần suy luận trước bị rollout huỷ vì quá hạn: phía policy có thể còn bận với nó. */
  private cancelledByTimeout = false;
  private latencies: number[] = [];
  private s = {
    minQueue: null as number | null,
    starvedTicks: 0,
    actionTicks: 0,
    primingTicks: 0,
    inferences: 0,
    chunks: 0,
    droppedSteps: 0,
    staleChunks: 0,
    failures: 0,
    busyAfterCancel: 0,
    lastError: null as ContractError | null,
  };

  constructor(p: {
    readonly spec: PolicySpec;
    readonly clock: Clock;
    readonly options: RolloutOptions;
  }) {
    this.spec = p.spec;
    this.o = p.options;
    this.clock = p.clock;
    this.periodMs = 1000 / p.spec.fps;
    this.queue = new ActionQueue(p.spec.actionNames.length);
    this.inferTimeoutMs =
      p.options.inferTimeoutMs ?? rolloutInferTimeoutMs(p.spec, p.options.policy.kind);
    this.deadlineFloor = p.options.policy.kind === 'onnx-web';
    this.firstChunkTimeoutMs =
      p.options.firstChunkTimeoutMs ?? ROLLOUT_DEFAULTS.firstChunkTimeoutMs;
    this.maxFailures = p.options.maxConsecutiveFailures ?? ROLLOUT_DEFAULTS.maxConsecutiveFailures;
    const lw = p.options.lowWaterSteps;
    if (lw !== undefined && !(Number.isInteger(lw) && lw >= 1 && lw < p.spec.chunkSize)) {
      throw failure(
        'runtime.invalid_argument',
        `lowWaterSteps phải trong [1, ${p.spec.chunkSize - 1}]`,
        {
          lowWaterSteps: lw,
        },
      );
    }
    for (const [k, v] of [
      ['inferTimeoutMs', this.inferTimeoutMs],
      ['firstChunkTimeoutMs', this.firstChunkTimeoutMs],
      ['maxConsecutiveFailures', this.maxFailures],
    ] as const) {
      if (!(Number.isFinite(v) && v > 0)) {
        throw failure('runtime.invalid_argument', `${k} phải > 0`, { [k]: v });
      }
    }
  }

  get phase(): RolloutPhase {
    return this.phaseValue;
  }

  /** Ngưỡng xin cụm mới (số bước còn lại). */
  get lowWaterSteps(): number {
    const fixed = this.o.lowWaterSteps;
    if (fixed !== undefined) return fixed;
    const { chunkSize, nActionSteps } = this.spec;
    const worst = this.latencies.length > 0 ? Math.max(...this.latencies.slice(-10)) : 0;
    const byLatency = Math.ceil(worst / this.periodMs) + 2;
    // Policy trong trình duyệt: xin sớm đủ để mọi lần xong trong hạn `H` tới trước khi hàng đợi cạn, kể cả khi
    // trễ tăng vọt so với các lần gần đây (máy bận hơn lúc tự kiểm). Cạn hàng đợi khi đó chỉ còn do quá hạn.
    const byDeadline = this.deadlineFloor ? Math.ceil(this.inferTimeoutMs / this.periodMs) + 2 : 0;
    return Math.min(chunkSize - 1, Math.max(1, chunkSize - nActionSteps, byLatency, byDeadline));
  }

  /** `ActionSource` cho `ControlLoop`: đồng bộ, không chờ policy. */
  readonly source: ActionSource = (obs) => {
    try {
      return this.step(obs);
    } finally {
      this.emitStatus();
    }
  };

  status(): RolloutStats {
    return {
      phase: this.phaseValue,
      t: wallTime(this.clock),
      tick: Math.max(0, this.tick),
      queue: this.queue.remaining(this.tick + 1),
      minQueue: this.s.minQueue,
      starvedTicks: this.s.starvedTicks,
      actionTicks: this.s.actionTicks,
      primingTicks: this.s.primingTicks,
      lowWaterSteps: this.lowWaterSteps,
      inferences: this.s.inferences,
      chunks: this.s.chunks,
      droppedSteps: this.s.droppedSteps,
      staleChunks: this.s.staleChunks,
      failures: this.s.failures,
      busyAfterCancel: this.s.busyAfterCancel,
      inferP95Ms: this.latencies.length > 0 ? percentile(this.latencies, 0.95) : null,
      lastError: this.s.lastError,
    };
  }

  /** Kết thúc lượt: huỷ lần suy luận đang chạy, bỏ hàng đợi. Gọi nhiều lần không lỗi. */
  close(): void {
    if (this.phaseValue === 'closed') return;
    this.phaseValue = 'closed';
    this.inflight?.abort();
    this.inflight = null;
    this.pendingChunk = null;
    this.queue.clear();
    this.emitStatus();
  }

  /**
   * Dừng rollout từ ngoài vòng (mất kết nối tới policy, PLAN 3.12 mục 2): tick kế tiếp ném `e`, vòng vào `fault`
   * ngay, không chạy nốt hàng đợi. Lỗi đầu tiên được giữ.
   */
  fail(e: ContractError): void {
    if (this.phaseValue === 'closed' || this.fatal) return;
    this.s.failures++;
    this.s.lastError = e;
    this.fatal = e;
    // Bỏ ngay hàng đợi và lần xin cụm đang chạy: dù kết nối có lại, lượt này không chạy tiếp bước nào.
    this.inflight?.abort();
    this.inflight = null;
    this.pendingChunk = null;
    this.queue.clear();
  }

  private lastEmitAt = -Infinity;
  private lastEmitPhase: RolloutPhase | null = null;

  /** `runtime.rollout`: khi pha đổi, ≤ `ROLLOUT_EVENT_HZ` lúc chạy, và lần cuối khi đóng. */
  private emitStatus(): void {
    const cb = this.o.onStatus;
    if (cb === undefined) return;
    const now = this.clock.now();
    const changed = this.phaseValue !== this.lastEmitPhase;
    if (!changed && now - this.lastEmitAt < 1000 / ROLLOUT_EVENT_HZ) return;
    this.lastEmitAt = now;
    this.lastEmitPhase = this.phaseValue;
    cb(this.status());
  }

  private step(obs: Parameters<ActionSource>[0]): Record<string, number> | null {
    if (this.phaseValue === 'closed') return null;
    if (this.fatal) throw new RuntimeFailure(this.fatal);
    if (this.t0 === null) this.t0 = obs.t;
    // Tick theo thời gian, để tick vòng bị bỏ (máy bận) thì bước của cụm cũng bị bỏ đúng số đó.
    const tick = Math.max(this.tick + 1, Math.round((obs.t - this.t0) / this.periodMs));
    this.tick = tick;
    if (obs.follower) this.lastState = obs.follower;

    if (this.pendingChunk) {
      const chunk = this.pendingChunk;
      this.pendingChunk = null;
      const r = this.queue.accept(chunk, tick);
      if (r.ok) {
        this.s.chunks++;
        this.s.droppedSteps += r.dropped;
        if (this.phaseValue === 'priming') this.phaseValue = 'running';
      } else if (r.reason === 'stale') {
        this.s.staleChunks++;
      } else {
        this.noteFailure(
          failure('policy.inference_failed', `cụm hành động không hợp lệ (${r.reason})`, {
            reason: r.reason,
          }).error,
        );
        if (this.fatal) throw new RuntimeFailure(this.fatal);
      }
    }

    const before = this.queue.remaining(tick);
    if (this.phaseValue === 'running') {
      this.s.minQueue = this.s.minQueue === null ? before : Math.min(this.s.minQueue, before);
    }
    const action = this.queue.take(tick);
    if (this.queue.remaining(tick + 1) <= this.lowWaterSteps) this.request(tick, obs.t);

    if (action) {
      this.s.actionTicks++;
      const out: Record<string, number> = {};
      this.spec.actionNames.forEach((name, j) => {
        out[name] = action[j] ?? Number.NaN;
      });
      return out;
    }
    if (this.phaseValue === 'priming') return this.primingHold(obs);
    this.s.starvedTicks++;
    // Không có lệnh mới: servo giữ goal cuối, watchdog của vòng lo phần sau.
    return null;
  }

  /** Lúc chờ cụm đầu: giữ vị trí đọc được ở tick đầu (không bám theo độ võng của tay). */
  private primingHold(obs: Parameters<ActionSource>[0]): Record<string, number> | null {
    if (this.hold === null) {
      if (!obs.follower) return null;
      this.primingSince = obs.t;
      const h: Record<string, number> = {};
      for (const name of this.spec.actionNames) {
        const v = obs.follower[name];
        if (v !== undefined) h[name] = v;
      }
      this.hold = h;
    }
    if (obs.t - this.primingSince > this.firstChunkTimeoutMs) {
      const e =
        this.s.lastError ??
        failure('policy.timeout', `policy chưa trả cụm đầu sau ${this.firstChunkTimeoutMs} ms`, {
          timeoutMs: this.firstChunkTimeoutMs,
        }).error;
      this.fatal = e;
      throw new RuntimeFailure(e);
    }
    this.s.primingTicks++;
    return { ...this.hold };
  }

  /** Xin cụm mới nếu chưa có lần nào đang chạy. Không `await`: tick không chờ policy. */
  private request(tick: number, tMs: number): void {
    if (this.inflight !== null || this.pendingChunk !== null || this.fatal) return;
    if (this.clock.now() < this.retryAt) return;
    const st = this.lastState;
    if (st === null) return;
    const state = new Float32Array(this.spec.stateNames.length);
    const bad: string[] = [];
    for (let i = 0; i < state.length; i++) {
      const k = this.spec.stateNames[i] ?? '';
      const v = st[k];
      if (v === undefined || !Number.isFinite(v)) bad.push(k);
      else state[i] = v;
    }
    // State thiếu hay không hữu hạn (lift mở mà mất gốc, khoá không có trong số đọc): dừng rõ ràng, không chờ tới
    // `policy.timeout` với nguyên nhân sai.
    if (bad.length > 0) {
      const e = failure(
        'policy.state_invalid',
        `state của policy không hữu hạn hoặc thiếu: ${bad.join(', ')}`,
        { key: bad[0]!, keys: bad.join(',') },
      ).error;
      this.fail(e);
      throw new RuntimeFailure(e);
    }
    const ctrl = new AbortController();
    this.inflight = ctrl;
    this.s.inferences++;
    const started = this.clock.now();
    const timer = this.clock
      .sleepUntil(started + this.inferTimeoutMs)
      .then(() => 'timeout' as const);
    // Lần xin đang ở bước nào: quá hạn lúc còn chờ ảnh là lỗi camera, không phải lỗi policy.
    const at = { stage: 'camera' as 'camera' | 'policy' };
    const work = this.infer(tick, tMs, state, ctrl.signal, at);
    void Promise.race([
      work.then(
        (c) => ({ c }),
        (e: unknown) => ({ e }),
      ),
      timer,
    ]).then((r) => {
      if (this.inflight !== ctrl) return; // đã đóng hoặc đã có lượt khác
      this.inflight = null;
      if (r === 'timeout') {
        ctrl.abort();
        work.catch(() => undefined);
        if (at.stage === 'camera' && this.spec.cameras.length > 0) {
          this.noteFailure(
            failure('camera.disconnected', `chờ ảnh camera quá ${this.inferTimeoutMs} ms`, {
              reason: 'timeout',
              timeoutMs: this.inferTimeoutMs,
            }).error,
          );
          return;
        }
        this.cancelledByTimeout = true;
        this.noteFailure(
          failure('policy.timeout', `suy luận quá ${this.inferTimeoutMs} ms`, {
            timeoutMs: this.inferTimeoutMs,
          }).error,
        );
        return;
      }
      if ('e' in r) {
        const e = toContractError(r.e);
        if (e.code === 'policy.busy' && this.cancelledByTimeout) {
          // Phía policy còn chạy nốt lần vừa bị huỷ (ORT không ngắt giữa chừng): chờ rồi xin lại, không tính lỗi.
          this.s.busyAfterCancel++;
          this.retryAt = this.clock.now() + 2 * this.periodMs;
          return;
        }
        this.cancelledByTimeout = false;
        this.noteFailure(e);
        return;
      }
      this.cancelledByTimeout = false;
      this.latencies.push(this.clock.now() - started);
      if (this.latencies.length > LATENCY_WINDOW) this.latencies.shift();
      this.consecutiveFailures = 0;
      if (this.phaseValue !== 'closed') this.pendingChunk = r.c;
    });
  }

  private async infer(
    tick: number,
    tMs: number,
    state: Float32Array,
    signal: AbortSignal,
    at: { stage: 'camera' | 'policy' },
  ): Promise<ActionChunk> {
    let images: Readonly<Record<string, ImageRgb8>> = {};
    if (this.spec.cameras.length > 0 && this.o.images) {
      try {
        images = await this.o.images({ tick, tMs, cameras: this.spec.cameras, signal });
      } catch (e) {
        throw new RuntimeFailure(cameraError(e));
      }
    }
    at.stage = 'policy';
    const observation: Observation = {
      tick,
      tMs,
      state,
      images,
      ...(this.o.task !== undefined ? { task: this.o.task } : {}),
    };
    return this.o.policy.infer(observation, signal);
  }

  private noteFailure(e: ContractError): void {
    if (this.phaseValue === 'closed') return;
    this.s.failures++;
    this.s.lastError = e;
    this.consecutiveFailures++;
    this.retryAt = this.clock.now() + 2 * this.periodMs;
    if (isFatal(e.code) || this.consecutiveFailures >= this.maxFailures) {
      this.fatal = e;
      // Không chạy nốt các bước đã suy luận: tick kế tiếp ném lỗi, hàng đợi bỏ luôn.
      this.queue.clear();
    }
  }
}
