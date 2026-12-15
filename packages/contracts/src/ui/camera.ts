// SPDX-License-Identifier: Apache-2.0
// C8. Nguồn camera và phong bì khung ảnh. Bên dùng: đường ống camera của Studio, FakeCamera (sim),
// writer dataset (lerobot-compat). Khung đi giữa main thread và worker bằng transfer, không copy.
//
// Quy ước sở hữu VideoFrame: ai đang giữ khung thì phải gọi `frame.close()` đúng một lần, ngay sau khi
// mã hoá xong hoặc quyết định bỏ. `read()` giao quyền sở hữu cho bên gọi; gửi `FrameEnvelope` sang
// worker bằng transfer thì quyền sở hữu đi theo.
import type { ImageRgb8, PolicyCameraSpec } from '../data/policy.ts';
import type { ErrorCodeOf } from '../infra/errors.ts';

/** Loại nguồn: camera thật qua getUserMedia, khung tổng hợp có timestamp, hoặc phát lại video mẫu. */
export type CameraKind = 'usb' | 'fake' | 'replay';

/** Cấu hình một camera; `name` là khoá trong `observation.images.<name>` của LeRobot (ví dụ `up`, `side`). */
export interface CameraConfig {
  readonly name: string;
  readonly width: number;
  readonly height: number;
  readonly fps: number;
}

/**
 * Một khung vừa đọc từ nguồn, chưa gắn vào tick nào. `tCaptureMs` theo đồng hồ chung giữa các luồng:
 * `performance.timeOrigin + performance.now()` (ms) lấy lúc đọc được khung, so được với `t` của
 * `runtime.joints` và thời điểm tick (C5). Không dùng `VideoFrame.timestamp` (µs, gốc riêng) để ghép tick.
 */
export interface CapturedFrame {
  readonly frame: VideoFrame;
  readonly tCaptureMs: number;
}

/** Khung đã gắn vào một tick của vòng điều khiển: khung mới nhất có `tCaptureMs` ≤ thời điểm tick. */
export interface FrameEnvelope {
  readonly frame: VideoFrame;
  readonly camera: string;
  readonly tick: number;
  readonly tCaptureMs: number;
}

/**
 * Đồng bộ khung camera với tick của vòng điều khiển (PLAN 3.7 mục 1). Recorder gửi `take` ngay khi nhận
 * mốc `tick` từ runtime (đầu tick, trước mọi IO bus). `t` cùng đồng hồ với `tCaptureMs`.
 * `cameras`: tên camera cần lấy, đúng `CameraConfig.name`.
 */
export interface CameraTakeRequest {
  readonly type: 'take';
  readonly tick: number;
  readonly t: number;
  readonly cameras: readonly string[];
}

/**
 * Trả lời `take`: với mỗi camera đã xin, khung mới nhất có `tCaptureMs ≤ t` và giao quyền sở hữu
 * (transfer `frame`); `null` khi không có khung mới hơn khung đã giao lần trước. Bên nhận đóng mọi
 * `VideoFrame` nó nhận. Khoá của `frames` đúng bằng `cameras` của yêu cầu.
 */
export interface CameraTakeReply {
  readonly type: 'taken';
  readonly tick: number;
  readonly frames: Readonly<Record<string, FrameEnvelope | null>>;
}

/**
 * Xin ảnh cho một lần suy luận của policy (C5 rollout), trên cổng camera nối thẳng control.worker ↔
 * camera.worker. Camera.worker lo resize và đổi màu, để vòng 30 Hz không xử lý điểm ảnh. `t` cùng đồng hồ
 * với `tCaptureMs`. `cameras`: tên và cỡ ảnh policy cần (`PolicySpec.cameras`).
 */
export interface CameraImageRequest {
  readonly type: 'image';
  readonly seq: number;
  readonly t: number;
  readonly cameras: readonly PolicyCameraSpec[];
}

/** Ảnh RGB8 của một camera kèm mốc chụp của khung gốc. */
export interface CameraImage {
  readonly image: ImageRgb8;
  readonly tCaptureMs: number;
}

/**
 * Trả lời `image` cùng `seq`: với mỗi camera đã xin, khung mới nhất có `tCaptureMs ≤ t`, đúng `width` x
 * `height` đã xin (khác cỡ nguồn thì co giãn cả khung, không cắt), RGB8 xếp HWC; `data` chuyển bằng transfer.
 * `null` khi camera chưa `streaming` hoặc chưa có khung. Là bản sao: không giao `VideoFrame`, không đổi kết
 * quả của `take`. Khoá của `images` đúng bằng tên trong `cameras` của yêu cầu.
 */
export interface CameraImageReply {
  readonly type: 'images';
  readonly seq: number;
  readonly images: Readonly<Record<string, CameraImage | null>>;
}

/** Trạng thái một nguồn camera. */
export type CameraState = 'closed' | 'opening' | 'streaming' | 'error';

/** Thống kê nguồn camera dùng cho log QA và màn Kiểm tra. */
export interface CameraStats {
  readonly framesRead: number;
  readonly framesDropped: number;
  readonly measuredFps: number;
}

/** Một nguồn camera. Cài đặt: camera thật (Studio), `FakeCamera` (sim), phát lại video (sim). */
export interface CameraSource {
  readonly kind: CameraKind;
  readonly config: CameraConfig;
  state(): CameraState;
  /** Mở nguồn; lỗi ném `ContractError` có mã `camera.*`. */
  open(): Promise<void>;
  /** Khung kế tiếp; `null` khi nguồn đã đóng. Bên gọi sở hữu và phải đóng `frame`. */
  read(): Promise<CapturedFrame | null>;
  stats(): CameraStats;
  /** Đóng nguồn và mọi khung còn giữ bên trong; gọi nhiều lần không lỗi. */
  close(): Promise<void>;
}

/** Mã lỗi miền camera; thông điệp tiếng Việt nằm ở Studio. */
export const CAMERA_ERROR_CODES = [
  'camera.permission_denied',
  'camera.not_found',
  'camera.in_use',
  'camera.disconnected',
  'camera.unsupported',
  'camera.overconstrained',
  'camera.frame_leak',
] as const satisfies readonly ErrorCodeOf<'camera'>[];

/** Một mã lỗi camera đã khai báo. */
export type CameraErrorCode = (typeof CAMERA_ERROR_CODES)[number];

/** Kiểm lúc biên dịch: mọi mã camera đúng dạng `camera.<tên>` theo C7 (giữ cho bên đang dùng). */
export type CameraErrorCodesAreValid = CameraErrorCode extends ErrorCodeOf<'camera'> ? true : never;
