// SPDX-License-Identifier: Apache-2.0
// Thông điệp giữa main thread và camera.worker.
import type { CameraConfig, CameraErrorCode, CameraState, CameraStats } from '@faibotic/contracts';
import type { ImageRefusal } from './image.ts';

export type CameraToWorker =
  | {
      readonly type: 'open';
      readonly kind: 'usb' | 'fake';
      readonly config: CameraConfig;
      /** Chỉ với `usb`: luồng khung của `MediaStreamTrackProcessor`, chuyển bằng transfer. */
      readonly stream?: ReadableStream<VideoFrame>;
    }
  | { readonly type: 'preview'; readonly name: string; readonly canvas: OffscreenCanvas | null }
  | { readonly type: 'close'; readonly name: string }
  /**
   * Cổng nối thẳng tới recorder.worker (WP-308a, PLAN 3.7 mục 1): main tạo `MessageChannel` lúc khởi
   * động, chuyển một đầu sang đây; recorder gửi `CameraTakeRequest`, worker trả `CameraTakeReply` qua
   * cổng, main không đứng giữa. Gửi cổng mới thì cổng cũ bị đóng.
   */
  | { readonly type: 'recorder'; readonly port: MessagePort }
  /**
   * Cổng nối thẳng tới control.worker cho ảnh của policy (C8 `CameraImageRequest`/`CameraImageReply`, PLAN
   * 3.12 mục 1): control.worker xin `image`, worker trả RGB8 đã co giãn qua cổng. Gửi cổng mới thì cổng cũ
   * bị đóng.
   */
  | { readonly type: 'policy-camera'; readonly port: MessagePort };

/** Trạng thái một camera trong worker. */
export interface CameraReport extends CameraStats {
  readonly state: CameraState;
  /** Số `VideoFrame` worker đang giữ cho camera này. */
  readonly open: number;
  readonly width: number;
  readonly height: number;
}

export type CameraFromWorker =
  | {
      readonly type: 'stats';
      readonly cameras: Readonly<Record<string, CameraReport>>;
      /** Tổng `VideoFrame` đang mở trong worker. */
      readonly openFrames: number;
      /** Số khung đang mở lớn nhất từng thấy. */
      readonly maxOpenFrames: number;
    }
  | { readonly type: 'error'; readonly name: string; readonly code: CameraErrorCode }
  /** Một camera không trả được ảnh cho policy (cỡ vượt trần, cỡ sai, vẽ lỗi); báo một lần mỗi lý do. */
  | { readonly type: 'image-refused'; readonly refusal: ImageRefusal };
