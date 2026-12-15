// SPDX-License-Identifier: Apache-2.0
// Chế độ rollout (WP-504, C5 rollout): hàng đợi action, bộ nối `PolicyRuntime` (C11) vào vòng điều khiển, policy
// đang nạp và cổng camera.
import type { PolicySpec } from '@faibotic/contracts';
import type { RolloutImageSource, RolloutOptions } from './controller.ts';
import type { PolicyOpener } from './policy-host.ts';

export {
  MAX_IMAGE_BYTES,
  PolicyRollout,
  ROLLOUT_DEFAULTS,
  ROLLOUT_EVENT_HZ,
  checkRolloutSpec,
  rolloutInferTimeoutMs,
  type RolloutImageRequest,
  type RolloutImageSource,
  type RolloutOptions,
  type RolloutStats,
} from './controller.ts';
export { ActionQueue, type AcceptResult } from './queue.ts';
export {
  PolicyHost,
  checkPolicyLoadRequest,
  type PolicyHandle,
  type PolicyOpenPhase,
  type PolicyOpener,
  type RolloutEmit,
} from './policy-host.ts';
export {
  cameraPortSource,
  checkCameraReply,
  MAX_IMAGE_AGE_MS,
  MAX_IMAGE_FUTURE_MS,
  type CameraPortLike,
  type CameraPortSource,
} from './camera.ts';

/** Yêu cầu rollout bằng một `PolicyRuntime` có sẵn (đường nội bộ và test; UI dùng `startRollout` của C5). */
export interface PolicyRolloutRequest extends RolloutOptions {
  /** Tần số vòng; khác `PolicySpec.fps` thì từ chối `policy.unsupported_model`. Bỏ trống: lấy `spec.fps`. */
  readonly fps?: number;
  /** Huỷ lúc đang nạp policy. */
  readonly signal?: AbortSignal;
}

/**
 * Phần rollout mà điểm ghép control.worker gọi thẳng (không qua RPC): trao cổng policy và cổng camera do main
 * gửi lúc khởi động. UI gọi `RuntimeRolloutApi` (C5) qua RPC.
 */
export interface RolloutHostApi {
  /**
   * Opener của cổng policy (dựng `PolicyLinkRuntime` trên cổng main trao); `null` để gỡ. Sau `unloadPolicy` cổng
   * cũ đã chết và opener bị gỡ: main tạo policy.worker và cổng mới rồi trao lại trước `loadPolicy` kế tiếp.
   */
  attachPolicy(opener: PolicyOpener | null): void;
  /** Nguồn ảnh trên cổng camera (thường là `cameraPortSource(port).images`); `null` để gỡ. */
  attachCamera(images: RolloutImageSource | null): void;
  /**
   * Rollout bằng một `PolicyRuntime` có sẵn: nạp (`load`, ngoài khoá phiên), kiểm chữ ký với follower, `reset`,
   * rồi vào `rollout` như `startTeleop`. Chỉ từ `idle`. Trả chữ ký đã nạp.
   */
  startPolicyRollout(req: PolicyRolloutRequest): Promise<PolicySpec>;
}
