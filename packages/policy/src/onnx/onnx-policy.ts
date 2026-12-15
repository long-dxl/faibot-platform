// SPDX-License-Identifier: Apache-2.0
// Lõi `PolicyRuntime` cho ACT đã xuất ONNX: kiểm chữ ký, đổi quan sát thành tensor, đổi output thành
// `ActionChunk`. Không phụ thuộc cách tải model hay execution provider: phiên ONNX do `OrtBackend`
// tạo (ORT Web wasm/WebGPU, hoặc bản giả trong test); backend ném `PolicyError` thì giữ nguyên mã
// (ví dụ `policy.webgpu_unavailable`). Tải từ Hub và cache: `model-cache.ts`; backend theo EP: `backend.ts`.
//
// Chữ ký ACT đã xuất (tools/export-onnx): vào `observation.state` [1, S] float32 và
// `observation.images.<cam>` [1, 3, H, W] float32 trong [0, 1]; ra `action` [1, chunkSize, A] float32,
// đã bỏ chuẩn hoá (đơn vị LeRobot). Chuẩn hoá nằm trong đồ thị ONNX.
import type {
  ActionChunk,
  ImageRgb8,
  Observation,
  PolicyRuntime,
  PolicySpec,
} from '../contracts.ts';
import { PolicyError, isAborted } from '../errors.ts';
import {
  ONNX_ACTION_OUTPUT,
  ONNX_IMAGE_PREFIX,
  ONNX_STATE_INPUT,
  checkObservation,
} from '../spec.ts';

/** Tensor vào: float32, xếp hàng theo `dims`. */
export interface FeedTensor {
  readonly data: Float32Array;
  readonly dims: readonly number[];
}

/** Tensor ra tối thiểu. */
export interface OutTensor {
  readonly data: unknown;
  readonly dims: readonly number[];
}

/** Một phiên ONNX đã mở. */
export interface OrtSession {
  readonly inputNames: readonly string[];
  readonly outputNames: readonly string[];
  run(feeds: Readonly<Record<string, FeedTensor>>): Promise<Readonly<Record<string, OutTensor>>>;
  release(): Promise<void>;
}

/** Cách mở phiên ONNX từ bytes của model. */
export interface OrtBackend {
  createSession(model: Uint8Array): Promise<OrtSession>;
}

/** Nguồn model: bytes `model.onnx` và chữ ký đi kèm. */
export interface OnnxPolicySource {
  load(signal?: AbortSignal): Promise<{ model: Uint8Array; spec: PolicySpec }>;
}

/** Ảnh RGB8 HWC → float32 CHW trong [0, 1] (như `to_tensor` của LeRobot). */
export function imageToChw(img: ImageRgb8): Float32Array {
  const plane = img.width * img.height;
  const out = new Float32Array(plane * 3);
  const d = img.data;
  for (let p = 0, q = 0; p < plane; p++, q += 3) {
    out[p] = (d[q] ?? 0) / 255;
    out[plane + p] = (d[q + 1] ?? 0) / 255;
    out[2 * plane + p] = (d[q + 2] ?? 0) / 255;
  }
  return out;
}

/** Tên input mà model phải có với chữ ký này. */
export function expectedInputs(spec: PolicySpec): string[] {
  return [ONNX_STATE_INPUT, ...spec.cameras.map((c) => `${ONNX_IMAGE_PREFIX}${c.name}`)];
}

/** `PolicyRuntime` chạy ACT ONNX. */
export class OnnxPolicyRuntime implements PolicyRuntime {
  readonly kind = 'onnx-web' as const;
  private session: OrtSession | null = null;
  private loadedSpec: PolicySpec | null = null;
  private busy = false;
  private disposed = false;
  private readonly now: () => number;
  // Không dùng tham số kiểu `private readonly` ở constructor: `node` chạy thẳng .ts (T5.1) chỉ bỏ kiểu.
  private readonly backend: OrtBackend;
  private readonly source: OnnxPolicySource;

  constructor(backend: OrtBackend, source: OnnxPolicySource, options: { now?: () => number } = {}) {
    this.backend = backend;
    this.source = source;
    this.now = options.now ?? (() => performance.now());
  }

  async load(signal?: AbortSignal): Promise<PolicySpec> {
    if (this.disposed) throw new PolicyError('policy.disposed', 'policy đã giải phóng');
    if (this.loadedSpec !== null) return this.loadedSpec;
    let model: Uint8Array;
    let spec: PolicySpec;
    try {
      ({ model, spec } = await this.source.load(signal));
    } catch (e) {
      if (e instanceof PolicyError) throw e;
      throw new PolicyError('policy.load_failed', `tải model: ${String(e)}`, { retryable: true });
    }
    if (isAborted(signal)) throw new PolicyError('policy.aborted', 'đã huỷ');
    let session: OrtSession;
    try {
      session = await this.backend.createSession(model);
    } catch (e) {
      if (e instanceof PolicyError) throw e;
      throw new PolicyError('policy.load_failed', `mở phiên ONNX: ${String(e)}`);
    }
    const want = expectedInputs(spec).sort();
    const have = [...session.inputNames].sort();
    if (
      JSON.stringify(want) !== JSON.stringify(have) ||
      !session.outputNames.includes(ONNX_ACTION_OUTPUT)
    ) {
      await session.release();
      throw new PolicyError(
        'policy.unsupported_model',
        `chữ ký không khớp: vào ${have.join(',')}, cần ${want.join(',')}; ra ${session.outputNames.join(',')}`,
      );
    }
    if (this.disposed) {
      await session.release();
      throw new PolicyError('policy.disposed', 'policy đã giải phóng');
    }
    this.session = session;
    this.loadedSpec = spec;
    return spec;
  }

  spec(): PolicySpec | null {
    return this.disposed ? null : this.loadedSpec;
  }

  async infer(observation: Observation, signal?: AbortSignal): Promise<ActionChunk> {
    if (this.disposed) throw new PolicyError('policy.disposed', 'policy đã giải phóng');
    const session = this.session;
    const spec = this.loadedSpec;
    if (session === null || spec === null)
      throw new PolicyError('policy.not_loaded', 'chưa load()');
    if (this.busy) throw new PolicyError('policy.busy', 'đang suy luận');
    if (isAborted(signal)) throw new PolicyError('policy.aborted', 'đã huỷ');
    checkObservation(spec, observation);
    this.busy = true;
    const t0 = this.now();
    try {
      const feeds: Record<string, FeedTensor> = {
        [ONNX_STATE_INPUT]: {
          data: Float32Array.from(observation.state),
          dims: [1, spec.stateNames.length],
        },
      };
      for (const cam of spec.cameras) {
        const img = observation.images[cam.name] as ImageRgb8;
        feeds[`${ONNX_IMAGE_PREFIX}${cam.name}`] = {
          data: imageToChw(img),
          dims: [1, 3, cam.height, cam.width],
        };
      }
      let out: Readonly<Record<string, OutTensor>>;
      try {
        out = await session.run(feeds);
      } catch (e) {
        throw new PolicyError('policy.inference_failed', `ONNX run: ${String(e)}`);
      }
      if (this.disposed) throw new PolicyError('policy.disposed', 'policy đã giải phóng');
      if (isAborted(signal)) throw new PolicyError('policy.aborted', 'đã huỷ');
      const action = out[ONNX_ACTION_OUTPUT];
      const dim = spec.actionNames.length;
      if (
        action === undefined ||
        !(action.data instanceof Float32Array) ||
        action.dims.length !== 3 ||
        action.dims[0] !== 1 ||
        action.dims[2] !== dim ||
        (action.dims[1] ?? 0) < 1
      ) {
        throw new PolicyError(
          'policy.unsupported_model',
          `output action sai chiều: [${action?.dims.join(',') ?? ''}]`,
        );
      }
      const steps = action.dims[1] ?? 0;
      return {
        tick: observation.tick,
        steps,
        actionDim: dim,
        actions: Float32Array.from(action.data),
        inferenceMs: this.now() - t0,
      };
    } finally {
      this.busy = false;
    }
  }

  reset(): Promise<void> {
    // ACT xuất ONNX không có trạng thái giữa hai lần gọi; hàng đợi action nằm ở runtime (C11).
    return Promise.resolve();
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    const s = this.session;
    this.session = null;
    if (s !== null) await s.release();
  }
}
