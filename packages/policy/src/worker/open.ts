// SPDX-License-Identifier: Apache-2.0
// Mở ACT trong `policy.worker` (WP-503, PLAN mục 3.10, ADR 0013): kiểm repo/commit → dò GPU → nạp ORT → mở
// model từ Cache Storage (main đã tải; worker không gọi mạng tới Hub) → mở phiên → khởi động và tự đo theo
// ngưỡng chu kỳ cụm. Chọn EP:
// - adapter WebGPU thật: thử WebGPU trước; mở phiên lỗi hoặc tự đo không đạt thì rơi về wasm;
// - không có adapter, hoặc adapter phần mềm (SwiftShader, llvmpipe…): dùng wasm luôn, không thử WebGPU
//   (WebGPU phần mềm chậm hơn wasm hàng chục lần, warmup ăn hết hạn nạp).
// wasm cũng không đạt thì `policy.webgpu_unavailable` (`ep: 'wasm'`) để màn Chạy đề nghị bridge. Chưa có trong
// cache thì `policy.load_failed` (`reason: not_cached`). ORT chỉ nạp ở đây, lười, qua `importOrt`.
import type { PolicyExecutionProvider, WasmFallbackReason } from '../contracts.ts';
import { PolicyError, isAborted } from '../errors.ts';
import { createOrtBackend, type OrtLoaderOptions } from '../onnx/backend.ts';
import { cachedModelSource, type ModelRef } from '../onnx/model-cache.ts';
import { OnnxPolicyRuntime, type OnnxPolicySource } from '../onnx/onnx-policy.ts';
import {
  loadWithSelfTest,
  probeGpu,
  type GpuLike,
  type SelfTestOptions,
  type SelfTestResult,
} from '../onnx/self-test.ts';

/** Bước của `open`, đúng giá trị `phase` trên cổng policy. */
export type OpenPhase = 'session' | 'warmup' | 'self_test';

export interface OpenBrowserPolicyOptions extends ModelRef, OrtLoaderOptions {
  /** `navigator.gpu` của worker; `undefined` khi không có. */
  readonly gpu: GpuLike | undefined;
  readonly selfTest?: Omit<SelfTestOptions, 'signal' | 'onPhase' | 'ep'>;
  readonly signal?: AbortSignal;
  readonly onPhase?: (phase: OpenPhase) => void;
}

export interface OpenedPolicy {
  readonly policy: OnnxPolicyRuntime;
  readonly selfTest: SelfTestResult;
  /** EP đã tự đo đạt và sẽ chạy rollout. */
  readonly executionProvider: PolicyExecutionProvider;
  /** Có khi `executionProvider = 'wasm'`. */
  readonly fallbackReason?: WasmFallbackReason;
  /** Tên adapter WebGPU đọc được (nhà sản xuất, kiến trúc); rỗng khi không có. */
  readonly adapter: string;
}

/** Lý do của lỗi WebGPU cho phép rơi về wasm; lỗi khác (huỷ, chưa có trong cache, nạp ORT lỗi) đi nguyên. */
function webgpuFallbackReason(e: unknown): WasmFallbackReason | null {
  if (!(e instanceof PolicyError) || e.code !== 'policy.webgpu_unavailable') return null;
  const r = e.detail['reason'];
  return r === 'session_failed' || r === 'too_slow' ? r : null;
}

async function openOn(
  ep: PolicyExecutionProvider,
  source: OnnxPolicySource,
  options: OpenBrowserPolicyOptions,
): Promise<{ policy: OnnxPolicyRuntime; selfTest: SelfTestResult }> {
  const { signal } = options;
  const backend = await createOrtBackend(ep, options);
  if (isAborted(signal)) throw new PolicyError('policy.aborted', 'đã huỷ');
  const policy = new OnnxPolicyRuntime(backend, source);
  options.onPhase?.('session');
  const selfTest = await loadWithSelfTest(policy, {
    ...options.selfTest,
    ep,
    ...(signal === undefined ? {} : { signal }),
    ...(options.onPhase === undefined ? {} : { onPhase: options.onPhase }),
  }).catch(async (e: unknown) => {
    await policy.dispose();
    throw e;
  });
  return { policy, selfTest };
}

/**
 * Thứ tự có chủ ý: kiểm tên repo và commit trước khi dò GPU và nạp ORT. Lỗi ở bước nào giữ mã của bước đó; lỗi
 * của wasm khi là đường dự phòng thêm `detail.webgpuReason`.
 */
export async function openBrowserPolicy(options: OpenBrowserPolicyOptions): Promise<OpenedPolicy> {
  const source = cachedModelSource(options); // kiểm repo, commit: không IO
  const probe = await probeGpu(options.gpu);
  const adapter = probe.kind === 'none' ? '' : probe.name;
  let fallbackReason: WasmFallbackReason;
  if (probe.kind === 'hardware') {
    try {
      const r = await openOn('webgpu', source, options);
      return { ...r, executionProvider: 'webgpu', adapter };
    } catch (e) {
      const reason = webgpuFallbackReason(e);
      if (reason === null || isAborted(options.signal)) throw e;
      fallbackReason = reason;
    }
  } else {
    fallbackReason = probe.kind === 'none' ? 'no_webgpu' : 'software_adapter';
  }
  try {
    const r = await openOn('wasm', source, options);
    return { ...r, executionProvider: 'wasm', fallbackReason, adapter };
  } catch (e) {
    if (e instanceof PolicyError && e.code === 'policy.webgpu_unavailable') {
      throw new PolicyError(e.code, e.message, {
        detail: { ...e.detail, ep: 'wasm', webgpuReason: fallbackReason },
      });
    }
    throw e;
  }
}
