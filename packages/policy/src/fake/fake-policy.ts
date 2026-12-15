// SPDX-License-Identifier: Apache-2.0
// `FakePolicyRuntime` (C11, WP-506): phát lại một quỹ đạo có seed, để e2e rollout, T5.2 và màn Chạy
// làm được trước khi có `model.onnx` thật. Cùng seed và cùng quan sát đầu → cùng chuỗi action.
//
// Quỹ đạo: mỗi khớp j dao động quanh vị trí lúc bắt đầu episode (state của lần `infer` đầu sau `reset`):
//   a_j(k) = base_j + amp_j * sin(2π f_j k / fps + φ_j) - amp_j * sin(φ_j)
// với k là chỉ số bước tuyệt đối trong episode (bắt đầu 1), nên action đầu sát vị trí hiện tại.
// amp_j, f_j, φ_j sinh từ seed. Mỗi lần `infer` trả cụm `chunkSize` bước từ con trỏ, rồi con trỏ tiến
// `nActionSteps` bước (giống ACT thực thi `n_action_steps` rồi xin cụm mới).
import type { ActionChunk, Observation, PolicyRuntime, PolicySpec } from '../contracts.ts';
import { PolicyError, isAborted } from '../errors.ts';
import { checkObservation } from '../spec.ts';

/** Tham số dựng policy giả. */
export interface FakePolicyOptions {
  readonly spec: PolicySpec;
  readonly seed: number;
  /** Biên độ tối đa mỗi khớp (đơn vị LeRobot); mặc định 10. */
  readonly maxAmplitude?: number;
  /** Tần số tối đa (Hz); mặc định 0,5. */
  readonly maxFrequencyHz?: number;
  /** Biên [min, max] theo khớp; action bị kẹp vào đây. */
  readonly limits?: readonly (readonly [number, number])[];
  /** Giả lập thời gian suy luận (ms). */
  readonly latencyMs?: number;
  readonly sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  readonly now?: () => number;
}

/** PRNG mulberry32: nhỏ, xác định, đủ cho quỹ đạo thử. */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function abortError(): PolicyError {
  return new PolicyError('policy.aborted', 'đã huỷ');
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(t);
      reject(abortError());
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/** Policy giả theo C11. */
export class FakePolicyRuntime implements PolicyRuntime {
  readonly kind = 'fake' as const;
  private readonly opts: FakePolicyOptions;
  private readonly amp: Float64Array;
  private readonly freq: Float64Array;
  private readonly phase: Float64Array;
  private loaded = false;
  private disposed = false;
  private busy = false;
  private base: Float32Array | null = null;
  private cursor = 0;

  constructor(options: FakePolicyOptions) {
    this.opts = options;
    const n = options.spec.actionNames.length;
    const rnd = mulberry32(options.seed);
    const maxA = options.maxAmplitude ?? 10;
    const maxF = options.maxFrequencyHz ?? 0.5;
    this.amp = new Float64Array(n);
    this.freq = new Float64Array(n);
    this.phase = new Float64Array(n);
    for (let j = 0; j < n; j++) {
      this.amp[j] = maxA * (0.2 + 0.8 * rnd());
      this.freq[j] = maxF * (0.2 + 0.8 * rnd());
      this.phase[j] = 2 * Math.PI * rnd();
    }
  }

  load(signal?: AbortSignal): Promise<PolicySpec> {
    if (this.disposed)
      return Promise.reject(new PolicyError('policy.disposed', 'policy đã giải phóng'));
    if (isAborted(signal)) return Promise.reject(abortError());
    this.loaded = true;
    return Promise.resolve(this.opts.spec);
  }

  spec(): PolicySpec | null {
    return this.loaded && !this.disposed ? this.opts.spec : null;
  }

  async infer(observation: Observation, signal?: AbortSignal): Promise<ActionChunk> {
    if (this.disposed) throw new PolicyError('policy.disposed', 'policy đã giải phóng');
    if (!this.loaded) throw new PolicyError('policy.not_loaded', 'chưa load()');
    if (this.busy) throw new PolicyError('policy.busy', 'đang suy luận');
    if (isAborted(signal)) throw abortError();
    const spec = this.opts.spec;
    checkObservation(spec, observation);
    this.busy = true;
    const now = this.opts.now ?? (() => performance.now());
    const t0 = now();
    try {
      const latency = this.opts.latencyMs ?? 0;
      if (latency > 0) await (this.opts.sleep ?? defaultSleep)(latency, signal);
      if (this.disposed) throw new PolicyError('policy.disposed', 'policy đã giải phóng');
      if (isAborted(signal)) throw abortError();
      const dim = spec.actionNames.length;
      if (this.base === null) {
        // Khớp action trùng tên khớp state thì lấy state làm gốc; không trùng thì gốc 0.
        const base = new Float32Array(dim);
        spec.actionNames.forEach((name, j) => {
          const i = spec.stateNames.indexOf(name);
          base[j] = i >= 0 ? (observation.state[i] ?? 0) : 0;
        });
        this.base = base;
      }
      const steps = spec.chunkSize;
      const actions = new Float32Array(steps * dim);
      for (let s = 0; s < steps; s++) {
        const k = this.cursor + s + 1;
        for (let j = 0; j < dim; j++) {
          const a = this.amp[j] ?? 0;
          const f = this.freq[j] ?? 0;
          const p = this.phase[j] ?? 0;
          let v =
            (this.base[j] ?? 0) +
            a * Math.sin((2 * Math.PI * f * k) / spec.fps + p) -
            a * Math.sin(p);
          const lim = this.opts.limits?.[j];
          if (lim !== undefined) v = Math.min(lim[1], Math.max(lim[0], v));
          actions[s * dim + j] = v;
        }
      }
      this.cursor += spec.nActionSteps;
      return { tick: observation.tick, steps, actionDim: dim, actions, inferenceMs: now() - t0 };
    } finally {
      this.busy = false;
    }
  }

  reset(): Promise<void> {
    this.base = null;
    this.cursor = 0;
    return Promise.resolve();
  }

  dispose(): Promise<void> {
    this.disposed = true;
    return Promise.resolve();
  }
}
