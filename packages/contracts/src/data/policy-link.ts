// SPDX-License-Identifier: Apache-2.0
// Cổng policy (C11, WP-503): một `MessagePort` nối thẳng control.worker ↔ policy.worker, theo mẫu cổng ghi.
// Chủ: data. Bên phục vụ: `policy.worker` (`packages/policy`); bên gọi: bộ chuyển `PolicyRuntime` của
// `@faibotic/policy/link`, nên runtime chỉ lập trình theo C11.
//
// - Không có token, URL hay tiến độ tải trên cổng. Main tải model vào Cache Storage bằng `HubAuth` (C10);
//   policy.worker chỉ mở từ cache, không gọi mạng tới Hub. Không có trong cache: `policy.load_failed`,
//   `detail.reason = 'not_cached'`.
// - Mỗi lệnh đúng một `ack` cùng `seq`. `ack` của `open` mang `spec` và `selfTest`; của `infer` mang `chunk`
//   (`actions` chuyển bằng transfer); của `cancel`, `reset`, `dispose` không mang gì.
// - `cancel` thay cho `AbortSignal`: lệnh bị huỷ trả `ack ok:false` với `policy.aborted`; `cancel` tới muộn
//   (lệnh đã xong hoặc không có) thì `ack ok:true`.
// - Mã lỗi chỉ lấy từ `POLICY_ERROR_CODES`. `version` lệch: `policy.load_failed`, `reason = 'link_version'`.
//   `infer` chồng: `policy.busy`. Trước `open`: `policy.not_loaded`. Sau `dispose`: `policy.disposed`. `open`
//   lần hai cùng repo và commit trả lại `spec` cũ; khác thì `policy.busy` cho tới khi `dispose`.
// - Không có nhịp sống; hạn chờ do phía control đặt, quá hạn là `policy.timeout`.
import type { ContractError } from '../infra/errors.ts';
import type { ActionChunk, Observation, PolicySpec } from './policy.ts';

/** Phiên bản cổng; lệch thì policy.worker từ chối `open`. */
export const POLICY_LINK_VERSION = 1;

/** Execution provider của ONNX Runtime Web mà policy trong trình duyệt đang chạy (ADR 0013). */
export type PolicyExecutionProvider = 'webgpu' | 'wasm';

/**
 * Vì sao policy chạy bằng wasm thay cho WebGPU (ADR 0013 mục 1): `no_webgpu` (không có `navigator.gpu` hoặc
 * adapter), `software_adapter` (adapter phần mềm như SwiftShader, llvmpipe), `session_failed` (mở phiên WebGPU
 * lỗi), `too_slow` (tự kiểm trên WebGPU không đạt ngưỡng).
 */
export type WasmFallbackReason = 'no_webgpu' | 'software_adapter' | 'session_failed' | 'too_slow';

/**
 * Kết quả tự đo ngay sau khi nạp (ADR 0008 mục 12, ADR 0013 mục 3). Ngưỡng mặc định theo chu kỳ cụm:
 * `min(chunkSize / fps × 0,5, H − 200 ms)`, với `H` là hạn mỗi lần suy luận của rollout (`inferTimeoutMs`).
 */
export interface PolicySelfTest {
  readonly p95Ms: number;
  /** Tổng thời gian các lần khởi động (ms). */
  readonly warmupMs: number;
  readonly runs: number;
  readonly thresholdMs: number;
  /** EP đã tự đo và sẽ chạy rollout. Vắng ở bản trước ADR 0013 (chỉ có WebGPU) và ở policy giả. */
  readonly executionProvider?: PolicyExecutionProvider;
  /** Có khi `executionProvider = 'wasm'`: vì sao không dùng WebGPU. */
  readonly fallbackReason?: WasmFallbackReason;
  /**
   * Hạn mỗi lần suy luận `H` (ms) mà rollout áp cho policy này, đã dùng để tính `thresholdMs` (ADR 0013, sửa
   * 25/11: `clamp(chunkSize / fps × 0,5, 1000, 2000)`). Vắng ở bản trước 25/11 và ở policy giả.
   */
  readonly inferTimeoutMs?: number;
}

/** Lệnh control.worker gửi policy.worker. */
export type PolicyLinkToPolicy =
  | {
      type: 'open';
      seq: number;
      version: number;
      repo: string;
      /** Mã commit 40 ký tự hex. */
      revision: string;
      selfTest?: {
        readonly warmup?: number;
        readonly runs?: number;
        readonly thresholdMs?: number;
      };
    }
  /** State và ảnh chuyển bằng transfer. */
  | { type: 'infer'; seq: number; observation: Observation }
  /** Huỷ `open` hoặc `infer` có `seq = target`. */
  | { type: 'cancel'; seq: number; target: number }
  | { type: 'reset'; seq: number }
  | { type: 'dispose'; seq: number };

/** Trả lời và tiến độ policy.worker gửi về. */
export type PolicyLinkFromPolicy =
  | {
      type: 'ack';
      seq: number;
      ok: true;
      spec?: PolicySpec;
      selfTest?: PolicySelfTest;
      chunk?: ActionChunk;
    }
  | { type: 'ack'; seq: number; ok: false; error: ContractError }
  /** Tiến độ của `open`. */
  | { type: 'phase'; seq: number; phase: 'session' | 'warmup' | 'self_test' };
