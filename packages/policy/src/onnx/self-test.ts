// SPDX-License-Identifier: Apache-2.0
// Dò GPU và tự đo ngay sau khi nạp model (WP-503, ADR 0008 mục 12, ADR 0013). Ngưỡng tính theo chu kỳ cụm:
// runtime phát cụm hiện tại trong lúc suy luận cụm kế tiếp, nên p95 suy luận chỉ cần nhỏ hơn phần cụm còn lại
// trừ biên an toàn, và nhỏ hơn hạn mỗi lần suy luận của rollout. Không đạt thì ném `policy.webgpu_unavailable`
// (`reason: too_slow`). Lần chạy đầu (khởi động) không tính vào p95 và xong trước khi trả về, nên rollout bắt
// đầu ở nhịp ổn định.
import {
  POLICY_CHUNK_INFER_TIMEOUT_FRACTION,
  POLICY_CHUNK_INFER_TIMEOUT_MAX_MS,
  POLICY_INFER_TIMEOUT_MS,
} from '@faibotic/contracts';
import type { Observation, PolicyRuntime, PolicySpec } from '../contracts.ts';
import { PolicyError } from '../errors.ts';

/** Mục tiêu p95 (ms) của bài đo WebGPU trên máy dev (T5.0). Không còn là cổng trên máy người dùng (ADR 0013). */
export const DEV_TARGET_P95_MS = 100;

/** Biên an toàn theo cụm `b` (ADR 0013 mục 3): chỉ dùng tối đa nửa thời lượng phát một cụm cho suy luận. */
export const CHUNK_MARGIN_FRACTION = 0.5;
/**
 * Hạn mỗi lần suy luận `H` (ms) của policy không chạy trong trình duyệt (bridge, policy giả), bằng
 * `ROLLOUT_DEFAULTS.inferTimeoutMs` của runtime; cũng là sàn của `H` theo chu kỳ cụm.
 */
export const ROLLOUT_INFER_TIMEOUT_MS = POLICY_INFER_TIMEOUT_MS;
/** Phần `d` của hạn dành cho lấy ảnh camera, chuyển qua cổng policy và dao động (ms). */
export const INFER_TIMEOUT_MARGIN_MS = 200;

/**
 * Hạn mỗi lần suy luận `H` (ms) mà runtime áp cho policy dạng cụm chạy trong trình duyệt (ADR 0013, sửa 25/11):
 * `clamp(chunkSize / fps × 0,5, 1000, 2000)`, làm tròn xuống ms nguyên. ACT SO-101 100 bước ở 30 Hz: 1666 ms.
 * Cụm ngắn (≤ 2 s) ra đúng 1000 ms như trước. Runtime tính cùng công thức (`browserInferTimeoutMs` của `@faibotic/runtime`), có
 * test đối chiếu. Đây là hạn suy luận, không phải hạn lệnh điều khiển hay watchdog.
 */
export function chunkInferTimeoutMs(spec: Pick<PolicySpec, 'chunkSize' | 'fps'>): number {
  if (!(spec.fps > 0 && spec.chunkSize >= 1)) throw new RangeError('fps > 0, chunkSize ≥ 1');
  const chunkMs = (spec.chunkSize / spec.fps) * 1000;
  return Math.min(
    POLICY_CHUNK_INFER_TIMEOUT_MAX_MS,
    Math.max(POLICY_INFER_TIMEOUT_MS, Math.floor(chunkMs * POLICY_CHUNK_INFER_TIMEOUT_FRACTION)),
  );
}

export interface ChunkCycleOptions {
  /** Hạn mỗi lần suy luận của rollout (ms). Mặc định `chunkInferTimeoutMs(spec)`. */
  readonly inferTimeoutMs?: number;
}

/**
 * Ngưỡng p95 theo chu kỳ cụm (ADR 0013 mục 3, sửa 25/11):
 * `min(chunkSize / fps × (1 − b), H − d)` (ms), `H = chunkInferTimeoutMs(spec)`. ACT SO-101 100 bước ở 30 Hz:
 * `min(1666,7, 1666 − 200) = 1466`.
 */
export function chunkCycleThresholdMs(
  spec: Pick<PolicySpec, 'chunkSize' | 'fps'>,
  options: ChunkCycleOptions = {},
): number {
  if (!(spec.fps > 0 && spec.chunkSize >= 1))
    throw new RangeError('fps > 0, chunkSize ≥ 1, hạn suy luận > 0');
  const h = options.inferTimeoutMs ?? chunkInferTimeoutMs(spec);
  if (!(h > 0)) throw new RangeError('fps > 0, chunkSize ≥ 1, hạn suy luận > 0');
  const chunkMs = (spec.chunkSize / spec.fps) * 1000;
  return Math.min(chunkMs * (1 - CHUNK_MARGIN_FRACTION), h - INFER_TIMEOUT_MARGIN_MS);
}

/** Phần `navigator.gpu` cần dùng; `undefined` khi trình duyệt không có WebGPU. */
export interface GpuLike {
  requestAdapter(): Promise<unknown>;
}

/** Kết quả dò GPU: không có adapter, adapter phần mềm (SwiftShader, llvmpipe…), hoặc adapter thật. */
export type GpuProbe =
  | { readonly kind: 'none' }
  | { readonly kind: 'software'; readonly name: string }
  | { readonly kind: 'hardware'; readonly name: string };

/** Tên adapter phần mềm (ADR 0013 mục 1). */
const SOFTWARE_ADAPTER = /swiftshader|llvmpipe|lavapipe|softpipe|\bwarp\b|microsoft basic render/i;

interface AdapterInfoLike {
  readonly vendor?: unknown;
  readonly architecture?: unknown;
  readonly device?: unknown;
  readonly description?: unknown;
  readonly isFallbackAdapter?: unknown;
}

/** Đọc `GPUAdapter.info` (Chrome ≥ 127), hoặc `requestAdapterInfo()` của bản cũ. */
async function adapterInfo(adapter: object): Promise<AdapterInfoLike> {
  const a = adapter as { info?: unknown; requestAdapterInfo?: unknown };
  if (typeof a.info === 'object' && a.info !== null) return a.info;
  if (typeof a.requestAdapterInfo === 'function') {
    try {
      const info: unknown = await (a.requestAdapterInfo as () => Promise<unknown>).call(adapter);
      if (typeof info === 'object' && info !== null) return info;
    } catch {
      // Không đọc được thông tin: coi như không biết tên, vẫn là adapter thật.
    }
  }
  return {};
}

/**
 * Dò adapter WebGPU. Không có `navigator.gpu`, `requestAdapter()` trả `null` hoặc ném: `none`. Adapter có
 * `isFallbackAdapter` hoặc tên là bộ dựng hình phần mềm: `software`. Còn lại: `hardware`.
 */
export async function probeGpu(gpu: GpuLike | undefined): Promise<GpuProbe> {
  let adapter: unknown = null;
  if (gpu !== undefined) {
    try {
      adapter = await gpu.requestAdapter();
    } catch {
      adapter = null;
    }
  }
  if (typeof adapter !== 'object' || adapter === null) return { kind: 'none' };
  const info = await adapterInfo(adapter);
  const name = [info.vendor, info.architecture, info.device, info.description]
    .filter((x): x is string => typeof x === 'string' && x !== '')
    .join(' ');
  const fallback =
    info.isFallbackAdapter === true ||
    (adapter as { isFallbackAdapter?: unknown }).isFallbackAdapter === true;
  if (fallback || SOFTWARE_ADAPTER.test(name)) return { kind: 'software', name };
  return { kind: 'hardware', name };
}

/** p95 theo hạng gần nhất (nearest-rank), như `numpy.percentile(..., method='inverted_cdf')`. */
export function p95(samples: readonly number[]): number {
  if (samples.length === 0) throw new RangeError('p95 cần ít nhất một mẫu');
  const sorted = [...samples].sort((a, b) => a - b);
  return sorted[Math.ceil(0.95 * sorted.length) - 1] as number;
}

/** Quan sát giữa dải đúng chữ ký (state 0, ảnh xám 128) để đo; không cần dữ liệu thật. */
export function neutralObservation(spec: PolicySpec, tick = 0): Observation {
  const images: Record<string, { width: number; height: number; data: Uint8Array }> = {};
  for (const c of spec.cameras) {
    images[c.name] = {
      width: c.width,
      height: c.height,
      data: new Uint8Array(c.width * c.height * 3).fill(128),
    };
  }
  return {
    tick,
    tMs: 0,
    state: new Float32Array(spec.stateNames.length),
    images,
    ...(spec.needsTask ? { task: 'tự đo' } : {}),
  };
}

export interface SelfTestOptions {
  /** Số lần chạy khởi động, không tính. Mặc định 1. */
  readonly warmup?: number;
  /** Số lần đo. Mặc định 20. */
  readonly runs?: number;
  /** Ngưỡng p95 (ms). Bỏ trống thì tính theo chu kỳ cụm từ chữ ký model (`chunkCycleThresholdMs`). */
  readonly thresholdMs?: number;
  /**
   * Hạn mỗi lần suy luận của rollout (ms), dùng khi tính ngưỡng theo chu kỳ cụm. Mặc định
   * `chunkInferTimeoutMs(spec)`, đúng hạn runtime áp cho policy trong trình duyệt.
   */
  readonly inferTimeoutMs?: number;
  /** EP đang đo, ghi vào `detail.ep` và câu lỗi khi không đạt. */
  readonly ep?: 'webgpu' | 'wasm';
  readonly signal?: AbortSignal;
  /** Báo bước: `warmup` trước lần khởi động đầu, `self_test` trước lần đo đầu. */
  readonly onPhase?: (phase: 'warmup' | 'self_test') => void;
}

export interface SelfTestResult {
  readonly spec: PolicySpec;
  /** Thời gian các lần khởi động (ms). */
  readonly warmupMs: readonly number[];
  readonly samplesMs: readonly number[];
  readonly p95Ms: number;
  readonly thresholdMs: number;
  /** Hạn mỗi lần suy luận `H` (ms) của rollout đã dùng để tính ngưỡng. */
  readonly inferTimeoutMs: number;
}

/**
 * Nạp policy, chạy khởi động rồi đo `runs` lần. Đạt thì trả số đo và policy sẵn sàng; không đạt thì
 * giải phóng policy và ném `policy.webgpu_unavailable` (`reason: too_slow`, kèm `p95Ms`, `thresholdMs`,
 * `runs`, và `ep` nếu biết). Lỗi nạp đi nguyên mã.
 */
export async function loadWithSelfTest(
  policy: PolicyRuntime,
  options: SelfTestOptions = {},
): Promise<SelfTestResult> {
  const warmup = options.warmup ?? 1;
  const runs = options.runs ?? 20;
  if (!Number.isInteger(runs) || runs < 1 || !Number.isInteger(warmup) || warmup < 0)
    throw new RangeError('runs ≥ 1, warmup ≥ 0, số nguyên');
  const spec = await policy.load(options.signal);
  const inferTimeoutMs = options.inferTimeoutMs ?? chunkInferTimeoutMs(spec);
  const thresholdMs = options.thresholdMs ?? chunkCycleThresholdMs(spec, { inferTimeoutMs });
  const warmupMs: number[] = [];
  const samplesMs: number[] = [];
  try {
    for (let i = 0; i < warmup + runs; i++) {
      if (i === 0 && warmup > 0) options.onPhase?.('warmup');
      if (i === warmup) options.onPhase?.('self_test');
      if (options.signal?.aborted === true) throw new PolicyError('policy.aborted', 'đã huỷ');
      const chunk = await policy.infer(neutralObservation(spec, i), options.signal);
      (i < warmup ? warmupMs : samplesMs).push(chunk.inferenceMs);
    }
    await policy.reset();
  } catch (e) {
    await policy.dispose();
    throw e;
  }
  const p = p95(samplesMs);
  if (p > thresholdMs) {
    await policy.dispose();
    const on =
      options.ep === undefined
        ? ''
        : ` trên ${options.ep === 'wasm' ? 'CPU (wasm)' : 'GPU (WebGPU)'}`;
    throw new PolicyError(
      'policy.webgpu_unavailable',
      `suy luận một cụm${on} p95 ${p.toFixed(1)} ms vượt ngưỡng ${thresholdMs.toFixed(0)} ms`,
      {
        detail: {
          reason: 'too_slow',
          p95Ms: p,
          thresholdMs,
          runs,
          ...(options.ep === undefined ? {} : { ep: options.ep }),
        },
      },
    );
  }
  return { spec, warmupMs, samplesMs, p95Ms: p, thresholdMs, inferTimeoutMs };
}
