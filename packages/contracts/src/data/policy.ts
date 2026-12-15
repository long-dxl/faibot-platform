// SPDX-License-Identifier: Apache-2.0
// C11. Policy chạy trên quan sát và trả cụm hành động. Cài đặt: `OnnxWebRuntime` (ACT trong trình
// duyệt, `packages/policy`), `FakePolicyRuntime` (e2e, `packages/policy`), client của policy-bridge
// (`packages/policy-remote`). Bên dùng: chế độ rollout của runtime.
//
// Đơn vị: trạng thái và hành động theo đơn vị LeRobot sau quy đổi (C3: độ hoặc phần trăm theo
// `NormMode`), đúng thứ tự tên trong `PolicySpec`. Chuẩn hoá theo thống kê dataset nằm bên trong
// policy; bên gọi không chuẩn hoá. Policy luôn trả cả cụm (ADR 0008 mục 12): runtime thực thi cục bộ ở
// 30 Hz từ hàng đợi và xin cụm mới khi hàng đợi xuống dưới ngưỡng.
//
// Ngữ nghĩa thời gian của cụm hành động:
// - Bước i (0-based) của `ActionChunk` ứng với tick `chunk.tick + i`, cách nhau 1/`spec.fps` giây.
// - Runtime chạy ở đúng `spec.fps`; `spec.fps` khác tần số vòng điều khiển thì runtime từ chối nạp
//   policy (`policy.unsupported_model`), không nội suy hay lấy mẫu lại.
// - Khi cụm tới muộn, runtime bỏ các bước có tick đã qua; cụm mới tới thì ghi đè phần còn lại của cụm cũ
//   từ tick đầu tiên chưa thực thi (không trộn, không làm trung bình).
// - Chỉ runtime (`packages/runtime`) giữ hàng đợi action, và chỉ một hàng đợi. Cài đặt `PolicyRuntime`
//   không giữ hàng đợi: `OnnxWebRuntime` và `RemotePolicyRuntime` trả cụm rồi quên.
//
// Ảnh: bên gọi (runtime, từ khung camera C8) chịu trách nhiệm resize về đúng `PolicyCameraSpec.width`
// x `height` và đổi sang RGB8 trước khi gọi `infer`; policy chỉ kiểm cỡ, sai thì `policy.shape_mismatch`.
// Ảnh RGB8 thô 640x480 khoảng 0,9 MB mỗi camera mỗi lần gọi: đi giữa worker trong máy thì chuyển bằng
// transfer; gửi qua mạng tới policy-bridge thì `RemotePolicyRuntime` mã hoá ảnh theo C13, mặc định PNG (không
// mất dữ liệu). JPEG chỉ dùng khi sai lệch action đã đo đạt ngưỡng trên model thật.
import type { ContractError, ErrorCodeOf } from '../infra/errors.ts';

/** Loại cài đặt policy. */
export type PolicyKind = 'onnx-web' | 'remote' | 'fake';

/**
 * Hạn mỗi lần suy luận của rollout `H` (ms, gồm lấy ảnh) cho policy qua bridge, policy giả và policy từng bước;
 * cũng là sàn của `H` theo chu kỳ cụm (ADR 0013, sửa 25/11). Không phải hạn lệnh điều khiển hay watchdog.
 */
export const POLICY_INFER_TIMEOUT_MS = 1000;
/** Trần của `H` theo chu kỳ cụm cho policy chạy trong trình duyệt (`kind = 'onnx-web'`), ms. */
export const POLICY_CHUNK_INFER_TIMEOUT_MAX_MS = 2000;
/**
 * Phần thời lượng phát một cụm dùng làm `H` của policy trong trình duyệt:
 * `H = clamp(chunkSize / fps × 0,5, POLICY_INFER_TIMEOUT_MS, POLICY_CHUNK_INFER_TIMEOUT_MAX_MS)`.
 */
export const POLICY_CHUNK_INFER_TIMEOUT_FRACTION = 0.5;

/** Ảnh một camera mà policy cần; `name` là khoá trong `observation.images.<name>`. */
export interface PolicyCameraSpec {
  readonly name: string;
  readonly width: number;
  readonly height: number;
}

/** Chữ ký vào/ra của policy, đọc từ model (hoặc từ bridge) lúc nạp. */
export interface PolicySpec {
  /** Kiến trúc, ví dụ `act`, `smolvla`. */
  readonly policyType: string;
  /** Tên các phần tử của `observation.state`, ví dụ `shoulder_pan.pos`. */
  readonly stateNames: readonly string[];
  /** Tên các phần tử của `action`; thường trùng `stateNames`. */
  readonly actionNames: readonly string[];
  readonly cameras: readonly PolicyCameraSpec[];
  /** Số bước trong một cụm hành động policy trả về (`chunk_size` của ACT). */
  readonly chunkSize: number;
  /** Số bước nên thực thi trước khi xin cụm mới (`n_action_steps` của LeRobot), ≤ `chunkSize`. */
  readonly nActionSteps: number;
  /** Tần số mà policy được train (fps của dataset); phải trùng tần số vòng điều khiển. */
  readonly fps: number;
  /** Policy cần câu lệnh ngôn ngữ (`task`) trong mỗi quan sát, như SmolVLA; ACT thì `false`. */
  readonly needsTask: boolean;
}

/** Ảnh RGB 8 bit, xếp HWC (hàng, cột, kênh) như khung camera LeRobot trước khi chuyển tensor. */
export interface ImageRgb8 {
  readonly width: number;
  readonly height: number;
  /** Độ dài `width * height * 3`. */
  readonly data: Uint8Array;
}

/** Một quan sát tại một tick của vòng điều khiển. */
export interface Observation {
  readonly tick: number;
  /** Mốc thời gian theo đồng hồ chung `performance.timeOrigin + performance.now()` (ms). */
  readonly tMs: number;
  /** Độ dài bằng `PolicySpec.stateNames.length`. */
  readonly state: Float32Array;
  /** Khoá là `PolicyCameraSpec.name`; đủ mọi camera trong `PolicySpec.cameras`, đã resize đúng cỡ. */
  readonly images: Readonly<Record<string, ImageRgb8>>;
  /** Câu lệnh ngôn ngữ của episode; bắt buộc khi `PolicySpec.needsTask`. */
  readonly task?: string;
}

/** Cụm hành động trả lời một quan sát. */
export interface ActionChunk {
  /** Tick của quan sát mà cụm này trả lời. */
  readonly tick: number;
  readonly steps: number;
  readonly actionDim: number;
  /** Xếp theo bước rồi theo khớp, độ dài `steps * actionDim`; đơn vị LeRobot. Bước i ứng với tick `tick + i`. */
  readonly actions: Float32Array;
  /** Thời gian suy luận (ms), không gồm thời gian xếp hàng chờ. */
  readonly inferenceMs: number;
}

/** Thay đổi kết nối của policy chạy từ xa. */
export interface PolicyConnectionEvent {
  readonly connected: boolean;
  /** Có khi `connected` là `false`: `policy.disconnected` hoặc `policy.unauthorized`. */
  readonly error?: ContractError;
}

/** Policy chạy được trong vòng rollout. Một lần `infer` tại một thời điểm; gọi chồng thì ném `policy.busy`. */
export interface PolicyRuntime {
  readonly kind: PolicyKind;
  /** Nạp model hoặc nối bridge; trả chữ ký. Gọi lại khi đã nạp thì trả chữ ký cũ. */
  load(signal?: AbortSignal): Promise<PolicySpec>;
  /** Chữ ký đã nạp; `null` khi chưa nạp. */
  spec(): PolicySpec | null;
  /** Suy luận một cụm; quan sát sai chiều thì ném `policy.shape_mismatch`. */
  infer(observation: Observation, signal?: AbortSignal): Promise<ActionChunk>;
  /** Xoá trạng thái nội bộ giữa hai episode (với bridge: báo bridge xoá trạng thái phiên). */
  reset(): Promise<void>;
  /** Giải phóng model; sau đó mọi lời gọi ném `policy.disposed`. Gọi nhiều lần không lỗi. */
  dispose(): Promise<void>;
  /**
   * Nghe thay đổi kết nối; trả hàm huỷ đăng ký. Chỉ policy có kết nối (bridge) mới cài. Báo ngay khi mất kết
   * nối, không chờ lần `infer` kế tiếp; runtime đang `rollout` nhận `connected: false` thì dừng như khi `infer`
   * ném cùng mã, không chạy nốt hàng đợi.
   */
  onConnectionChange?(listener: (e: PolicyConnectionEvent) => void): () => void;
}

/** Mã lỗi miền policy; thông điệp tiếng Việt nằm ở Studio. */
export const POLICY_ERROR_CODES = [
  'policy.not_loaded',
  'policy.load_failed',
  /** File model không đúng chữ ký ACT mà Studio hỗ trợ (tên hoặc chiều vào/ra). */
  'policy.unsupported_model',
  'policy.shape_mismatch',
  /**
   * Không chạy được policy trong trình duyệt, cả bằng WebGPU lẫn bằng wasm (ADR 0013; tên mã giữ từ trước khi
   * có wasm); Studio gợi ý dùng policy-bridge. `detail.ep`: EP cuối cùng đã thử (`wasm` khi đi theo đường
   * đầy đủ của policy.worker). `detail.reason`: `no_webgpu` (không có `navigator.gpu` hoặc adapter),
   * `session_failed` (mở phiên lỗi), `too_slow` (đo ngay sau khi nạp: p95 vượt ngưỡng theo chu kỳ cụm; kèm
   * `p95Ms`, `thresholdMs`, `runs`). Khi wasm là đường dự phòng, `detail.webgpuReason` ghi vì sao đã bỏ WebGPU.
   */
  'policy.webgpu_unavailable',
  'policy.inference_failed',
  'policy.busy',
  'policy.timeout',
  'policy.disposed',
  'policy.aborted',
  /**
   * State gửi cho policy có khoá thiếu hoặc không hữu hạn (NaN, vô cực), ví dụ lift mở mà mất gốc: runtime dừng
   * rollout ngay. `detail.key`: khoá đầu tiên; `detail.keys`: mọi khoá, phân cách bởi dấu phẩy.
   */
  'policy.state_invalid',
  /** Mất kết nối tới policy-bridge; runtime dừng rollout an toàn, làm lại được sau khi nối lại. */
  'policy.disconnected',
  /**
   * Bridge từ chối xác thực: khoá sai, token sai hoặc hết hạn. Không `retryable`: client không tự thử lại bằng
   * cùng khoá hay token; `message` và `detail` không chứa khoá hay token.
   */
  'policy.unauthorized',
] as const satisfies readonly ErrorCodeOf<'policy'>[];

/** Một mã lỗi policy đã khai báo. */
export type PolicyErrorCode = (typeof POLICY_ERROR_CODES)[number];
