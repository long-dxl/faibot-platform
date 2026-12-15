// SPDX-License-Identifier: Apache-2.0
// `OrtBackend` cho `policy.worker` theo EP (WP-503, ADR 0013). ORT chỉ nạp lười qua `onnxruntime-web/webgpu`
// (PLAN mục 3.6 điểm 1): bản này chạy được cả EP `webgpu` lẫn EP `wasm`, nên chỉ phát một file wasm. Một luồng
// (trang không bật COOP/COEP nên không có `SharedArrayBuffer`, ADR 0008 mục 9), wasm tự host. Mỗi backend xin
// đúng một EP, không để ORT tự rơi sang EP khác: chọn EP là việc của `openBrowserPolicy`.
import type * as Ort from 'onnxruntime-web';
import type { PolicyExecutionProvider } from '../contracts.ts';
import { PolicyError } from '../errors.ts';
import type { OrtBackend } from './onnx-policy.ts';
import { ortWebBackend } from './ort-web.ts';

/** Phần module ORT mà backend dùng. */
export type OrtModule = Pick<typeof Ort, 'InferenceSession' | 'Tensor' | 'env'>;

export interface OrtLoaderOptions {
  /** Nạp ORT; trong worker: `() => import('onnxruntime-web/webgpu')`. */
  readonly importOrt: () => Promise<OrtModule>;
  /** Thư mục (URL) chứa `ort-wasm*.wasm` tự host; bỏ trống thì ORT tự tìm cạnh file JS. */
  readonly wasmPaths?: string;
}

/**
 * Nạp ORT và trả backend chỉ dùng EP `ep`. Nạp ORT lỗi: `policy.load_failed` (thử lại được). Mở phiên lỗi:
 * `policy.webgpu_unavailable` (`reason: session_failed`, `ep`).
 */
export async function createOrtBackend(
  ep: PolicyExecutionProvider,
  options: OrtLoaderOptions,
): Promise<OrtBackend> {
  let ort: OrtModule;
  try {
    ort = await options.importOrt();
  } catch (e) {
    throw new PolicyError('policy.load_failed', `nạp ONNX Runtime Web: ${String(e)}`, {
      retryable: true,
    });
  }
  ort.env.wasm.numThreads = 1;
  if (options.wasmPaths !== undefined) ort.env.wasm.wasmPaths = options.wasmPaths;
  const inner = ortWebBackend(ort as typeof Ort, { executionProviders: [ep] });
  const label = ep === 'wasm' ? 'wasm' : 'WebGPU';
  return {
    async createSession(model) {
      try {
        return await inner.createSession(model);
      } catch (e) {
        throw new PolicyError('policy.webgpu_unavailable', `mở phiên ${label}: ${String(e)}`, {
          detail: { reason: 'session_failed', ep },
        });
      }
    },
  };
}
