// SPDX-License-Identifier: Apache-2.0
// Phần phụ thuộc trình duyệt của `openBrowserPolicy` trong policy.worker: `navigator.gpu`, Cache Storage và
// ORT bản WebGPU nạp lười (bản này chạy cả EP wasm). Chỉ nhập ORT qua `onnxruntime-web/webgpu` (PLAN mục 3.6 điểm 1) để bundle chỉ có
// một file `ort-wasm*.wasm`. Không có `fetch`: worker không gọi mạng tới Hub (PLAN mục 3.10).
import type { CacheStorageLike } from '../onnx/model-cache.ts';
import type { GpuLike } from '../onnx/self-test.ts';
import type { OrtModule } from '../onnx/backend.ts';

/** Phạm vi toàn cục tối thiểu của worker. */
export interface WorkerScopeLike {
  readonly navigator: { readonly gpu?: GpuLike };
  readonly caches: CacheStorageLike;
}

export interface BrowserDeps {
  readonly gpu: GpuLike | undefined;
  readonly caches: CacheStorageLike;
  readonly importOrt: () => Promise<OrtModule>;
}

/** Lấy phụ thuộc từ phạm vi worker. */
export function browserDeps(scope: WorkerScopeLike): BrowserDeps {
  return {
    gpu: scope.navigator.gpu,
    caches: scope.caches,
    importOrt: () => import('onnxruntime-web/webgpu'),
  };
}
